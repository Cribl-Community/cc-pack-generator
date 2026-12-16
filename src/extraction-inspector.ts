// Extraction inspector core — pure: which sample values reached the output, which
// did not, and why. Reuses the scorer's own helpers so the numbers equal
// scoreValueCoverage(sampleEvents, output, true).
import { findEmbeddedJsonObject } from './sample-format';
import { collectSampleValues, isTransformedValue, collectOutputValues, valueReached, scoreValueCoverage } from './pack-builder';

export type LostReason = 'sanitizer-dropped' | 'removed-after-extract' | 'not-extracted' | 'unknown';

export interface InspectionRow {
  value: string;
  status: 'reached' | 'lost';
  fields: string[];
  reason?: LostReason;
}

export interface ExtractionInspection {
  total: number;
  reached: number;
  score: number | null;
  supported: boolean;
  rows: InspectionRow[];
  sanitizer: { dropped: string[]; renamed: string[] };
}

const REASON_ORDER: LostReason[] = ['sanitizer-dropped', 'removed-after-extract', 'not-extracted', 'unknown'];
const IGNORED_FIELDS = new Set(['_raw', 'raw_data', 'pg_original_raw_copy']);

/** Leaf path -> lowercase scalar values, across the first `limit` events. */
function collectFieldValues(events: any[], limit: number): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const walk = (v: any, path: string) => {
    if (v == null) return;
    if (typeof v === 'object') {
      if (Array.isArray(v)) { for (const x of v) walk(x, path); return; }
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
      return;
    }
    const s = String(v).trim().toLowerCase();
    if (!s) return;
    let set = map.get(path);
    if (!set) { set = new Set(); map.set(path, set); }
    set.add(s);
  };
  for (const e of events.slice(0, limit)) {
    for (const [k, v] of Object.entries(e || {})) {
      if (IGNORED_FIELDS.has(k)) continue;
      walk(v, k);
    }
  }
  return map;
}

/** True when any regex_extract literal fails to compile as a JS RegExp. */
function hasInvalidRegex(functions: any[]): boolean {
  const bad = (lit: any): boolean => {
    if (typeof lit !== 'string' || !lit) return false;
    const m = lit.match(/^\/([\s\S]*)\/([a-z]*)$/);
    if (!m) return true;
    try { new RegExp(m[1], m[2]); return false; } catch { return true; }
  };
  for (const fn of functions || []) {
    if (fn?.id !== 'regex_extract') continue;
    const c = fn.conf || {};
    if (bad(c.regex)) return true;
    if (Array.isArray(c.regexList)) for (const r of c.regexList) if (bad(r?.regex)) return true;
  }
  return false;
}

export function inspectExtraction(input: {
  sampleEvents: string[];
  output: any[];
  functions: any[];
  sanitizer?: { dropped: string[]; renamed: string[] };
}): ExtractionInspection {
  const sampleEvents = input.sampleEvents || [];
  const output = input.output || [];
  const functions = input.functions || [];
  const sanitizer = {
    dropped: [...(input.sanitizer?.dropped || [])],
    renamed: [...(input.sanitizer?.renamed || [])],
  };
  const cov = scoreValueCoverage(sampleEvents, output, true);
  if (!cov.supported) {
    return { total: 0, reached: 0, score: null, supported: false, rows: [], sanitizer };
  }

  // Same window and value set as scoreValueCoverage.
  const all = new Set<string>();
  for (const ev of sampleEvents.slice(0, 8)) {
    for (const v of collectSampleValues([ev])) if (!isTransformedValue(v)) all.add(v);
  }
  const fanout = Math.max(1, output.length / sampleEvents.length);
  const limit = Math.min(2000, Math.ceil(8 * fanout));
  const pooled = collectOutputValues(output, true, limit);
  const fieldValues = collectFieldValues(output, limit);
  const invalidRegex = hasInvalidRegex(functions);

  const droppedKeys = new Set<string>();
  for (const d of sanitizer.dropped) {
    const m = /^\s*name\s+"([\s\S]+)"\s*$/.exec(String(d));
    if (m) droppedKeys.add(m[1]);
  }
  const droppedByValue = new Set<string>();
  if (droppedKeys.size) {
    const norm = (x: unknown) => String(x).trim().toLowerCase();
    for (const ev of sampleEvents.slice(0, 8)) {
      let obj: any = null;
      const t = String(ev).trim();
      try { const p = JSON.parse(t); if (p && typeof p === 'object' && !Array.isArray(p)) obj = p; } catch { /* framed? */ }
      if (!obj) obj = findEmbeddedJsonObject(t)?.value || null;
      if (!obj) continue;
      for (const k of droppedKeys) {
        const v = obj[k];
        if (v != null && typeof v !== 'object') droppedByValue.add(norm(v));
      }
    }
  }

  // Named groups of regex_extract literals that match an event, with the field absent from output.
  const outputFields = new Set<string>();
  for (const o of output) for (const k of Object.keys(o || {})) outputFields.add(k);
  for (const k of fieldValues.keys()) outputFields.add(k);
  const removedGroups: string[] = [];
  for (const fn of functions) {
    if (fn?.id !== 'regex_extract') continue;
    const c = fn.conf || {};
    const lits: any[] = [c.regex, ...(Array.isArray(c.regexList) ? c.regexList.map((r: any) => r?.regex) : [])];
    for (const lit of lits) {
      if (typeof lit !== 'string') continue;
      const m = lit.match(/^\/([\s\S]*)\/([a-z]*)$/);
      if (!m) continue;
      let re: RegExp;
      try { re = new RegExp(m[1], m[2].replace(/[gy]/g, '')); } catch { continue; }
      for (const ev of sampleEvents.slice(0, 8)) {
        const g = re.exec(String(ev))?.groups;
        if (!g) continue;
        for (const [name, val] of Object.entries(g)) {
          if (val != null && !outputFields.has(name)) removedGroups.push(String(val).toLowerCase());
        }
      }
    }
  }
  const removedAfterExtract = (value: string) => removedGroups.some(gv => gv.includes(value));

  const rows: InspectionRow[] = [];
  for (const value of all) {
    if (valueReached(value, pooled)) {
      const fields: string[] = [];
      for (const [name, set] of fieldValues) if (valueReached(value, set)) fields.push(name);
      rows.push({ value, status: 'reached', fields });
    } else {
      let reason: LostReason;
      // Spec rule 4: an uncompilable regex_extract literal makes every loss not explained
      // by the sanitizer (rule 1) 'unknown' — we cannot tell what that regex would capture.
      if (droppedByValue.has(value)) reason = 'sanitizer-dropped';
      else if (invalidRegex) reason = 'unknown';
      else if (removedAfterExtract(value)) reason = 'removed-after-extract';
      else reason = 'not-extracted';
      rows.push({ value, status: 'lost', fields: [], reason });
    }
  }

  const idx = new Map(rows.map((r, i) => [r, i] as const));
  const rank = (r: InspectionRow) => (r.status === 'reached' ? REASON_ORDER.length : REASON_ORDER.indexOf(r.reason as LostReason));
  rows.sort((a, b) => rank(a) - rank(b) || (idx.get(a)! - idx.get(b)!));

  return {
    total: cov.totalValues,
    reached: cov.coveredValues,
    score: cov.score,
    supported: true,
    rows,
    sanitizer,
  };
}
