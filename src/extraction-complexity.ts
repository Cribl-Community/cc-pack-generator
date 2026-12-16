/**
 * Event decomposition: split ONE event into the segments a parser reads
 * (syslog frame, JSON/CEF/kvp payload, `Name{k="v"}` trailer, structured values
 * nested in a field) and say which extraction method is most reliable for each.
 *
 * Pure and browser-safe: depends only on `sample-format` (the one classifier);
 * no node:, AI or network imports.
 */
import { CLEAN_NAME_RENAME_EXPR } from './clean-name-expr';
import { emulateParse } from './sample-library';
import { SYSLOG_HEAD, classifyLine, describeSampleFormat, findEmbeddedJsonObject } from './sample-format';
import { QUALITY_RETRY_FLOOR } from './quality-stage';

/** Share of lines that must carry the same shape before we commit to it (shared with framed-json-extraction). */
export const AGREEMENT = 0.7;

/** Same rule as `isSafeFieldName` in pack-builder (kept local: pack-builder is not browser-light). */
function isSafeKey(name: string): boolean {
  return !!name && name.split('.').every(seg => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(seg));
}

/** `Name{k="v", …}` trailer after an embedded payload (moved from framed-json-extraction). */
export const TRAILER = /^\s*([A-Za-z_][\w.-]*)\{([^{}]*)\}\s*$/;

export type SegmentFormat = 'syslog' | 'prefix' | 'json' | 'kvp' | 'cef' | 'leef' | 'xml' | 'csv' | 'tsv' | 'psv' | 'text';
export type Method = 'serde-json' | 'serde-kvp' | 'serde-csv' | 'cef-parser' | 'xml-code' | 'regex-positional' | 'regex-keyed';
export type Reliability = 'reliable' | 'positional' | 'fragile' | 'unknown';

export interface Segment {
  kind: 'frame' | 'payload' | 'trailer' | 'field';
  format: SegmentFormat;
  start: number;
  end: number;
  field?: string;
  keys?: string[];
  children?: Segment[];
}
export interface EventShape { segments: Segment[] }

export const METHOD_RELIABILITY: Record<SegmentFormat, { preferred: Method; reliability: Reliability; fallback?: Method }> = {
  syslog: { preferred: 'regex-positional', reliability: 'positional' },
  prefix: { preferred: 'regex-positional', reliability: 'positional' },
  json: { preferred: 'serde-json', reliability: 'reliable', fallback: 'regex-keyed' },
  kvp: { preferred: 'serde-kvp', reliability: 'reliable', fallback: 'regex-keyed' },
  csv: { preferred: 'serde-csv', reliability: 'positional' },
  tsv: { preferred: 'serde-csv', reliability: 'positional' },
  psv: { preferred: 'serde-csv', reliability: 'positional' },
  cef: { preferred: 'cef-parser', reliability: 'reliable' },
  leef: { preferred: 'cef-parser', reliability: 'reliable' },
  xml: { preferred: 'xml-code', reliability: 'reliable' },
  text: { preferred: 'regex-positional', reliability: 'positional' },
};

const MAX_DEPTH = 2;
const PAIR = /(?:^|[\s,;|])([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|[^\s,;|]*)/g;

interface Pair { key: string; value: string; start: number; end: number }

function parsePairs(text: string): Pair[] {
  const out: Pair[] = [];
  const re = new RegExp(PAIR.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let v = m[2];
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(["\\])/g, '$1');
    const end = m.index + m[0].length;
    out.push({ key: m[1], value: v, start: end - m[1].length - 1 - m[2].length, end });
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

const XML_VALUE = /^\s*<([A-Za-z_][\w:.-]*)(?:\s[^<>]*)?>[\s\S]*<\/\1>\s*$/;

type Offsets = Map<string, [number, number]>;

/** Structured child of a string value (kind/field/range are filled by the caller), or null. */
function valueSegment(value: string, depth: number): Pick<Segment, 'format' | 'keys' | 'children'> | null {
  const v = value.trim();
  if (v.length < 5) return null;
  if (v[0] === '{' || v[0] === '[') {
    try {
      const parsed: unknown = JSON.parse(v);
      if (Array.isArray(parsed)) return parsed.length >= 2 ? { format: 'json' } : null;
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length >= 2) {
        const entries = Object.entries(parsed as Record<string, unknown>);
        const seg: Pick<Segment, 'format' | 'keys' | 'children'> = { format: 'json', keys: entries.map(e => e[0]) };
        if (depth < MAX_DEPTH) {
          const kids = nestedFields(entries, depth + 1, 0, 0);
          if (kids.length) seg.children = kids;
        }
        return seg;
      }
    } catch { /* not JSON */ }
    return null;
  }
  if (XML_VALUE.test(v)) return { format: 'xml' };
  const pairs = parsePairs(v);
  if (pairs.length >= 3) {
    const seg: Pick<Segment, 'format' | 'keys' | 'children'> = { format: 'kvp', keys: pairs.map(p => p.key) };
    if (depth < MAX_DEPTH) {
      const kids = nestedFields(pairs.map(p => [p.key, p.value] as [string, unknown]), depth + 1, 0, 0);
      if (kids.length) seg.children = kids;
    }
    return seg;
  }
  return null;
}

/** `depth` = depth of the children being produced (1 = directly under a payload). */
function nestedFields(entries: [string, unknown][], depth: number, start: number, end: number, offsets?: Offsets): Segment[] {
  const out: Segment[] = [];
  if (depth > MAX_DEPTH) return out;
  for (const [key, val] of entries) {
    if (typeof val !== 'string') continue;
    const s = valueSegment(val, depth);
    if (!s) continue;
    const [a, b] = offsets?.get(key) ?? [start, end];
    out.push({ kind: 'field', field: key, start: a, end: b, ...s });
  }
  return out;
}

function jsonSegment(kind: Segment['kind'], value: Record<string, unknown>, start: number, end: number): Segment {
  const seg: Segment = { kind, format: 'json', start, end, keys: Object.keys(value) };
  const kids = nestedFields(Object.entries(value), 1, start, end);
  if (kids.length) seg.children = kids;
  return seg;
}

function kvpSegment(kind: Segment['kind'], text: string, base: number): Segment {
  const pairs = parsePairs(text);
  const seg: Segment = { kind, format: 'kvp', start: base, end: base + text.length, keys: pairs.map(p => p.key) };
  const offsets: Offsets = new Map(pairs.map(p => [p.key, [base + p.start, base + p.end] as [number, number]]));
  const kids = nestedFields(pairs.map(p => [p.key, p.value] as [string, unknown]), 1, seg.start, seg.end, offsets);
  if (kids.length) seg.children = kids;
  return seg;
}

function frameSegment(text: string, start: number, end: number): Segment {
  return { kind: 'frame', format: SYSLOG_HEAD.test(text.trim()) ? 'syslog' : 'prefix', start, end };
}

/** Decompose one event line into the segments a parser would read. */
export function decomposeEvent(line: string): EventShape {
  const raw = String(line ?? '');
  const lead = raw.length - raw.trimStart().length;
  const t = raw.trim();
  if (!t) return { segments: [] };
  const at = (i: number) => lead + i;
  const cls = classifyLine(t);

  // 1. Whole-line envelope.
  if (cls.id === 'json' && !cls.wrapped) {
    try {
      const v: unknown = JSON.parse(t);
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return { segments: [jsonSegment('payload', v as Record<string, unknown>, at(0), at(t.length))] };
      }
      return { segments: [{ kind: 'payload', format: 'json', start: at(0), end: at(t.length) }] };
    } catch { /* fall through */ }
  }
  if (cls.id === 'xml') return { segments: [{ kind: 'payload', format: 'xml', start: at(0), end: at(t.length) }] };
  if (cls.id === 'cef' || cls.id === 'leef') {
    const tag = cls.id === 'cef' ? 'CEF:' : 'LEEF:';
    const hdr = Math.max(t.indexOf(tag), 0);
    const segs: Segment[] = [];
    if (hdr > 0 && t.slice(0, hdr).trim()) segs.push(frameSegment(t.slice(0, hdr), at(0), at(hdr)));
    segs.push({ kind: 'payload', format: cls.id, start: at(hdr), end: at(t.length) });
    return { segments: segs };
  }
  {
    // An ISO timestamp matches SYSLOG_HEAD, but a CSV whose first column is one token is
    // not syslog-framed (same rule as describeSampleFormat's `framed`).
    const d = describeSampleFormat([t]);
    if ((d.id === 'csv' || d.id === 'tsv' || d.id === 'psv') && d.delimiter
      && !(SYSLOG_HEAD.test(t) && /\s/.test(t.slice(0, t.indexOf(d.delimiter))))) {
      return { segments: [{ kind: 'payload', format: d.id, start: at(0), end: at(t.length) }] };
    }
  }

  // 2-4. Embedded JSON payload, with optional frame and trailer.
  const found = findEmbeddedJsonObject(t);
  if (found && Object.keys(found.value).length >= 2) {
    const segs: Segment[] = [];
    if (found.prefix.trim()) segs.push(frameSegment(found.prefix, at(0), at(found.start)));
    segs.push(jsonSegment('payload', found.value, at(found.start), at(found.end)));
    const suffix = found.suffix.trim();
    if (suffix) {
      const sStart = at(found.end + found.suffix.indexOf(suffix));
      const m = TRAILER.exec(suffix);
      if (m) {
        const seg = kvpSegment('trailer', m[2], sStart + suffix.indexOf('{') + 1);
        seg.start = sStart;
        seg.end = sStart + suffix.length;
        segs.push(seg);
      } else if (!/[{}]/.test(suffix)) {
        segs.push({ kind: 'trailer', format: 'text', start: sStart, end: sStart + suffix.length });
      }
    }
    return { segments: segs };
  }

  // 3. key=value after the frame.
  const pairs = parsePairs(t);
  if (pairs.length >= 3 || (pairs.length >= 1 && cls.id === 'kvp')) {
    const first = pairs[0].start;
    const segs: Segment[] = [];
    if (first > 0 && t.slice(0, first).trim()) segs.push(frameSegment(t.slice(0, first), at(0), at(first)));
    segs.push(kvpSegment('payload', t.slice(first), at(first)));
    return { segments: segs };
  }

  // Free text: a syslog frame plus its message, or one text payload.
  const head = SYSLOG_HEAD.exec(t);
  if (head) {
    const rest = t.slice(head[0].length).trimStart();
    const host = rest.split(/\s+/)[0];
    const hostEnd = head[0].length + (t.slice(head[0].length).length - rest.length) + host.length;
    if (host && hostEnd < t.length) {
      return { segments: [
        { kind: 'frame', format: 'syslog', start: at(0), end: at(hostEnd) },
        { kind: 'payload', format: 'text', start: at(hostEnd), end: at(t.length) },
      ] };
    }
  }
  return { segments: [{ kind: 'payload', format: 'text', start: at(0), end: at(t.length) }] };
}

export interface ExtractionComplexity {
  score: number;
  level: 'simple' | 'compound' | 'complex';
  shape: Segment[];
  formats: SegmentFormat[];
  agreement: number;
  mixed: boolean;
  unsafeKeys: string[];
  volatileKeys: string[];
  reasons: string[];
}

const STRUCTURED: ReadonlySet<SegmentFormat> = new Set<SegmentFormat>(['json', 'kvp', 'cef', 'leef', 'xml', 'csv', 'tsv', 'psv']);
const FORMAT_NAME: Record<SegmentFormat, string> = {
  syslog: 'syslog', prefix: 'prefix', json: 'JSON', kvp: 'key=value', cef: 'CEF', leef: 'LEEF',
  xml: 'XML', csv: 'CSV', tsv: 'TSV', psv: 'pipe-delimited', text: 'text',
};
const COUNT_WORD = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

function flatten(segs: Segment[], out: Segment[] = []): Segment[] {
  for (const s of segs) {
    out.push(s);
    if (s.children) flatten(s.children, out);
  }
  return out;
}
const sigOf = (s: Segment) => `${s.kind}:${s.format}:${s.field ?? ''}`;
const describe = (s: Segment) => {
  const n = FORMAT_NAME[s.format];
  const article = /^[aeiou]/i.test(n) ? 'an' : 'a';
  return `${article} ${n} ${s.kind === 'field' ? 'field value' : s.kind}`;
};
const list = (items: string[]) => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** Score how many different things a parser must read in one event. Deterministic, pure. */
export function scoreExtractionComplexity(events: string[] | string, limit = 50): ExtractionComplexity {
  const all = Array.isArray(events) ? events : String(events ?? '').split(/\r?\n/);
  const lines = all.filter(l => String(l ?? '').trim()).slice(0, Math.max(1, limit));
  const shapes = lines.map(l => decomposeEvent(l).segments);
  if (!shapes.length) {
    return { score: 0, level: 'simple', shape: [], formats: [], agreement: 1, mixed: false, unsafeKeys: [], volatileKeys: [], reasons: [] };
  }
  const sigs = shapes.map(s => flatten(s).map(sigOf).join('>'));
  const counts = new Map<string, number>();
  for (const s of sigs) counts.set(s, (counts.get(s) ?? 0) + 1);
  let topSig = sigs[0];
  for (const [s, c] of counts) if (c > counts.get(topSig)!) topSig = s;
  const agreement = counts.get(topSig)! / shapes.length;
  const shape = shapes[sigs.indexOf(topSig)];
  const flat = flatten(shape);
  const top = shape.filter(s => s.kind !== 'field');
  const fields = flat.filter(s => s.kind === 'field');

  const formats: SegmentFormat[] = [];
  for (const s of flat) if (!formats.includes(s.format)) formats.push(s.format);
  const structured = formats.filter(f => STRUCTURED.has(f));

  // Keys per segment identity across every inspected line.
  const carriers = new Map<string, number>();
  const keyCount = new Map<string, Map<string, number>>();
  const unsafe: string[] = [];
  for (const segs of shapes) {
    for (const s of flatten(segs)) {
      if (!s.keys) continue;
      const id = sigOf(s);
      carriers.set(id, (carriers.get(id) ?? 0) + 1);
      const km = keyCount.get(id) ?? new Map<string, number>();
      for (const k of new Set(s.keys)) {
        km.set(k, (km.get(k) ?? 0) + 1);
        if (!isSafeKey(k) && !unsafe.includes(k)) unsafe.push(k);
      }
      keyCount.set(id, km);
    }
  }
  const volatile: string[] = [];
  for (const [id, km] of keyCount) {
    for (const [k, c] of km) {
      if (c / carriers.get(id)! < AGREEMENT && !volatile.includes(k)) volatile.push(k);
    }
  }

  let score = 0;
  const reasons: string[] = [];
  const extra = Math.max(0, top.length - 1);
  if (extra) {
    score += 20 * extra;
    reasons.push(`${list(top.map(describe))}: ${COUNT_WORD[top.length] ?? top.length} segments, each read separately.`);
  }
  if (structured.length > 1) {
    score += 15 * (structured.length - 1);
    reasons.push(`${list(structured.map(f => FORMAT_NAME[f]))}: ${COUNT_WORD[structured.length] ?? structured.length} different structured formats.`);
  }
  if (fields.length) {
    score += Math.min(30, 15 * fields.length);
    reasons.push(`${list(fields.map(f => `${FORMAT_NAME[f.format]} inside the "${f.field}" field`))}: structured data nested in a value.`);
  }
  if (unsafe.length) {
    score += 10;
    reasons.push(`Keys that are not valid field names (${unsafe.join(', ')}) must be renamed before use.`);
  }
  if (volatile.length) {
    score += 10;
    reasons.push(`Keys missing from more than 30% of the lines (${volatile.join(', ')}) would be lost by a pattern built on one sample.`);
  }
  const mixed = agreement < 0.9;
  if (mixed) {
    score += 15;
    reasons.push(`Only ${Math.round(agreement * 100)}% of the lines share one shape: the sample mixes event layouts.`);
  }
  score = Math.min(100, score);
  const level = score < 20 ? 'simple' : score < 50 ? 'compound' : 'complex';
  return { score, level, shape, formats, agreement, mixed, unsafeKeys: unsafe, volatileKeys: volatile, reasons };
}

/*
 * In-place JSON parser behaviour, verified in the Cribl UI on 2026-12-08: a Parser
 * (serde, mode extract, type json) with srcField and dstField both set to the same
 * field replaces the string in that field with the parsed object (the field becomes
 * an object, its keys stay nested under it). With no dstField the keys are written
 * at the top level instead, and a JSON parser ignores cleanFields.
 */

/** BSD (`Nov 24 13:04:07`, optional year) or ISO-8601 syslog timestamp. */
const SYSLOG_TS = String.raw`(?:[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{4}\s+)?\d\d:\d\d:\d\d|\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?)`;
const SYSLOG_FRAME = new RegExp(String.raw`^(?:\d{2,6}\s+)?(?:<\d{1,3}>\s*\d?\s*)?${SYSLOG_TS}\s+\S+`);

/** Clean every top-level field name Cribl can't address (`remote-ip` → `remote_ip`, `1x` → `_1x`). */
export { CLEAN_NAME_RENAME_EXPR };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const cleanName = (k: string) => (/^[0-9]/.test(k) ? '_' : '') + k.replace(/[^A-Za-z0-9_$]/g, '_');

export interface PlanStep {
  /** Which part of the event this step reads. */
  segment: 'frame' | 'payload' | 'trailer' | 'field' | 'cleanup';
  format: SegmentFormat;
  method: Method;
  reliability: Reliability;
  field?: string;
}

export interface ExtractionPlan {
  complexity: ExtractionComplexity;
  functions: any[];
  steps: PlanStep[];
  /** Frame kind, trailer name and renamed keys (set for an embedded JSON payload). */
  frame: 'syslog' | 'prefix' | null;
  trailer: string | null;
  unsafeKeys: string[];
  payloadFormat: SegmentFormat | null;
}

const stepOf = (segment: PlanStep['segment'], format: SegmentFormat, field?: string): PlanStep => {
  const r = METHOD_RELIABILITY[format];
  return { segment, format, method: r.preferred, reliability: r.reliability, ...(field ? { field } : {}) };
};

const XML_CODE = (src: string, dst: string) =>
  `const __v = __e[${JSON.stringify(src)}]; if (typeof __v === 'string') { __e[${JSON.stringify(dst)}] = C.Text.parseXml(__v); }`;

/** One parser function reading `src` for a segment, writing to `dst` (omitted = top level). */
function parserFor(format: SegmentFormat, src: string, filter: string, dst?: string): any | null {
  const inPlace = dst ? { dstField: dst } : {};
  switch (format) {
    case 'json': return { id: 'serde', filter, disabled: false, description: dst ? `Parse the JSON in ${dst}` : 'Parse the JSON payload',
      conf: { mode: 'extract', type: 'json', srcField: src, ...inPlace } };
    case 'kvp': return { id: 'serde', filter, disabled: false, description: dst ? `Parse the key=value pairs in ${dst}` : 'Parse the key=value payload',
      conf: { mode: 'extract', type: 'kvp', srcField: src, ...inPlace, cleanFields: true } };
    // Cribl's serde has no `cef` type (see getPureCefMapping in pack-builder.ts):
    // a CEF payload is read by cefChain, the same header regex + kvp serde chain
    // the generic `cef` parser runs. A CEF string nested in a field is not planned.
    case 'csv': case 'tsv': case 'psv': return { id: 'serde', filter, disabled: false, description: 'Parse the delimited payload',
      conf: { mode: 'extract', type: 'delim', srcField: src, delimChar: format === 'csv' ? ',' : format === 'tsv' ? '\t' : '|' } };
    case 'xml': return { id: 'code', filter, disabled: false, description: dst ? `Parse the XML in ${dst}` : 'Parse the XML payload',
      conf: { code: XML_CODE(src, dst || src) } };
    default: return null;
  }
}

/** Scratch field holding the CEF extension between the header regex and the kvp serde. */
const CEF_EXT = '__cef_ext';

/**
 * The CEF reader Cribl actually runs (mirrors cefKeyDictionaryFunctions in
 * source-recognition.ts): one regex for the pipe-delimited header, which also
 * captures the extension into a scratch field, then a kvp serde over the
 * extension's space-delimited key=value pairs.
 */
function cefChain(src: string, filter: string): any[] {
  return [
    { id: 'regex_extract', filter, disabled: false, description: 'Extract the CEF header (version|vendor|product|version|signatureId|name|severity) and the extension',
      conf: { source: src, iterations: 1, overwrite: false,
        regex: String.raw`/CEF:(?<cef_version>\d+)\|(?<device_vendor>[^|]*)\|(?<device_product>[^|]*)\|(?<device_version>[^|]*)\|(?<signature_id>[^|]*)\|(?<name>[^|]*)\|(?<severity_raw>[^|]*)\|(?<${CEF_EXT}>.*)$/` } },
    { id: 'serde', filter: CEF_EXT, disabled: false, description: 'Parse the CEF extension (space-delimited key=value pairs)',
      conf: { mode: 'extract', type: 'kvp', srcField: CEF_EXT, cleanFields: true } },
  ];
}

/** `fns` reads a CEF/LEEF segment the way cefChain does: a header regex plus a kvp serde. */
function readsCefChain(fns: any[], format: SegmentFormat): boolean {
  const tag = format === 'leef' ? 'LEEF:' : 'CEF:';
  return fns.some(fn => fn.id === 'regex_extract' && String(fn.conf?.regex ?? '').includes(tag) && String(fn.conf?.regex ?? '').includes('\\|'))
    && fns.some(fn => fn.id === 'serde' && String(fn.conf?.type ?? '') === 'kvp');
}

/**
 * The JSON payload of a framed-JSON sample judged line by line, as #332 did,
 * or null when fewer than 70% of the lines carry a JSON object behind a
 * non-empty frame. Its `children` are the nested values (JSON/kvp strings in a
 * field) that at least 70% of those lines carry, so an occasional one is left
 * alone rather than parsed on lines where it is plain text.
 */
function framedJsonPayload(lines: string[]): Segment | null {
  const framed = lines.filter(l => { const f = findEmbeddedJsonObject(l); return !!f && f.prefix.trim().length > 0; });
  if (!framed.length || framed.length / lines.length < AGREEMENT) return null;
  const kids = new Map<string, { seg: Segment; n: number }>();
  for (const l of framed) {
    const p = decomposeEvent(l).segments.find(s => s.kind === 'payload' && s.format === 'json');
    const seen = new Set<string>();
    for (const c of p?.children ?? []) {
      const id = sigOf(c);
      if (!c.field || seen.has(id)) continue;
      seen.add(id);
      const k = kids.get(id);
      if (k) k.n++; else kids.set(id, { seg: c, n: 1 });
    }
  }
  const children = [...kids.values()].filter(k => k.n / framed.length >= AGREEMENT).map(k => k.seg);
  return { kind: 'payload', format: 'json', start: 0, end: 0, ...(children.length ? { children } : {}) };
}

/**
 * Plan the whole extraction of a compound/complex sample, or null when the
 * sample is simple or its lines do not agree on one shape (agreement < 0.7).
 * Framed JSON is the exception: it keeps #332's own per-line gates
 * (`framedJsonPayload`), so a sample whose lines differ only in the suffix
 * or in an occasional nested value is still planned without AI.
 */
export function planExtraction(events: string[] | string): ExtractionPlan | null {
  const lines = (Array.isArray(events) ? events : String(events || '').split('\n'))
    .map(l => String(l || '').trim()).filter(Boolean).slice(0, 200);
  if (lines.length === 0) return null;
  const complexity = scoreExtractionComplexity(lines);
  let top: Segment[];
  if (complexity.level === 'simple' || complexity.agreement < AGREEMENT) {
    // No consensus shape. Framed JSON still has its own per-line gates (#332):
    // ≥70% of the lines carry a JSON object behind a frame, and the tail is a
    // shared trailer, nothing, or brace-free text. Lines that differ only in
    // their suffix, or in an occasional nested value, get different shape
    // signatures but #332 planned them deterministically, so they still are.
    const fj = framedJsonPayload(lines);
    if (!fj) return null;
    top = [{ kind: 'frame', format: 'prefix', start: 0, end: 0 }, fj];
  } else {
    top = complexity.shape.filter(s => s.kind !== 'field');
  }
  const frameSeg = top.find(s => s.kind === 'frame');
  const payload = top.find(s => s.kind === 'payload');
  const trailerSeg = top.find(s => s.kind === 'trailer');
  if (!payload) return null;
  const steps: PlanStep[] = [];
  const functions: any[] = [];
  const scratch: string[] = [];
  let frameKind: 'syslog' | 'prefix' | null = frameSeg ? (frameSeg.format === 'syslog' ? 'syslog' : 'prefix') : null;
  let trailer: string | null = null;
  let unsafeKeys: string[] = [];
  let payloadSrc = '_raw';
  let payloadFilter = 'true';

  const head = frameKind === 'syslog'
    ? String.raw`^(?:\d{2,6}\s+)?(?:<(?<syslog_pri>\d{1,3})>\s*\d?\s*)?(?<syslog_timestamp>${SYSLOG_TS})\s+(?<host>\S+)\s*`
    : String.raw`^(?<log_prefix>[^{]*?)\s*`;

  if (payload.format === 'json') {
    // Embedded JSON object, optionally followed by a `Name{k="v", …}` trailer.
    if (!frameKind) return null;
    const found = lines.map(l => findEmbeddedJsonObject(l));
    const framed = found.filter((f): f is NonNullable<typeof f> => !!f && f.prefix.trim().length > 0);
    if (framed.length / lines.length < AGREEMENT) return null;
    const syslog = framed.filter(f => SYSLOG_FRAME.test(f.prefix.trim())).length / framed.length >= AGREEMENT;
    frameKind = syslog ? 'syslog' : 'prefix';
    const suffixes = framed.map(f => f.suffix.trim());
    const empty = suffixes.filter(s => !s).length;
    const trailerNames = new Map<string, number>();
    for (const s of suffixes) { const m = TRAILER.exec(s); if (m) trailerNames.set(m[1], (trailerNames.get(m[1]) || 0) + 1); }
    const [topTrailer, topCount] = [...trailerNames.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];

    let tail: string;
    if (topTrailer && topCount / framed.length >= AGREEMENT) {
      trailer = topTrailer;
      tail = String.raw`\s+${escapeRe(topTrailer)}\{(?<__tail>[^{}]*)\}\s*$`;
    } else if (empty / framed.length >= AGREEMENT) {
      tail = String.raw`\s*$`;
    } else if (suffixes.every(s => !/[{}]/.test(s))) {
      tail = String.raw`\s*(?<log_suffix>[^{}]*?)\s*$`;
    } else {
      return null;
    }
    const jhead = syslog
      ? String.raw`^(?:\d{2,6}\s+)?(?:<(?<syslog_pri>\d{1,3})>\s*\d?\s*)?(?<syslog_timestamp>${SYSLOG_TS})\s+(?<host>\S+)\s*(?<syslog_tag>[^{]*?)\s*`
      : String.raw`^(?<log_prefix>[^{]*?)\s*`;
    const regex = `/${jhead}(?<__json>\\{.*\\})${tail}/`;
    unsafeKeys = [...new Set(framed.flatMap(f => Object.keys(f.value)).filter(k => !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)))];
    functions.push({ id: 'regex_extract', filter: 'true', disabled: false, description: `Split the ${syslog ? 'syslog' : ''} frame from the embedded JSON${trailer ? ` and the ${trailer}{…} trailer` : ''}`.replace('  ', ' '),
      conf: { source: '_raw', regex, iterations: 1, overwrite: false } });
    steps.push(stepOf('frame', syslog ? 'syslog' : 'prefix'));
    scratch.push('__json');
    if (trailer) scratch.push('__tail');
    functions.push({ id: 'serde', filter: '__json', disabled: false, description: 'Parse the embedded JSON object',
      conf: { mode: 'extract', type: 'json', srcField: '__json' } });
    steps.push(stepOf('payload', 'json'));
    if (unsafeKeys.length) {
      functions.push({ id: 'rename', filter: '__json', disabled: false,
        description: `Clean JSON key names Cribl can't address (${unsafeKeys.slice(0, 3).join(', ')}${unsafeKeys.length > 3 ? ', …' : ''})`,
        conf: { renameExpr: CLEAN_NAME_RENAME_EXPR } });
    }
    if (trailer) {
      functions.push({ id: 'serde', filter: '__tail', disabled: false, description: `Parse the ${trailer}{…} key=value trailer`,
        conf: { mode: 'extract', type: 'kvp', srcField: '__tail', cleanFields: true, delimChar: ',', quoteChar: '"', escapeChar: '\\' } });
      steps.push(stepOf('trailer', 'kvp'));
    }
  } else {
    if (trailerSeg) return null;
    if (payload.format === 'csv' || payload.format === 'tsv' || payload.format === 'psv') {
      if (frameKind) return null;
    }
    if (payload.format === 'leef') return null;
    if (frameKind) {
      const start = payload.format === 'cef' ? 'CEF:' : payload.format === 'xml' ? '<'
        : payload.format === 'kvp' ? String.raw`[A-Za-z_][\w.-]*=` : '';
      const regex = frameKind === 'syslog'
        ? `/${head}(?:(?<syslog_tag>[^\\s:=<]+?):\\s+)?(?<__payload>${start}.*?)\\s*$/`
        : `/^(?<log_prefix>.*?)\\s*(?<__payload>${start}.*?)\\s*$/`;
      functions.push({ id: 'regex_extract', filter: 'true', disabled: false,
        description: `Split the ${frameKind === 'syslog' ? 'syslog ' : ''}frame from the ${payload.format} payload`,
        conf: { source: '_raw', regex, iterations: 1, overwrite: false } });
      steps.push(stepOf('frame', frameKind));
      scratch.push('__payload');
      payloadSrc = '__payload';
      payloadFilter = '__payload';
    }
    if (payload.format === 'cef') {
      functions.push(...cefChain(payloadSrc, payloadFilter));
      scratch.push(CEF_EXT);
    } else {
      const pf = payload.format === 'text'
        ? { id: 'eval', filter: payloadFilter, disabled: false, description: 'Keep the message text', conf: { add: [{ name: 'message', value: payloadSrc }] } }
        : parserFor(payload.format, payloadSrc, payloadFilter);
      if (!pf) return null;
      functions.push(pf);
    }
    steps.push(stepOf('payload', payload.format));
    unsafeKeys = complexity.unsafeKeys;
  }

  // Structured values nested in a field: parsed in place.
  for (const child of payload.children ?? []) {
    if (!child.field) continue;
    const name = cleanName(child.field);
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) continue;
    const fn = parserFor(child.format, name, name, name);
    if (!fn) continue;
    functions.push(fn);
    steps.push(stepOf('field', child.format, name));
  }

  if (scratch.length) {
    functions.push({ id: 'eval', filter: 'true', disabled: false, description: 'Drop the scratch fields', conf: { remove: scratch } });
    steps.push({ segment: 'cleanup', format: 'text', method: 'regex-positional', reliability: 'positional' });
  }
  return { complexity, functions, steps, frame: frameKind, trailer, unsafeKeys, payloadFormat: payload.format };
}

export interface ReliabilityFinding {
  segment: string;
  method: Method | 'none';
  reliability: Reliability;
  why: string;
  measured: boolean;
}
export interface ReliabilityAudit { grade: Reliability; findings: ReliabilityFinding[] }

const SERDE_TYPE: Partial<Record<SegmentFormat, string[]>> = {
  // No cef/leef entry: Cribl's serde has no such type. Those segments are graded
  // by readsCefChain (header regex + kvp serde), the chain Cribl actually runs.
  json: ['json'], kvp: ['kvp'], csv: ['csv', 'delim'], tsv: ['csv', 'delim'], psv: ['csv', 'delim'],
};
const RANK: Record<Reliability, number> = { fragile: 1, positional: 2, reliable: 3, unknown: 0 };

/** Regex `fn` reads keys of `keys` by name (named groups or key literals). */
function regexKeyed(fn: any, keys: string[]): boolean {
  const pat = String(fn?.conf?.regex ?? '');
  if (!pat) return false;
  const cleaned = new Set(keys.map(cleanName));
  const groups = [...pat.matchAll(/\(\?<([A-Za-z_$][\w$]*)>/g)].map(m => m[1]);
  if (groups.filter(g => cleaned.has(g)).length >= 2) return true;
  return keys.some(k => new RegExp(`"${escapeRe(k)}"(?:\\\\s[*+])?\\s*:`).test(pat)
    || new RegExp(`(?:^|[^\\w])${escapeRe(k)}=`).test(pat));
}

const leafStrings = (v: unknown, out: Set<string> = new Set()): Set<string> => {
  if (v && typeof v === 'object') Object.values(v).forEach(x => leafStrings(x, out));
  else if (v !== undefined && v !== null && String(v) !== '') out.add(String(v));
  return out;
};

/** Re-serialize one line with the payload's key order reversed (json: first key dropped too). */
function perturbLine(line: string, format: 'json' | 'kvp'): string | null {
  const seg = decomposeEvent(line).segments.find(s => s.kind === 'payload' && s.format === format);
  if (!seg) return null;
  const text = line.slice(seg.start, seg.end);
  let rebuilt: string;
  if (format === 'json') {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const entries = Object.entries(obj).reverse();
      const all = Object.keys(obj);
      const dropped = all[0];
      rebuilt = JSON.stringify(Object.fromEntries(entries.filter(([k]) => k !== dropped)));
    } catch { return null; }
  } else {
    const pairs = parsePairs(text);
    if (pairs.length < 2) return null;
    rebuilt = pairs.map(p => text.slice(p.start, p.end)).reverse().join(' ');
  }
  return line.slice(0, seg.start) + rebuilt + line.slice(seg.end);
}

/** Measured probe: true = fragile, false = survives, null = unmeasurable. */
function probeFragile(functions: any[], format: 'json' | 'kvp', lines: string[]): boolean | null {
  let orig = 0, kept = 0;
  for (const line of lines.slice(0, 50)) {
    const pert = perturbLine(line, format);
    if (pert === null) continue;
    const a = emulateParse(functions, line);
    const b = emulateParse(functions, pert);
    if (a.partial || b.partial || !a.emulatable || !b.emulatable) return null;
    const vals = (r: typeof a) => { const o = { ...r.values }; delete o._raw; return leafStrings(o); };
    const va = vals(a), vb = vals(b);
    for (const v of va) {
      if (!pert.includes(v)) continue;
      orig++;
      if (vb.has(v)) kept++;
    }
  }
  if (orig === 0) return null;
  return (orig - kept) / orig > 0.1;
}

/**
 * Audit how reliably a candidate's functions read each structured segment.
 * Static classification, then a measured perturbation probe for regex-keyed
 * json/kvp readers. The syslog/prefix frame is positional by nature and is not
 * a finding. Deterministic; no Cribl, AI or network calls.
 */
export function auditExtractionReliability(functions: any[], complexity: ExtractionComplexity, sampleEvents: string[]): ReliabilityAudit {
  const fns = (Array.isArray(functions) ? functions : []).filter(f => f && !f.disabled);
  const findings: ReliabilityFinding[] = [];
  const lines = (sampleEvents || []).map(l => String(l ?? '')).filter(l => l.trim());
  for (const seg of flatten(complexity.shape)) {
    if (seg.kind === 'frame' || !STRUCTURED.has(seg.format)) continue;
    const name = seg.kind === 'field' ? `field:${seg.field}:${seg.format}` : `${seg.kind}:${seg.format}`;
    const pref = METHOD_RELIABILITY[seg.format];
    const types = SERDE_TYPE[seg.format];
    let f: ReliabilityFinding;
    if (types && fns.some(fn => fn.id === 'serde' && types.includes(String(fn.conf?.type ?? '')))) {
      f = { segment: name, method: pref.preferred, reliability: pref.reliability, why: `A ${FORMAT_NAME[seg.format]} parser reads this segment.`, measured: false };
    } else if ((seg.format === 'cef' || seg.format === 'leef') && readsCefChain(fns, seg.format)) {
      f = { segment: name, method: 'cef-parser', reliability: 'reliable', why: `A ${FORMAT_NAME[seg.format]} header regex plus a key=value parser reads this segment.`, measured: false };
    } else if (seg.format === 'xml' && fns.some(fn => fn.id === 'code' && /parseXml/.test(String(fn.conf?.code ?? '')))) {
      f = { segment: name, method: 'xml-code', reliability: 'reliable', why: 'The XML is parsed with C.Text.parseXml.', measured: false };
    } else if (seg.keys?.length && fns.some(fn => fn.id === 'regex_extract' && regexKeyed(fn, seg.keys!))) {
      f = { segment: name, method: 'regex-keyed', reliability: 'fragile', why: 'A regex names the keys of this segment, so a reordered or missing key breaks it.', measured: false };
      const probe = seg.format === 'json' || seg.format === 'kvp' ? probeFragile(fns, seg.format, lines) : null;
      if (probe === true) { f.measured = true; f.why += ' Measured: shuffling the key order loses extracted values.'; }
      else if (probe === false) { f.measured = true; f.reliability = 'positional'; f.why = 'A regex names the keys, but extraction survived shuffling the key order and a dropped key.'; }
    } else {
      f = { segment: name, method: 'none', reliability: 'unknown', why: 'No recognised method reads this segment.', measured: false };
    }
    findings.push(f);
  }
  const known = findings.filter(x => x.reliability !== 'unknown');
  const grade: Reliability = known.length ? known.reduce((w, x) => (RANK[x.reliability] < RANK[w.reliability] ? x : w)).reliability : 'unknown';
  return { grade, findings };
}

/** Deterministic AI guidance: each segment and the method to read it with. */
export function complexityGuidance(complexity: ExtractionComplexity): string {
  const segs = flatten(complexity.shape);
  const lines = segs.map(s => {
    const m = METHOD_RELIABILITY[s.format];
    return `- ${describe(s)}${s.field ? ` (${s.field})` : ''}: use ${m.preferred} (${m.reliability})`;
  });
  return [
    `This event has ${complexity.formats.length} formats layered together (${complexity.level}). Read each segment with its preferred method:`,
    ...lines,
    'Do not use regex_extract to read JSON or key=value keys. Capture the segment into a scratch field with one positional regex, then parse it with a serde.',
  ].join('\n');
}

/** Guidance handed to aiParse: operator text first, then the complexity text for
 *  compound/complex events; undefined when there is nothing to say. */
export function mergeParseGuidance(operator: string | undefined, complexity: ExtractionComplexity | null | undefined): string | undefined {
  const extra = complexity && complexity.level !== 'simple' ? complexityGuidance(complexity) : '';
  const op = (operator || '').trim() ? operator : '';
  if (op && extra) return `${op}\n\n${extra}`;
  return op || extra || undefined;
}

/** Candidate label for the planner's output, e.g. `planned (syslog + json + kvp)`. */
export function plannedLabel(complexity: ExtractionComplexity): string {
  return `planned (${complexity.formats.join(' + ')})`;
}

/** Stage reason for a complex event, e.g. `Complexity: complex (65) — syslog + json + kvp`. */
export function complexityReason(complexity: ExtractionComplexity): string | null {
  return complexity.level === 'complex' ? `Complexity: complex (${complexity.score}) — ${complexity.formats.join(' + ')}` : null;
}

/** A candidate "works" at or above the repair retry floor (one number, imported). */
export const RELIABILITY_ELIGIBLE_FLOOR = QUALITY_RETRY_FLOOR;

const GRADE_TIER: Record<Reliability, number> = { reliable: 2, positional: 1, unknown: 1, fragile: 0 };

/** Is candidate `a` better than `b`? A full tie keeps the earlier candidate (false). */
export function preferCandidate(
  a: { score: number; reliability?: ReliabilityAudit },
  b: { score: number; reliability?: ReliabilityAudit },
): boolean {
  const aWorks = a.score >= RELIABILITY_ELIGIBLE_FLOOR;
  const bWorks = b.score >= RELIABILITY_ELIGIBLE_FLOOR;
  if (aWorks !== bWorks) return aWorks;
  if (aWorks) {
    const ga = GRADE_TIER[a.reliability?.grade ?? 'unknown'];
    const gb = GRADE_TIER[b.reliability?.grade ?? 'unknown'];
    if (ga !== gb) return ga > gb;
  }
  return a.score > b.score;
}
