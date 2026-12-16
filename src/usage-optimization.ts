import type { UsedKeys } from './usage-lineage';
import { contractAgreement, type DestinationContract } from './destination-contract';
import type { PipelineFunction } from './source-recognition';
import { runParserTests, type NgsiemParser } from './ngsiem-parser';

export type UsageShape = 'kvp' | 'json' | 'csv';
export type UsagePlan = {
  shape: UsageShape | null;
  mode: 'fields' | 'cleanup_only' | 'none';
  keep: string[];
  drop: string[];
  blank: number[];
  columns: number;
  delimiter: string;
  cleanup: boolean;
  reasons: Record<string, string>;
};

export const USAGE_CLEANUP_VALUES = ['', 'N/A', 'null']; // plus a quoted whitespace-only value

const FREE_TEXT = 'this source is free text; only cleanup and event filters apply';

type Pair = { start: number; end: number; key: string; value: string };

function kvPairs(s: string): Pair[] {
  const out: Pair[] = [];
  const re = /([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|\S*)/y;
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) { i++; continue; }
    re.lastIndex = i;
    const m = re.exec(s);
    if (m) {
      out.push({ start: i, end: i + m[0].length, key: m[1], value: m[2] });
      i += m[0].length;
    } else {
      while (i < s.length && !/\s/.test(s[i])) i++;
    }
  }
  return out;
}

function removePairs(s: string, pairs: Pair[]): string {
  if (!pairs.length) return s;
  const gone = new Array<boolean>(s.length).fill(false);
  for (const p of pairs) {
    for (let k = p.start; k < p.end; k++) gone[k] = true;
    if (p.start === 0) {
      let k = p.end;
      while (k < s.length && /\s/.test(s[k])) gone[k++] = true;
    } else {
      let k = p.start - 1;
      while (k >= 0 && /\s/.test(s[k])) gone[k--] = true;
    }
  }
  let r = '';
  for (let k = 0; k < s.length; k++) if (!gone[k]) r += s[k];
  return r;
}

function isEmptyKvValue(v: string): boolean {
  const quoted = v.length >= 2 && v.startsWith('"') && v.endsWith('"');
  const inner = quoted ? v.slice(1, -1) : v;
  if (quoted && inner.trim() === '') return true;
  return inner === '' || /^(n\/a|null)$/i.test(inner);
}

function leafPaths(v: unknown, prefix: string, out: string[]): void {
  if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length) {
    for (const [k, c] of Object.entries(v as Record<string, unknown>)) leafPaths(c, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) out.push(prefix);
}

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

export function splitCsvCells(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') { cur += '""'; i++; continue; }
      q = !q; cur += c;
    } else if (c === delimiter && !q) { cells.push(cur); cur = ''; } else cur += c;
  }
  cells.push(cur);
  return cells;
}

const sortedUnique = (a: string[]) => [...new Set(a)].sort();

export function planUsageOptimization(o: {
  shape: UsageShape | null; sampleRaws: string[]; required: UsedKeys; cleanup: boolean;
  keepEmptyVals?: boolean; cleanupOnly?: boolean; delimiter?: string;
}): UsagePlan {
  const cleanup = !!o.cleanup && !o.keepEmptyVals;
  const delimiter = o.delimiter || ',';
  const plan: UsagePlan = { shape: o.shape, mode: 'fields', keep: [], drop: [], blank: [], columns: 0, delimiter, cleanup, reasons: {} };
  if (!o.shape) {
    plan.mode = 'none';
    plan.reasons['*'] = FREE_TEXT;
    return plan;
  }
  const reqKeys = new Set(o.required.keys);
  const reqReasons = o.required.reasons || {};
  const mark = (k: string, keep: boolean) => {
    plan.reasons[k] = keep ? (reqReasons[k] || 'used by a consumer') : 'no consumer uses it';
  };
  if (o.shape === 'kvp') {
    const keys = sortedUnique(o.sampleRaws.flatMap(r => kvPairs(r).map(p => p.key)));
    plan.keep = keys.filter(k => reqKeys.has(k));
    plan.drop = keys.filter(k => !reqKeys.has(k));
    plan.keep.forEach(k => mark(k, true));
    plan.drop.forEach(k => mark(k, false));
  } else if (o.shape === 'json') {
    const paths: string[] = [];
    for (const r of o.sampleRaws) {
      const obj = parseObject(r);
      if (!obj) { plan.mode = 'none'; plan.reasons['*'] = 'a sample line is not a JSON object'; return plan; }
      leafPaths(obj, '', paths);
    }
    const leaves = sortedUnique(paths);
    const needed = (p: string) => {
      const parts = p.split('.');
      for (let i = 1; i <= parts.length; i++) if (reqKeys.has(parts.slice(0, i).join('.'))) return true;
      return false;
    };
    plan.keep = leaves.filter(needed);
    plan.drop = leaves.filter(p => !needed(p));
    plan.keep.forEach(k => mark(k, true));
    plan.drop.forEach(k => mark(k, false));
  } else {
    const freq = new Map<number, number>();
    for (const r of o.sampleRaws) {
      const n = splitCsvCells(r, delimiter).length;
      freq.set(n, (freq.get(n) || 0) + 1);
    }
    let best = 0; let bestF = -1;
    for (const [n, f] of freq) if (f > bestF || (f === bestF && n > best)) { best = n; bestF = f; }
    plan.columns = best;
    const cols = new Set(o.required.columns);
    for (let i = 0; i < best; i++) if (!cols.has(i)) { plan.blank.push(i); plan.reasons[`#${i}`] = 'no consumer uses it'; }
  }
  if (o.cleanupOnly) {
    plan.mode = 'cleanup_only';
    plan.drop = [];
    plan.blank = [];
  }
  plan.keep.sort(); plan.drop.sort(); plan.blank.sort((a, b) => a - b);
  return plan;
}

function stripJsonEmpty(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripJsonEmpty);
  if (v && typeof v === 'object') {
    const r: Record<string, unknown> = {};
    for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
      if (c === null || c === '' || c === 'N/A' || (typeof c === 'string' && c.trim() === '')) continue;
      r[k] = stripJsonEmpty(c);
    }
    return r;
  }
  return v;
}

export function applyUsagePlan(plan: UsagePlan, raw: string): string {
  if (plan.mode === 'none' || !plan.shape) return raw;
  const drop = new Set(plan.mode === 'cleanup_only' ? [] : plan.drop);
  if (plan.shape === 'kvp') {
    let s = raw;
    if (drop.size) s = removePairs(s, kvPairs(s).filter(p => drop.has(p.key)));
    if (plan.cleanup) s = removePairs(s, kvPairs(s).filter(p => isEmptyKvValue(p.value)));
    return s;
  }
  if (plan.shape === 'json') {
    const obj = parseObject(raw);
    if (!obj) return raw;
    const names = [...new Set(plan.keep.flatMap(p => p.split('.')))];
    let v: unknown = plan.mode === 'cleanup_only' ? obj : JSON.parse(JSON.stringify(obj, names));
    if (plan.cleanup) v = stripJsonEmpty(v);
    return JSON.stringify(v);
  }
  const blank = new Set(plan.mode === 'cleanup_only' ? [] : plan.blank);
  const cells = splitCsvCells(raw, plan.delimiter);
  return cells.map((c, i) => {
    if (blank.has(i)) return '';
    if (plan.cleanup) {
      const inner = c.length >= 2 && c.startsWith('"') && c.endsWith('"') ? c.slice(1, -1) : c;
      if (c !== '' && (inner.trim() === '' || /^(n\/a|null)$/i.test(inner.trim()))) return '';
    }
    return c;
  }).join(plan.delimiter);
}

const reEsc = (s: string) => s.replace(/[^\w\s]/g, '\\$&');
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
const KV_VALUE = String.raw`(?:"(?:[^"\\]|\\.)*"|\S*)`;
const KV_KEY = String.raw`[A-Za-z_][\w.-]*`;
const JSON_FILTER = String.raw`/^\s*\{[\s\S]*\}\s*$/.test(_raw)`;

function rawEval(description: string, value: string, filter = 'true'): PipelineFunction {
  return { id: 'eval', filter, description, conf: { add: [{ name: '_raw', value }] } } as PipelineFunction;
}

const replaceExpr = (target: string, pattern: string, flags: string) =>
  `${target}.replace(new RegExp(${JSON.stringify(pattern)}, ${JSON.stringify(flags)}), '$1')`;

// Eval-only functions that reproduce applyUsagePlan: the drop step, then the cleanup step.
export function buildUsageOptimizationFunctions(plan: UsagePlan): PipelineFunction[] {
  if (plan.mode === 'none' || !plan.shape) return [];
  const fns: PipelineFunction[] = [];
  const dropping = plan.mode !== 'cleanup_only';
  if (plan.shape === 'kvp') {
    if (dropping && plan.drop.length) {
      const k = `(?:${plan.drop.map(reEsc).join('|')})`;
      const pat = `(${QUOTED})|^${k}=${KV_VALUE}\\s*|\\s+${k}=${KV_VALUE}|(?<=\\s)${k}=${KV_VALUE}`;
      fns.push(rawEval('Usage optimization: drop unused key=value pairs', replaceExpr('_raw', pat, 'g')));
    }
    if (plan.cleanup) {
      const e = String.raw`(?:"(?:\s*|N\/A|null)"|(?:N\/A|null|)(?=\s|$))`;
      const pair = `${KV_KEY}=${e}`;
      const pat = `(${QUOTED})|^${pair}\\s*|\\s+${pair}|(?<=\\s)${pair}`;
      fns.push(rawEval('Usage optimization: remove empty key=value pairs', replaceExpr('_raw', pat, 'gi')));
    }
  } else if (plan.shape === 'json') {
    if (dropping && plan.drop.length) {
      const names = [...new Set(plan.keep.flatMap(p => p.split('.')))];
      fns.push(rawEval('Usage optimization: keep only used JSON fields',
        `JSON.stringify(JSON.parse(_raw), ${JSON.stringify(names)})`, JSON_FILTER));
    }
    if (plan.cleanup) {
      const empty = String.raw`(?:null|""|"N/A"|"(?:\s|\\[tnr])*")`;
      const member = String.raw`"(?:[^"\\]|\\.)*":${empty}`;
      const first = String.raw`\{${member}(?:,|(?=\}))`;
      const v = `JSON.stringify(JSON.parse(_raw))`;
      const expr = `${v}.replace(new RegExp(${JSON.stringify(`,${member}(?=[,}])`)}, "g"), '').replace(new RegExp(${JSON.stringify(first)}, "g"), '{')`;
      fns.push(rawEval('Usage optimization: remove empty JSON members', expr, JSON_FILTER));
    }
  } else {
    const d = reEsc(plan.delimiter);
    const cell = `(?:[^"${d}]|"[^"]*")*`;
    if (dropping && plan.blank.length) {
      let expr = '_raw';
      for (const i of plan.blank) expr = replaceExpr(expr, `^((?:${cell}${d}){${i}})${cell}(?=${d}|$)`, 'g');
      fns.push(rawEval('Usage optimization: blank unused CSV columns', expr));
    }
    if (plan.cleanup) {
      const blankish = String.raw`(?:\s+|"\s*(?:N\/A|null)?\s*"|\s*(?:N\/A|null)\s*)`;
      const pat = `(^|${d})(?:${blankish}(?=${d}|$)|(${cell}))`;
      fns.push(rawEval('Usage optimization: blank empty CSV cells', `_raw.replace(new RegExp(${JSON.stringify(pat)}, "gi"), '$1$2')`));
    }
  }
  return fns;
}

type Failure = { kind: 'field' | 'term' | 'test'; name: string; events: number; index?: number };

function usageFailures(o: {
  plan: UsagePlan; contract: DestinationContract; sampleRaws: string[]; requiredFields: string[];
  rawTerms: string[]; parser?: NgsiemParser;
}, passing: boolean[]): { failures: Failure[]; compared: number } {
  const after = o.sampleRaws.map(r => applyUsagePlan(o.plan, r));
  const req = new Set(o.requiredFields);
  const ag = contractAgreement(o.contract, o.sampleRaws, after);
  const failures: Failure[] = ag.lost.filter(l => req.has(l.field)).map(l => ({ kind: 'field', name: l.field, events: l.events }));
  let compared = 0;
  for (const raw of o.sampleRaws) {
    for (const f of Object.keys(o.contract.extract(raw).fields)) if (req.has(f)) compared++;
  }
  for (const term of [...new Set(o.rawTerms)].sort()) {
    const t = term.toLowerCase();
    if (!t) continue;
    let n = 0;
    o.sampleRaws.forEach((r, i) => { if (r.toLowerCase().includes(t) && !after[i].toLowerCase().includes(t)) n++; });
    if (n) failures.push({ kind: 'term', name: term, events: n });
  }
  if (o.parser) {
    o.parser.tests.forEach((t, i) => {
      if (!passing[i]) return;
      const r = runParserTests({ ...o.parser!, tests: [{ raw: applyUsagePlan(o.plan, t.raw), expect: t.expect }] });
      if (r.fail > 0) failures.push({ kind: 'test', name: `parser test ${i + 1}`, events: 1, index: i });
    });
  }
  return { failures, compared };
}

export function verifyUsagePlan(o: {
  plan: UsagePlan; contract: DestinationContract; sampleRaws: string[]; requiredFields: string[];
  rawTerms: string[]; parser?: NgsiemParser;
}): { verified: boolean; plan: UsagePlan; compared: number; bytesBefore: number; bytesAfter: number } {
  const plan: UsagePlan = {
    ...o.plan, keep: [...o.plan.keep], drop: [...o.plan.drop], blank: [...o.plan.blank], reasons: { ...o.plan.reasons },
  };
  const passing = (o.parser?.tests || []).map(t => runParserTests({ ...o.parser!, tests: [t] }).pass === 1);
  const cur = { ...o, plan };
  let res = usageFailures(cur, passing);
  const tried = new Set<string>();
  const candidates = () => [
    ...(plan.mode === 'cleanup_only' ? [] : [...plan.drop].sort().map(k => `k:${k}`)),
    ...(plan.mode === 'cleanup_only' ? [] : [...plan.blank].sort((a, b) => a - b).map(c => `c:${c}`)),
  ];
  for (let guard = 0; guard < 10000 && res.failures.length; guard++) {
    const target = res.failures[0];
    const key = (f: Failure) => `${f.kind}:${f.name}`;
    let fixed = false;
    for (const cand of candidates()) {
      if (tried.has(`${key(target)}|${cand}`)) continue;
      tried.add(`${key(target)}|${cand}`);
      const isKey = cand.startsWith('k:');
      const id = cand.slice(2);
      const saveDrop = plan.drop; const saveBlank = plan.blank; const saveKeep = plan.keep;
      if (isKey) { plan.drop = plan.drop.filter(k => k !== id); plan.keep = [...plan.keep, id].sort(); }
      else plan.blank = plan.blank.filter(c => c !== Number(id));
      const next = usageFailures(cur, passing);
      if (!next.failures.some(f => key(f) === key(target))) {
        const what = target.kind === 'field'
          ? `changed \`${target.name}\` on ${target.events} event${target.events === 1 ? '' : 's'}`
          : target.kind === 'term' ? `lost the raw term \`${target.name}\` on ${target.events} event${target.events === 1 ? '' : 's'}`
          : `would fail ${target.name}`;
        plan.reasons[isKey ? id : `#${id}`] = `${isKey ? 'dropping' : 'blanking'} \`${isKey ? id : `column ${id}`}\` ${what}`;
        res = next; fixed = true; break;
      }
      plan.drop = saveDrop; plan.blank = saveBlank; plan.keep = saveKeep;
    }
    if (!fixed) break;
  }
  const after = o.sampleRaws.map(r => applyUsagePlan(plan, r));
  const bytes = (a: string[]) => a.reduce((n, s) => n + new TextEncoder().encode(s).length, 0);
  return {
    verified: res.failures.length === 0 && res.compared > 0,
    plan, compared: res.compared, bytesBefore: bytes(o.sampleRaws), bytesAfter: bytes(after),
  };
}
