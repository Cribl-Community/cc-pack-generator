// Spec 300: the TA's index-time half (event breaking, timestamp, TRANSFORMS-*, SEDCMD-*,
// INDEXED_EXTRACTIONS) translated into Cribl pipeline functions, in Splunk's order. Pure:
// imports the TA core (297) only, never AI, network, node:* or the pack builder.
//
// Every index-time key of the stanza yields exactly one IndexTimeItem, so the UI table and the
// README can never miss one. A key that cannot be translated faithfully is `manual` (the user
// finishes it by hand) or `unsupported`; nothing here ever emits a wrong time or a guessed rule.
import { pcreToJs, type TaKey, type TaSourcetypeDefinition, type TaTransform } from './splunk-ta';
import type { PipelineFunction } from './source-recognition';
import { epochMsExprSource } from './epoch-ms';

export type IndexTimeState = 'applied' | 'manual' | 'unsupported';
export type IndexTimeItem = { key: string; state: IndexTimeState; note: string };
export type CriblBreakerRule = { name: string; type: 'regex'; eventBreakerRegex: string; maxEventBytes: number };
export type IndexTimeTranslation = { functions: PipelineFunction[]; breaker: CriblBreakerRule | null; items: IndexTimeItem[] };

/** Splunk's TRUNCATE default (bytes per event). */
export const SPLUNK_DEFAULT_TRUNCATE = 10000;
/** Splunk's MAX_TIMESTAMP_LOOKAHEAD default (characters). */
export const SPLUNK_DEFAULT_LOOKAHEAD = 128;
/** The description prefix of every function this module emits (View mapping groups on it). */
export const INDEX_TIME_DESCRIPTION = 'TA index-time';

/* ── small helpers ── */

const q = (s: string) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const reLit = (source: string, flags = '') => `/${escapeSlashes(source)}/${flags}`;
/** Escape the `/` a regex literal needs escaped, leaving already-escaped ones and class contents alone. */
function escapeSlashes(src: string): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { out += c + (src[i + 1] ?? ''); i++; continue; }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    out += c === '/' && !inClass ? '\\/' : c;
  }
  return out;
}
/** A PCRE fragment as JS regex source (flags folded away), or null when it cannot be translated. */
function js(re: string): { source: string; flags: string } | null {
  const r = pcreToJs(re);
  return 'unsupported' in r ? null : r;
}
/** Turn every capturing group (plain or named) into a non-capturing one, outside classes and escapes. */
export function nonCapturing(src: string): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { out += c + (src[i + 1] ?? ''); i++; continue; }
    if (inClass) { if (c === ']') inClass = false; out += c; continue; }
    if (c === '[') { inClass = true; out += c; continue; }
    if (c === '(') {
      if (src[i + 1] !== '?') { out += '(?:'; continue; }
      const named = /^\(\?(?:P?<)([A-Za-z_]\w*)>/.exec(src.slice(i));
      if (named) { out += '(?:'; i += named[0].length - 1; continue; }
    }
    out += c;
  }
  return out;
}
/** A bare field reference, or a safe accessor for any other name. */
const fieldRef = (name: string) => (/^[A-Za-z_]\w*$/.test(name) ? name : `__e[${q(name)}]`);
/** The expression a transform reads from (SOURCE_KEY), or null for a key Cribl has no field for. */
function sourceExpr(sourceKey: string | undefined): string | null {
  const k = String(sourceKey ?? '').trim();
  if (!k || k === '_raw') return '_raw';
  const meta: Record<string, string> = { 'MetaData:Host': 'host', 'MetaData:Source': 'source', 'MetaData:Sourcetype': 'sourcetype', '_MetaData:Index': 'index' };
  if (meta[k]) return `String(${meta[k]} || '')`;
  const f = /^field:(.+)$/.exec(k);
  return f ? `String(${fieldRef(f[1].trim())} || '')` : null;
}
/** A Splunk FORMAT value with `$n` → an expression over `<src>.match(<re>)`. */
function formatExpr(format: string, re: string, src: string): string {
  const parts = String(format).split(/(\$\d)/).filter((p) => p !== '');
  if (!parts.length) return "''";
  return parts.map((p) => (/^\$\d$/.test(p) ? `${src}.match(${re})[${p.slice(1)}]` : q(p))).join(' + ');
}

/* ── timestamp ── */

/**
 * strftime specifiers this translator maps, with NAMED groups (log_time is assembled from them).
 * Kept apart from xsiam-parse-conformance's timeFormatToRegex on purpose: that one has no named
 * groups and accepts specifiers (%j, %y, %I/%p) that cannot be assembled into a correct date here.
 */
const TIME_SPECS: [string, string][] = [
  ['%:z', '(?<zh>[+-]\\d{2}):(?<zm>\\d{2})'], ['%3N', '(?<f>\\d{3})'], ['%6N', '(?<f>\\d{6})'], ['%9N', '(?<f>\\d{9})'],
  // Other sub-second widths keep milliseconds (the first three digits); Splunk stores no finer time.
  ['%4N', '(?<f>\\d{3})\\d'], ['%5N', '(?<f>\\d{3})\\d{2}'], ['%7N', '(?<f>\\d{3})\\d{4}'], ['%8N', '(?<f>\\d{3})\\d{5}'],
  ['%Y', '(?<Y>\\d{4})'], ['%y', '(?<y>\\d{2})'], ['%m', '(?<m>\\d{2})'], ['%d', '(?<d>\\d{2})'], ['%e', '\\s?(?<d>\\d{1,2})'],
  ['%H', '(?<H>\\d{2})'], ['%M', '(?<M>\\d{2})'], ['%S', '(?<S>\\d{2})'], ['%b', '(?<b>[A-Za-z]{3})'],
  ['%T', '(?<H>\\d{2}):(?<M>\\d{2}):(?<S>\\d{2})'], ['%F', '(?<Y>\\d{4})-(?<m>\\d{2})-(?<d>\\d{2})'],
  ['%s', '(?<s>\\d{10}(?:\\.\\d+)?)'], ['%z', '(?<zh>[+-]\\d{2})(?<zm>\\d{2})'], ['%Z', '(?<Z>UTC|GMT)'],
];
type TimeRegex = { source: string; groups: Set<string>; unsupported: string | null };
/** A TIME_FORMAT as a JS regex with named groups; `unsupported` names the first specifier it cannot map. */
export function timeFormatRegex(format: string): TimeRegex {
  let source = '';
  const groups = new Set<string>();
  for (let i = 0; i < format.length;) {
    if (format[i] === '%') {
      const hit = TIME_SPECS.find(([s]) => format.startsWith(s, i));
      if (!hit) return { source, groups, unsupported: format.slice(i, i + 2) };
      if (groups.has(hit[0])) return { source, groups, unsupported: `${hit[0]} twice` };
      for (const g of hit[1].matchAll(/\?<(\w+)>/g)) {
        if (groups.has(`g:${g[1]}`)) return { source, groups, unsupported: `${hit[0]} repeats a field` };
        groups.add(`g:${g[1]}`);
      }
      groups.add(hit[0]);
      source += hit[1];
      i += hit[0].length;
      continue;
    }
    const c = format[i];
    source += /\s/.test(c) ? '\\s+' : c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    i++;
  }
  return { source, groups, unsupported: null };
}
const hasG = (t: TimeRegex, g: string) => t.groups.has(`g:${g}`);

type TimePlan = { log: string; note: string } | { manual: string };
/** The log_time replace template for a mapped format, or why it must be finished by hand. */
function timeTemplate(t: TimeRegex, tz: string | undefined): TimePlan {
  const zoneIn = hasG(t, 'zh') ? '$<zh>:$<zm>' : hasG(t, 'Z') ? 'Z' : null;
  let zone = zoneIn;
  let note = '';
  if (!zone) {
    const z = String(tz ?? '').trim();
    if (!z) { zone = 'Z'; note = 'no zone in the TA: read as UTC'; }
    else if (/^(UTC|GMT|Etc\/UTC|Etc\/GMT|Z)$/i.test(z)) { zone = 'Z'; note = `TZ = ${z}`; }
    else return { manual: `TZ = ${z} is a named zone; Cribl eval has no zone database. Set the zone on the Cribl Source, or add it by hand.` };
  }
  if (hasG(t, 's')) return { log: '$<s>', note: 'epoch seconds' };
  const time = hasG(t, 'H') && hasG(t, 'M') && hasG(t, 'S') ? '$<H>:$<M>:$<S>' : null;
  if (!time) return { manual: 'TIME_FORMAT has no full time of day (%H:%M:%S or %T)' };
  if (hasG(t, 'b')) {
    if (!hasG(t, 'd')) return { manual: 'TIME_FORMAT has a month name but no day' };
    if (!hasG(t, 'Y')) return { log: 'MATCH', note: note || 'syslog date without a year: the year is resolved like a syslog line' };
    return { log: `$<b> $<d> $<Y> ${time}${zone === 'Z' ? ' Z' : ` ${zone}`}`, note: note || 'month name' };
  }
  // %y: a two-digit year, read as 20yy (log data from before 2000 is not expected).
  const year = hasG(t, 'Y') ? '$<Y>' : hasG(t, 'y') ? '20$<y>' : null;
  if (!(year && hasG(t, 'm') && hasG(t, 'd'))) return { manual: 'TIME_FORMAT needs a year, month and day (%Y or %y, %m, %d)' };
  const yNote = !hasG(t, 'Y') ? 'two-digit year read as 20yy' : '';
  return { log: `${year}-$<m>-$<d>T${time}${hasG(t, 'f') ? '.$<f>' : ''}${zone}`, note: [note || 'ISO date', yNote].filter(Boolean).join('; ') };
}

/* ── line breaking ── */

/** Split a regex at its top-level capturing groups: [head, group body, tail] for exactly one group. */
function splitOneGroup(src: string): { head: string; grp: string; tail: string } | { count: number } {
  const groups: { start: number; end: number }[] = [];
  let depth = 0;
  let inClass = false;
  let start = -1;
  let capturing = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c === '(') {
      if (depth === 0) { start = i; capturing = src[i + 1] !== '?'; }
      depth++;
    } else if (c === ')') {
      depth--;
      if (depth === 0 && capturing) groups.push({ start, end: i });
    }
  }
  if (groups.length !== 1) return { count: groups.length };
  const g = groups[0];
  return { head: src.slice(0, g.start), grp: src.slice(g.start + 1, g.end), tail: src.slice(g.end + 1) };
}
const isLookahead = (s: string) => /^\(\?[=!]/.test(s) && splitOneGroup(s.replace(/^\(\?[=!]/, '(')).hasOwnProperty('grp') && s.endsWith(')');

/** LINE_BREAKER → Cribl event breaker regex (`/…/`), or why not. */
export function lineBreakerRegex(lineBreaker: string): { regex: string } | { manual: string } {
  const conv = js(lineBreaker);
  if (!conv) return { manual: 'LINE_BREAKER uses PCRE that JavaScript does not support' };
  const parts = splitOneGroup(conv.source);
  if (!('grp' in parts)) return { manual: `LINE_BREAKER needs exactly one capturing group (it has ${parts.count})` };
  const head = parts.head ? `(?<=${parts.head})` : '';
  const tail = !parts.tail ? '' : isLookahead(parts.tail) ? parts.tail : `(?=${parts.tail})`;
  return { regex: `/${escapeSlashes(head + parts.grp + tail)}/` };
}

/* ── the translator ── */

const BREAK_KEYS = new Set(['LINE_BREAKER', 'LINE_BREAKER_LOOKBEHIND', 'SHOULD_LINEMERGE', 'BREAK_ONLY_BEFORE', 'BREAK_ONLY_BEFORE_DATE',
  'MUST_BREAK_AFTER', 'MUST_NOT_BREAK_AFTER', 'MUST_NOT_BREAK_BEFORE', 'MAX_EVENTS', 'TRUNCATE']);
const TIME_KEYS = new Set(['TIME_PREFIX', 'TIME_FORMAT', 'MAX_TIMESTAMP_LOOKAHEAD', 'TZ', 'DATETIME_CONFIG']);
const IDX_KEYS = new Set(['INDEXED_EXTRACTIONS', 'FIELD_DELIMITER', 'FIELD_QUOTE', 'FIELD_NAMES', 'HEADER_FIELD_LINE_NUMBER', 'TIMESTAMP_FIELDS']);

const add = (description: string, name: string, value: string): PipelineFunction =>
  ({ id: 'eval', filter: 'true', description: `${INDEX_TIME_DESCRIPTION}: ${description}`, conf: { add: [{ name, value }] } });

/** One transform as eval adds, or why not. Pushes queue routing onto `queue` (the drop comes later). */
function transformFns(key: string, t: TaTransform): { fns: PipelineFunction[]; queue: boolean } | { problem: string; unsupported?: boolean } {
  if (t.role === 'extract' || t.role === 'lookup' || t.role === 'unsupported') {
    return { problem: `${t.name}: a ${t.role === 'unsupported' ? 'transform type Cribl has no index-time equivalent for' : `${t.role} transform used at index time`}`, unsupported: true };
  }
  const src = sourceExpr(t.keys.SOURCE_KEY);
  if (!src) return { problem: `${t.name}: SOURCE_KEY = ${t.keys.SOURCE_KEY} has no Cribl field` };
  const conv = js(String(t.keys.REGEX ?? ''));
  if (!conv || !String(t.keys.REGEX ?? '').trim()) return { problem: `${t.name}: REGEX is missing or uses PCRE that JavaScript does not support` };
  const re = reLit(conv.source, conv.flags);
  const test = `${re}.test(${src})`;
  const fmt = String(t.keys.FORMAT ?? '').trim();
  const d = `${key} → ${t.name}`;
  switch (t.role) {
    case 'sourcetype_rewrite': {
      const st = /^sourcetype::(.+)$/.exec(fmt)?.[1]?.trim();
      if (!st) return { problem: `${t.name}: FORMAT = ${fmt} is not sourcetype::<name>` };
      return { fns: [add(`${d} (sourcetype rewrite)`, 'sourcetype', `${test} ? ${formatExpr(st, re, src)} : sourcetype`)], queue: false };
    }
    case 'index_route':
      return { fns: [add(`${d} (index route)`, 'index', `${test} ? ${formatExpr(fmt, re, src)} : index`)], queue: false };
    case 'host_rewrite': {
      const h = /^host::(.*)$/.exec(fmt)?.[1] ?? fmt;
      return { fns: [add(`${d} (host rewrite)`, 'host', `${test} ? ${formatExpr(h, re, src)} : host`)], queue: false };
    }
    case 'null_queue': {
      if (!/^(nullQueue|indexQueue)$/.test(fmt)) return { problem: `${t.name}: queue FORMAT = ${fmt} is neither nullQueue nor indexQueue` };
      return { fns: [add(`${d} (route to ${fmt})`, '__queue', `${test} ? ${q(fmt)} : __queue`)], queue: true };
    }
    case 'raw_rewrite':
      return { fns: [add(`${d} (_raw rewrite)`, '_raw', `${test} ? ${formatExpr(fmt, re, src)} : _raw`)], queue: false };
    case 'indexed_field': {
      const pairs = fmt.split(/\s+/).filter(Boolean).map((p) => /^([^:]+)::(.*)$/.exec(p));
      if (!pairs.length || pairs.some((m) => !m || !/^[A-Za-z_][\w.]*$/.test(m[1]))) return { problem: `${t.name}: FORMAT = ${fmt} is not name::value pairs Cribl can write` };
      return { fns: pairs.map((m) => add(`${d} (indexed field ${m![1]})`, m![1], `${test} ? ${formatExpr(m![2], re, src)} : ${fieldRef(m![1])}`)), queue: false };
    }
    default:
      return { problem: `${t.name}: role ${t.role} is not translated`, unsupported: true };
  }
}

/** SEDCMD value → `_raw.replace(...)`, or why not. */
export function sedcmdExpr(value: string): { expr: string } | { manual: string } {
  const v = String(value ?? '').trim();
  if (/^y/.test(v)) return { manual: 'y/// (character translation) has no single safe Cribl expression' };
  const m = /^s(.)/.exec(v);
  if (!m) return { manual: `not an s/// command: ${v}` };
  const dl = m[1];
  const parts: string[] = [];
  let cur = '';
  for (let i = 2; i < v.length; i++) {
    const c = v[i];
    if (c === '\\' && v[i + 1] === dl) { cur += dl === '/' ? '\\/' : dl; i++; continue; }
    if (c === '\\') { cur += c + (v[i + 1] ?? ''); i++; continue; }
    if (c === dl) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  if (parts.length !== 3) return { manual: `could not read s${dl}regex${dl}replacement${dl}flags` };
  const [re, rep, flags] = parts;
  if (/[^g\d]/.test(flags)) return { manual: `flags "${flags}" are not translated` };
  if (/^\d+$/.test(flags) && flags !== '1') return { manual: `replacing only match ${flags} is not translated` };
  const conv = js(re);
  if (!conv) return { manual: 'the regex uses PCRE that JavaScript does not support' };
  const jsRep = rep.replace(/\\(\d)/g, '$$$1').replace(/(^|[^\\])&/g, '$1$$&').replace(/\\&/g, '&');
  return { expr: `_raw.replace(${reLit(conv.source, (flags.includes('g') ? 'g' : '') + conv.flags)}, ${q(jsRep)})` };
}

/** Build the two timestamp evals over `srcExpr`, or explain why there are none. */
function timeFns(keys: Map<string, TaKey>, srcExpr: string, fromField: boolean):
  { fns: PipelineFunction[]; note: string } | { manual: string } | { ingest: string } {
  const dc = keys.get('DATETIME_CONFIG')?.value?.trim();
  if (dc && /^(CURRENT|NONE)$/i.test(dc)) return { ingest: `DATETIME_CONFIG = ${dc}: ingest time` };
  if (dc) return { manual: `DATETIME_CONFIG = ${dc} points at a custom datetime file; not translated` };
  const format = keys.get('TIME_FORMAT')?.value;
  if (!format) return autoTimeFns(keys, srcExpr, fromField);
  const t = timeFormatRegex(format);
  if (t.unsupported) return { manual: `TIME_FORMAT specifier ${t.unsupported} is not translated` };
  const plan = timeTemplate(t, keys.get('TZ')?.value);
  if ('manual' in plan) return plan;
  let prefix = '';
  if (!fromField) {
    const p = keys.get('TIME_PREFIX')?.value;
    if (p) {
      const conv = js(p);
      if (!conv) return { manual: 'TIME_PREFIX uses PCRE that JavaScript does not support' };
      prefix = conv.source.startsWith('^') ? `^(?:${nonCapturing(conv.source.slice(1))})` : `^[\\s\\S]*?(?:${nonCapturing(conv.source)})`;
    }
  }
  const la = Number(keys.get('MAX_TIMESTAMP_LOOKAHEAD')?.value ?? SPLUNK_DEFAULT_LOOKAHEAD);
  const lookahead = Number.isFinite(la) && la >= 0 ? Math.floor(la) : SPLUNK_DEFAULT_LOOKAHEAD;
  const lead = prefix || `^[\\s\\S]{0,${lookahead}}?`;
  const ts = plan.log === 'MATCH' ? `(?<all>${t.source})` : t.source;
  const re = reLit(`${lead}${ts}[\\s\\S]*$`);
  const tpl = plan.log === 'MATCH' ? '$<all>' : plan.log;
  let built = `${srcExpr}.replace(${re}, ${q(tpl)})`;
  if (t.groups.has('%e') && !t.groups.has('%b')) built += `.replace(/^(?<a>\\d{4}-\\d{2}-)(?<b>\\d)T/, '$<a>0$<b>T')`;
  const log = add(`TIME_FORMAT ${format} → log_time`, 'log_time', `${re}.test(${srcExpr}) ? ${built} : log_time`);
  return { fns: [log], note: `${plan.note}${prefix ? '' : lookahead !== SPLUNK_DEFAULT_LOOKAHEAD ? `; first ${lookahead} characters` : ''}` };
}

/**
 * No TIME_FORMAT: Splunk recognises the timestamp itself, after TIME_PREFIX and within
 * MAX_TIMESTAMP_LOOKAHEAD characters. Cribl's Auto Timestamp does the same recognition; the text
 * after the prefix goes to a scratch field so the lookahead counts from there, as in Splunk.
 * A missing timestamp leaves _time as it was. Times without a zone are read as UTC.
 */
function autoTimeFns(keys: Map<string, TaKey>, srcExpr: string, fromField: boolean): { fns: PipelineFunction[]; note: string } | { manual: string } {
  let from = srcExpr;
  const fns: PipelineFunction[] = [];
  const p = fromField ? undefined : keys.get('TIME_PREFIX')?.value;
  if (p) {
    const conv = js(p);
    if (!conv) return { manual: 'TIME_PREFIX uses PCRE that JavaScript does not support' };
    const lead = conv.source.startsWith('^') ? `^(?:${nonCapturing(conv.source.slice(1))})` : `^[\\s\\S]*?(?:${nonCapturing(conv.source)})`;
    const re = reLit(lead, conv.flags);
    fns.push(add(`TIME_PREFIX ${p} → the text after it`, '__ta_ts', `${re}.test(${srcExpr}) ? ${srcExpr}.replace(${re}, '') : undefined`));
    from = '__ta_ts';
  }
  const la = Number(keys.get('MAX_TIMESTAMP_LOOKAHEAD')?.value ?? SPLUNK_DEFAULT_LOOKAHEAD);
  const lookahead = Number.isFinite(la) && la > 0 ? Math.floor(la) : SPLUNK_DEFAULT_LOOKAHEAD;
  fns.push({
    id: 'auto_timestamp', filter: p ? '__ta_ts !== undefined' : 'true', description: `TA index-time: timestamp recognised automatically (no TIME_FORMAT), first ${lookahead} characters${p ? ' after TIME_PREFIX' : ''}`,
    conf: { srcField: from, dstField: '_time', defaultTimezone: 'utc', timeExpression: 'time.getTime() / 1000', offset: 0, maxLen: lookahead, defaultTime: 'none', latestDateAllowed: '+1week', earliestDateAllowed: '-420weeks',
      // Forms Cribl's recogniser misses that TAs rely on (checked in a live Cribl preview): Windows DHCP server logs.
      timestamps: [{ regex: '/(\\d{2}\\/\\d{2}\\/\\d{2},\\d{2}:\\d{2}:\\d{2})/', strptime: '%m/%d/%y,%H:%M:%S' }] },
  });
  if (p) fns.push({ id: 'eval', filter: 'true', description: 'TA index-time: drop the timestamp scratch field', conf: { remove: ['__ta_ts'] } });
  return { fns, note: `no TIME_FORMAT: Cribl Auto Timestamp recognises it, like Splunk${p ? ', after TIME_PREFIX' : ''}; times without a zone are read as UTC` };
}

/**
 * Translate a sourcetype's index-time keys. `_time` follows `log_time` through the app's
 * epoch-milliseconds expression (src/epoch-ms.ts, the body of pack-builder's epochMsExpr).
 */
export function translateIndexTime(def: TaSourcetypeDefinition, opts: { epochMs?: (src: string) => string; off?: Iterable<string> } = {}): IndexTimeTranslation {
  const epochMs = opts.epochMs ?? epochMsExprSource;
  // Keys the user switched off in View mapping: their item says so and they emit nothing.
  const off = new Set(opts.off ?? []);
  const items: IndexTimeItem[] = [];
  for (const k of def.indexTime) if (off.has(k.key)) items.push({ key: k.key, state: 'manual', note: 'switched off in View mapping' });
  const keys = new Map(def.indexTime.filter((k) => !off.has(k.key)).map((k) => [k.key, k]));
  const set = (key: string, state: IndexTimeState, note: string) => { if (keys.has(key) && !items.some((i) => i.key === key)) items.push({ key, state, note }); };
  const functions: PipelineFunction[] = [];

  // 1. INDEXED_EXTRACTIONS (structured input: parsed before the typing pipeline in Splunk).
  let timeSrc = '_raw';
  let timeFromField = false;
  const ie = keys.get('INDEXED_EXTRACTIONS')?.value?.trim().toLowerCase();
  if (ie) {
    const names = String(keys.get('FIELD_NAMES')?.value ?? '').split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
    const delim = keys.get('FIELD_DELIMITER')?.value?.trim();
    const quote = keys.get('FIELD_QUOTE')?.value?.trim();
    let fn: PipelineFunction | null = null;
    let why = '';
    if (ie === 'json') fn = { id: 'serde', filter: 'true', description: `${INDEX_TIME_DESCRIPTION}: INDEXED_EXTRACTIONS = json`, conf: { mode: 'extract', type: 'json', srcField: '_raw', cleanFields: true } };
    else if (ie === 'csv' || ie === 'tsv' || ie === 'psv') {
      if (!names.length) why = 'the header line is read at the source; paste the column names into FIELD_NAMES';
      else {
        const d = ie === 'tsv' ? '\t' : ie === 'psv' ? '|' : (delim && delim !== ',' ? (delim === 'tab' ? '\t' : delim === 'space' ? ' ' : delim) : ',');
        fn = d === ','
          ? { id: 'serde', filter: 'true', description: `${INDEX_TIME_DESCRIPTION}: INDEXED_EXTRACTIONS = ${ie}`, conf: { mode: 'extract', type: 'csv', srcField: '_raw', fields: names, cleanFields: true, ...(quote ? { quoteChar: quote } : {}) } }
          : { id: 'serde', filter: 'true', description: `${INDEX_TIME_DESCRIPTION}: INDEXED_EXTRACTIONS = ${ie}`, conf: { mode: 'extract', type: 'delim', srcField: '_raw', fields: names, delimChar: d, cleanFields: true, ...(quote ? { quoteChar: quote } : {}) } };
      }
    } else why = `INDEXED_EXTRACTIONS = ${ie} is not translated`;
    if (fn) {
      functions.push(fn);
      set('INDEXED_EXTRACTIONS', 'applied', `parsed into fields (${ie})`);
      for (const k of ['FIELD_NAMES', 'FIELD_DELIMITER', 'FIELD_QUOTE']) set(k, 'applied', `used by the ${ie} parser`);
      set('HEADER_FIELD_LINE_NUMBER', 'manual', 'the header line is skipped at the source; drop it there');
      const tf = String(keys.get('TIMESTAMP_FIELDS')?.value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (tf.length === 1) { timeSrc = `String(${fieldRef(tf[0])} || '')`; timeFromField = true; }
      if (tf.length) set('TIMESTAMP_FIELDS', tf.length === 1 ? 'applied' : 'manual', tf.length === 1 ? `the timestamp is read from ${tf[0]}` : 'several timestamp fields are not combined');
    } else {
      set('INDEXED_EXTRACTIONS', 'manual', why);
      for (const k of ['FIELD_NAMES', 'FIELD_DELIMITER', 'FIELD_QUOTE', 'HEADER_FIELD_LINE_NUMBER', 'TIMESTAMP_FIELDS']) set(k, 'manual', 'with INDEXED_EXTRACTIONS');
    }
  }
  for (const k of IDX_KEYS) set(k, 'manual', 'only used with INDEXED_EXTRACTIONS');

  // 2. TRANSFORMS-* and SEDCMD-* in class order, as one sequence (Splunk's typing pipeline).
  const seq = def.indexTime
    .filter((k) => keys.has(k.key) && k.cls !== null && ['TRANSFORMS', 'SEDCMD'].includes(k.prefix.toUpperCase()))
    .map((k, i) => ({ k, i }))
    .sort((a, b) => (a.k.cls! < b.k.cls! ? -1 : a.k.cls! > b.k.cls! ? 1 : a.i - b.i))
    .map(({ k }) => k);
  let queue = false;
  for (const k of seq) {
    if (k.prefix.toUpperCase() === 'SEDCMD') {
      const r = sedcmdExpr(k.value);
      if ('expr' in r) { functions.push(add(`${k.key} (mask)`, '_raw', r.expr)); set(k.key, 'applied', 'applied to _raw'); }
      else set(k.key, 'manual', r.manual);
      continue;
    }
    const ts = def.transforms.filter((t) => t.usedBy === k.key);
    const problems: string[] = [];
    let unsupported = 0;
    for (const t of ts) {
      const r = transformFns(k.key, t);
      if ('fns' in r) { functions.push(...r.fns); queue ||= r.queue; } else { problems.push(r.problem); if (r.unsupported) unsupported++; }
    }
    const missing = k.value.split(',').map((s) => s.trim()).filter((n) => n && !ts.some((t) => t.name === n));
    for (const n of missing) problems.push(`${n}: not defined in transforms.conf`);
    if (!problems.length) set(k.key, 'applied', ts.map((t) => `${t.name} (${t.role.replace(/_/g, ' ')})`).join(', '));
    else set(k.key, unsupported && unsupported === ts.length && !missing.length ? 'unsupported' : 'manual', problems.join('; '));
  }
  if (queue) {
    functions.push({ id: 'drop', filter: "__queue == 'nullQueue'", description: `${INDEX_TIME_DESCRIPTION}: drop what the TA sends to the nullQueue`, conf: {} });
    functions.push({ id: 'eval', filter: 'true', description: `${INDEX_TIME_DESCRIPTION}: remove the queue scratch field`, conf: { remove: ['__queue'] } });
  }

  // 3. INGEST_EVAL, CHARSET.
  set('INGEST_EVAL', 'manual', 'INGEST_EVAL is not translated: add it to the pack by hand from the line below');
  const cs = keys.get('CHARSET')?.value?.trim();
  if (cs) set('CHARSET', /^(UTF-?8|AUTO)$/i.test(cs) ? 'applied' : 'manual', /^(UTF-?8|AUTO)$/i.test(cs) ? `${cs}: Cribl reads UTF-8` : `${cs}: convert the encoding at the source`);

  // 4. Timestamp.
  const anyTime = [...TIME_KEYS].some((k) => keys.has(k));
  if (anyTime) {
    const tr = timeFns(keys, timeSrc, timeFromField);
    if ('fns' in tr) {
      functions.push(...tr.fns);
      functions.push(add('log_time → _time', '_time', `log_time ? ${epochMs('log_time')} / 1000 : _time`));
      set('TIME_FORMAT', 'applied', tr.note);
      set('TIME_PREFIX', 'applied', timeFromField ? 'not used: the time comes from a field' : 'the timestamp is read after it');
      set('MAX_TIMESTAMP_LOOKAHEAD', 'applied', 'limits where the timestamp is searched');
      set('TZ', 'applied', tr.note);
      set('DATETIME_CONFIG', 'applied', 'default');
    } else if ('ingest' in tr) {
      set('DATETIME_CONFIG', 'applied', tr.ingest);
      for (const k of TIME_KEYS) set(k, 'applied', 'not used: ingest time');
    } else {
      for (const k of TIME_KEYS) set(k, 'manual', tr.manual);
    }
  }

  // 5. Line breaking → a breaker ruleset (applies at the Source).
  const breaker = breakerFor(def, keys, set);

  for (const k of keys.values()) set(k.key, 'manual', 'not translated');
  return { functions, breaker, items: def.indexTime.map((k) => items.find((i) => i.key === k.key)!).filter(Boolean) };
}

function breakerFor(def: TaSourcetypeDefinition, keys: Map<string, TaKey>, set: (k: string, s: IndexTimeState, n: string) => void): CriblBreakerRule | null {
  if (![...BREAK_KEYS].some((k) => keys.has(k))) return null;
  const name = `splunk_ta_${def.sourcetype.replace(/[^A-Za-z0-9_]+/g, '_')}`;
  const truncRaw = keys.get('TRUNCATE')?.value?.trim();
  const trunc = truncRaw === undefined ? SPLUNK_DEFAULT_TRUNCATE : Number(truncRaw);
  const maxEventBytes = Number.isFinite(trunc) && trunc > 0 ? Math.floor(trunc) : 51200;
  const merge = /^(true|1)$/i.test(keys.get('SHOULD_LINEMERGE')?.value?.trim() ?? '');
  const fail = (why: string) => { for (const k of BREAK_KEYS) set(k, 'manual', why); return null; };
  let regex: string | null = null;
  if (merge) {
    const before = keys.get('BREAK_ONLY_BEFORE')?.value;
    const other = ['MUST_BREAK_AFTER', 'MUST_NOT_BREAK_AFTER', 'MUST_NOT_BREAK_BEFORE'].filter((k) => keys.has(k));
    if (other.length) return fail(`line merging with ${other.join(', ')} is not translated`);
    if (before) {
      const conv = js(before);
      if (!conv) return fail('BREAK_ONLY_BEFORE uses PCRE that JavaScript does not support');
      regex = `/[\\r\\n]+(?=${escapeSlashes(conv.source.replace(/^\^/, ''))})/`;
      set('BREAK_ONLY_BEFORE', 'applied', 'a new event starts at a line that matches it');
    } else if (!/^(false|0)$/i.test(keys.get('BREAK_ONLY_BEFORE_DATE')?.value?.trim() ?? 'true')) {
      const tf = keys.get('TIME_FORMAT')?.value;
      const t = tf ? timeFormatRegex(tf) : null;
      if (!t || t.unsupported) return fail('BREAK_ONLY_BEFORE_DATE needs a TIME_FORMAT this translator can read');
      regex = `/[\\r\\n]+(?=${escapeSlashes(t.source.replace(/\?<\w+>/g, '?:'))})/`;
      set('BREAK_ONLY_BEFORE_DATE', 'applied', 'a new event starts at a line that begins with the timestamp');
    } else return fail('SHOULD_LINEMERGE = true without BREAK_ONLY_BEFORE(_DATE) merges by rules that are not translated');
    set('SHOULD_LINEMERGE', 'applied', 'lines are merged into events by the breaker');
    set('LINE_BREAKER', 'applied', 'lines are split, then merged by BREAK_ONLY_BEFORE');
  } else if (keys.has('LINE_BREAKER')) {
    const r = lineBreakerRegex(keys.get('LINE_BREAKER')!.value);
    if ('manual' in r) return fail(r.manual);
    regex = r.regex;
    set('LINE_BREAKER', 'applied', `breaker ${regex}`);
    set('SHOULD_LINEMERGE', 'applied', 'one event per break');
  } else {
    regex = '/[\\r\\n]+/';
    set('SHOULD_LINEMERGE', 'applied', 'one event per line');
  }
  set('TRUNCATE', 'applied', `max event size ${maxEventBytes} bytes`);
  set('LINE_BREAKER_LOOKBEHIND', 'applied', 'Cribl reads the whole chunk');
  set('MAX_EVENTS', 'applied', `Splunk merged at most ${keys.get('MAX_EVENTS')?.value} lines; the breaker's max event size bounds it here`);
  for (const k of ['BREAK_ONLY_BEFORE', 'BREAK_ONLY_BEFORE_DATE', 'MUST_BREAK_AFTER', 'MUST_NOT_BREAK_AFTER', 'MUST_NOT_BREAK_BEFORE']) set(k, 'applied', 'not used: lines are not merged');
  return { name, type: 'regex', eventBreakerRegex: regex, maxEventBytes };
}


/** The breaker as a Cribl ruleset for the pack's default/breakers.yml (same shape as the mirrored XSIAM ones). */
export function taBreakerRuleset(b: CriblBreakerRule): Record<string, unknown> {
  return {
    [b.name]: {
      lib: 'custom',
      description: 'Event breaking from the Splunk TA (LINE_BREAKER / SHOULD_LINEMERGE). Attach this ruleset to the Source that receives the data.',
      rules: [{
        name: b.name, condition: 'true', type: b.type, eventBreakerRegex: b.eventBreakerRegex,
        timestampAnchorRegex: '/^/', timestamp: { type: 'auto', length: 150 }, timestampTimezone: 'utc',
        timestampEarliest: '-420weeks', timestampLatest: '+1week', maxEventBytes: b.maxEventBytes,
        disabled: false, parserEnabled: false, shouldUseDataRaw: false,
      }],
    },
  };
}

/**
 * What the TA's index-time typing (TRANSFORMS-* and SEDCMD-*, class order) does to ONE event, in plain
 * JavaScript, for scoring: whether it reaches the nullQueue, the sourcetype it is rewritten to and the
 * resulting _raw. Mirrors the eval functions translateIndexTime emits (same regexes, same order).
 */
export function taIndexTimeEffect(def: TaSourcetypeDefinition, raw: string, sourcetype = def.sourcetype, off: Iterable<string> = []):
  { dropped: boolean; sourcetype: string; raw: string } {
  const skip = new Set(off);
  let r = String(raw ?? '');
  let st = sourcetype;
  let queue: string | undefined;
  const seq = def.indexTime
    .filter((k) => k.cls !== null && ['TRANSFORMS', 'SEDCMD'].includes(k.prefix.toUpperCase()) && !skip.has(k.key))
    .map((k, i) => ({ k, i }))
    .sort((a, b) => (a.k.cls! < b.k.cls! ? -1 : a.k.cls! > b.k.cls! ? 1 : a.i - b.i))
    .map(({ k }) => k);
  const expand = (fmt: string, m: RegExpMatchArray) => fmt.replace(/\$(\d)/g, (_x, n) => m[Number(n)] ?? '');
  for (const k of seq) {
    if (k.prefix.toUpperCase() === 'SEDCMD') {
      const e = sedcmdExpr(k.value);
      if (!('expr' in e)) continue;
      const m = /^_raw\.replace\(\/((?:[^/\\]|\\.)*)\/([a-z]*), '((?:[^'\\]|\\.)*)'\)$/.exec(e.expr);
      if (m) r = r.replace(new RegExp(m[1].replace(/\\\//g, '/'), m[2]), m[3].replace(/\\(.)/g, '$1'));
      continue;
    }
    for (const t of def.transforms.filter((x) => x.usedBy === k.key)) {
      if (String(t.keys.SOURCE_KEY ?? '_raw').trim() !== '_raw' && String(t.keys.SOURCE_KEY ?? '').trim() !== '') continue;
      const conv = js(String(t.keys.REGEX ?? ''));
      if (!conv) continue;
      let m: RegExpMatchArray | null;
      try { m = r.match(new RegExp(conv.source, conv.flags)); } catch { continue; }
      if (!m) continue;
      const fmt = String(t.keys.FORMAT ?? '').trim();
      if (t.role === 'null_queue') queue = fmt;
      else if (t.role === 'sourcetype_rewrite') { const x = /^sourcetype::(.+)$/.exec(fmt); if (x) st = expand(x[1].trim(), m); }
      else if (t.role === 'raw_rewrite') r = expand(fmt, m);
    }
  }
  return { dropped: queue === 'nullQueue', sourcetype: st, raw: r };
}

/**
 * The pack README section for the TA's index-time half: every item with its state, the TA line to
 * finish by hand for each manual item, and where the breaker ruleset must be attached.
 */
export function indexTimeReadmeSection(t: IndexTimeTranslation, def: TaSourcetypeDefinition): string {
  const value = new Map(def.indexTime.map((k) => [k.key, k.value]));
  const label: Record<IndexTimeState, string> = { applied: 'done in the pack', manual: 'finish by hand', unsupported: 'not possible in Cribl' };
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [
    '## Index-time work done in this pack',
    '',
    `The TA's index-time settings for \`${def.sourcetype}\` (event breaking, timestamp, transforms, masking) normally run where Splunk parses the data: a heavy forwarder or the indexers. This pack does that work in Cribl instead, before the data reaches Splunk. "Send it to Splunk" below says how to keep Splunk from doing it a second time.`,
    '',
  ];
  if (!t.items.length) lines.push('The TA has no index-time settings for this sourcetype.', '');
  else {
    lines.push('| TA setting | In this pack | Note |', '|---|---|---|');
    for (const i of t.items) lines.push(`| \`${cell(i.key)}\` | ${label[i.state]} | ${cell(i.note)} |`);
    lines.push('');
  }
  const todo = t.items.filter((i) => i.state !== 'applied');
  if (todo.length) {
    lines.push('Finish these by hand (the TA lines, as written in props.conf):', '', '```');
    for (const i of todo) lines.push(`${i.key} = ${value.get(i.key) ?? ''}`);
    lines.push('```', '');
  }
  if (t.breaker) {
    lines.push(`**Event breaking** applies at the Source, and a pack cannot attach it to one: attach ruleset \`${t.breaker.name}\` (shipped in this pack) to the source that receives this data. It breaks on \`${t.breaker.eventBreakerRegex}\`, up to ${t.breaker.maxEventBytes} bytes per event.`, '');
  }
  return lines.join('\n');
}
