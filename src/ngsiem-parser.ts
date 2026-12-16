// NG-SIEM custom parser reader + CQL tokenizer. Pure and browser-safe: no AI, network or node:* imports.
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { contractAgreement, type DestinationContract } from './destination-contract';

/** The CrowdStrike NG SIEM "Custom Parser" destination format. */
export const NGSIEM_PARSER_FORMAT = 'nextgen_parser';

export type NgsiemParser = {
  name: string;
  script: string;
  tagFields: string[];
  removeBefore: string[];
  tests: { raw: string; expect: Record<string, string> }[];
};

export type CqlStage = { fn: string; args: string; raw: string };

/** Where the pack keeps a custom parser: `data/destination-formats/ngsiem-parser/<name>.yaml`. */
export const NGSIEM_PARSER_PACK_DIR = 'data/destination-formats/ngsiem-parser';

/** A parser name as a safe file stem: no separators, dots-only names or traversal. */
export function safeNgsiemParserFileName(name: string | null | undefined): string {
  const s = String(name ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 80);
  return s || 'parser';
}

/** The parser as YAML in the same shape `readNgsiemParser` reads back. */
export function ngsiemParserToYaml(p: NgsiemParser): string {
  const doc: Record<string, unknown> = { name: p.name, script: p.script };
  if (p.tagFields.length) doc.fieldsToTag = p.tagFields;
  if (p.removeBefore.length) doc.fieldsToBeRemovedBeforeParsing = p.removeBefore;
  if (p.tests.length) {
    doc.testCases = p.tests.map((t) => ({
      event: { rawString: t.raw },
      outputAssertions: Object.keys(t.expect).length ? { fieldsEqual: { ...t.expect } } : {},
    }));
  }
  return stringifyYaml(doc);
}

/** Pack entries for the parser (empty when there is none). Never goes to config/, logs, AI or pools. */
export function ngsiemParserPackEntries(p: NgsiemParser | null | undefined): { path: string; text: string }[] {
  if (!p || !p.script) return [];
  return [{ path: `${NGSIEM_PARSER_PACK_DIR}/${safeNgsiemParserFileName(p.name)}.yaml`, text: ngsiemParserToYaml(p) }];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => x != null).map((x) => String(x)) : []);

export function readNgsiemParser(text: string): NgsiemParser | { error: string } {
  const t = String(text ?? '').trim();
  if (!t) return { error: 'The parser file is empty.' };
  let doc: unknown;
  try {
    doc = t.startsWith('{') ? JSON.parse(t) : parseYaml(t);
  } catch (e) {
    return { error: `Could not read the parser file: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!isObj(doc)) return { error: 'The parser file is not a parser object.' };
  const name = typeof doc.name === 'string' ? doc.name.trim() : '';
  const script = typeof doc.script === 'string' ? doc.script : '';
  if (!name) return { error: 'The parser has no name.' };
  if (!script.trim()) return { error: 'The parser has no script.' };
  const tests: NgsiemParser['tests'] = [];
  if (Array.isArray(doc.testCases)) {
    for (const tc of doc.testCases) {
      if (!isObj(tc)) continue;
      const ev = isObj(tc.event) ? tc.event : {};
      if (typeof ev.rawString !== 'string') continue;
      const oa = isObj(tc.outputAssertions) ? tc.outputAssertions : {};
      const expect: Record<string, string> = {};
      if (isObj(oa.fieldsEqual)) for (const [k, v] of Object.entries(oa.fieldsEqual)) expect[k] = String(v);
      tests.push({ raw: ev.rawString, expect });
    }
  } else if (Array.isArray(doc.tests)) {
    for (const s of doc.tests) if (typeof s === 'string') tests.push({ raw: s, expect: {} });
  }
  return {
    name,
    script,
    // Both spellings are accepted (spec: `tagFields: [...]  # optional (also fieldsToTag)`), merged, first-seen order.
    tagFields: [...new Set([...strList(doc.fieldsToTag), ...strList(doc.tagFields)])],
    removeBefore: strList(doc.fieldsToBeRemovedBeforeParsing),
    tests,
  };
}

/** Split on top-level `sep` (default `|`), dropping comments. */
function splitStages(script: string, sep = '|'): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  let i = 0;
  const n = script.length;
  const lastSig = () => {
    const m = cur.trimEnd();
    return m ? m[m.length - 1] : '';
  };
  while (i < n) {
    const c = script[i];
    const d = script[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && script[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && d === '*') {
      const e = script.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      cur += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && script[j] !== c) j += script[j] === '\\' ? 2 : 1;
      cur += script.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '/' && (lastSig() === '' || '=(,|{;~!['.includes(lastSig()))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && (script[j] !== '/' || inClass)) {
        if (script[j] === '\\') j++;
        else if (script[j] === '[') inClass = true;
        else if (script[j] === ']') inClass = false;
        j++;
      }
      j++;
      while (j < n && /[a-z]/i.test(script[j])) j++;
      cur += script.slice(i, j);
      i = j;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    if (c === sep && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
    i++;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function classify(raw: string): CqlStage {
  let m = /^case\s*\{([\s\S]*)\}$/.exec(raw);
  if (m) return { fn: 'case', args: m[1].trim(), raw };
  m = /^([#@]?[\w.[\]:-]+)\s*:=\s*([\s\S]*)$/.exec(raw);
  if (m) return { fn: 'assign', args: m[2].trim(), raw };
  m = /^([A-Za-z_][\w:.]*)\s*\(([\s\S]*)\)$/.exec(raw);
  if (m) return { fn: m[1], args: m[2].trim(), raw };
  m = /^([#@]?[\w.[\]:-]+)\s*=\s*(\/[\s\S]*\/[a-z]*)$/.exec(raw);
  if (m) return { fn: /\(\?<[A-Za-z]/.test(m[2]) ? 'regexAssign' : 'filter', args: m[2], raw };
  if (/^\/[\s\S]*\/[a-z]*$/.test(raw) && /\(\?<[A-Za-z]/.test(raw)) return { fn: 'regexAssign', args: raw, raw };
  return { fn: 'filter', args: raw, raw };
}

export function tokenizeCql(script: string): CqlStage[] {
  return splitStages(String(script ?? '')).map(classify);
}

/* ── Static analysis ── */

export type NgsiemInputShape = 'json' | 'csv' | 'kvp' | 'raw_line';
export type NgsiemTimestamp = { field: string | null; format: string | null; timezone: string | null };
export type NgsiemAnalysis = {
  inputShape: NgsiemInputShape;
  csvColumns: string[];
  fieldsRead: string[];
  fieldsWritten: string[];
  timestamp: NgsiemTimestamp | null;
  unknownFunctions: { name: string; stage: number }[];
};

/** Functions (and stage kinds) the CQL subset emulator implements. */
export const NGSIEM_KNOWN_FUNCTIONS: readonly string[] = [
  'assign', 'filter', 'regexAssign', 'case',
  'parseJson', 'parseCsv', 'kvParse', 'regex', 'parseTimestamp', 'findTimestamp',
  'rename', 'drop', 'default', 'in', 'lower', 'upper', 'concat', 'replace',
];
const KNOWN = new Set(NGSIEM_KNOWN_FUNCTIONS);
const NEVER_LISTED = new Set(['@rawstring', '@timestamp']);
const FIELD_REF = /^[#@]?[A-Za-z_][\w.[\]:-]*$/;
const isFieldRef = (v: string): boolean => FIELD_REF.test(v) && v !== 'true' && v !== 'false' && v !== 'null';

/** A CQL string literal → its value (`\\` → `\`, `\"` → `"`); anything else is trimmed as written. */
export function cqlUnquote(v: string): string {
  const s = String(v ?? '').trim();
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) {
    return s.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return s;
}
const isQuoted = (v: string): boolean => /^(["']).*\1$/s.test(v.trim());

type CqlArg = { key: string | null; value: string };
/** Split a function's argument text on top-level commas into `key=value` / positional args. */
export function parseCqlArgs(args: string): CqlArg[] {
  return splitStages(args, ',').map((part) => {
    const m = /^([A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]*)$/.exec(part);
    return m ? { key: m[1], value: m[2].trim() } : { key: null, value: part.trim() };
  });
}
const argOf = (args: CqlArg[], key: string): string | undefined => args.find((a) => a.key === key)?.value;
const positional = (args: CqlArg[]): string[] => args.filter((a) => a.key === null).map((a) => a.value);
/** `[a, "b"]` → ['a','b']; a bare value → [value]. Nested lists are returned as their raw text. */
export function parseCqlList(v: string): string[] {
  const s = String(v ?? '').trim();
  if (s.startsWith('[') && s.endsWith(']')) return splitStages(s.slice(1, -1), ',').map(cqlUnquote);
  return s ? [cqlUnquote(s)] : [];
}
/** Named groups of a regex source. */
export function regexGroupNames(re: string): string[] {
  const out: string[] = [];
  for (const m of re.matchAll(/\(\?<([A-Za-z_][\w.]*)>/g)) out.push(m[1]);
  return out;
}
/** `/body/flags` → body (taken as written). */
const regexLiteralBody = (lit: string): string => {
  const s = lit.trim();
  const end = s.lastIndexOf('/');
  return end > 0 ? s.slice(1, end) : s;
};

export function analyseNgsiemParser(p: NgsiemParser): NgsiemAnalysis {
  const read = new Set<string>();
  const written = new Set<string>();
  const unknownFunctions: { name: string; stage: number }[] = [];
  let inputShape: NgsiemInputShape | null = null;
  let csvColumns: string[] = [];
  let timestamp: NgsiemTimestamp | null = null;

  const readField = (name: string | undefined) => {
    if (!name) return;
    const f = cqlUnquote(name);
    if (!f || isQuoted(name) || !isFieldRef(f) || NEVER_LISTED.has(f) || written.has(f)) return;
    read.add(f);
  };
  const writeField = (name: string | undefined) => {
    if (!name) return;
    const f = cqlUnquote(name);
    if (!f || NEVER_LISTED.has(f)) return;
    written.add(f);
  };
  const setShape = (s: NgsiemInputShape) => { if (inputShape === null) inputShape = s; };
  const fieldArgRead = (args: CqlArg[]) => {
    const f = argOf(args, 'field');
    if (f !== undefined && !f.startsWith('[')) readField(f);
  };

  /** Reads inside an expression (the right side of `:=`). */
  const expr = (rhs: string, stage: number) => {
    const s = rhs.trim();
    if (!s || isQuoted(s) || /^-?\d+(\.\d+)?$/.test(s)) return;
    const call = /^([A-Za-z_][\w:.]*)\s*\(([\s\S]*)\)$/.exec(s);
    if (call) {
      const name = call[1];
      const args = parseCqlArgs(call[2]);
      if (!KNOWN.has(name)) unknownFunctions.push({ name, stage });
      fieldArgRead(args);
      if (name === 'concat') {
        for (const v of positional(args)) {
          if (v.startsWith('[')) for (const m of splitStages(v.slice(1, -1), ',')) { if (!isQuoted(m)) readField(m); }
          else expr(v, stage);
        }
      } else if (KNOWN.has(name)) {
        const first = positional(args)[0];
        if (first !== undefined) expr(first, stage);
      }
      return;
    }
    if (isFieldRef(s)) readField(s);
  };

  const stageOf = (st: CqlStage, idx: number) => {
    const args = st.fn === 'assign' || st.fn === 'filter' || st.fn === 'regexAssign' || st.fn === 'case' ? [] : parseCqlArgs(st.args);
    switch (st.fn) {
      case 'assign': {
        const m = /^([#@]?[\w.[\]:-]+)\s*:=\s*([\s\S]*)$/.exec(st.raw);
        if (!m) return;
        expr(m[2], idx);
        writeField(m[1]);
        return;
      }
      case 'filter': {
        const m = /^([#@]?[A-Za-z_][\w.[\]:-]*)\s*(?:!=|=|<=|>=|<|>)/.exec(st.raw);
        if (m) readField(m[1]);
        return;
      }
      case 'regexAssign': {
        const m = /^([#@]?[A-Za-z_][\w.[\]:-]*)\s*=/.exec(st.raw);
        if (m) readField(m[1]);
        setShape('raw_line');
        for (const g of regexGroupNames(regexLiteralBody(st.args))) writeField(g);
        return;
      }
      case 'case': {
        for (const branch of splitStages(st.args, ';')) {
          const parts = splitStages(branch, '|');
          for (const part of parts) {
            if (part === '*') continue;
            stageOf(classify(part), idx);
          }
        }
        return;
      }
      case 'parseJson': {
        const f = argOf(args, 'field');
        if (f === undefined || cqlUnquote(f) === '@rawstring') setShape('json');
        else { setShape('raw_line'); readField(f); }
        return;
      }
      case 'parseCsv': {
        setShape('csv');
        if (inputShape === 'csv' && !csvColumns.length) csvColumns = parseCqlList(argOf(args, 'columns') ?? '');
        fieldArgRead(args);
        return;
      }
      case 'kvParse': {
        setShape('kvp');
        fieldArgRead(args);
        return;
      }
      case 'regex': {
        setShape('raw_line');
        const re = argOf(args, 'regex') ?? positional(args)[0] ?? '';
        const src = re.startsWith('/') ? regexLiteralBody(re) : cqlUnquote(re);
        fieldArgRead(args);
        for (const g of regexGroupNames(src)) writeField(g);
        return;
      }
      case 'parseTimestamp': {
        fieldArgRead(args);
        if (!timestamp) {
          const f = argOf(args, 'field');
          const fmt = argOf(args, 'format') ?? positional(args)[0];
          const tz = argOf(args, 'timezone');
          timestamp = {
            field: f !== undefined ? cqlUnquote(f) : null,
            format: fmt !== undefined ? cqlUnquote(fmt) : null,
            timezone: tz !== undefined ? cqlUnquote(tz) : null,
          };
        }
        return;
      }
      case 'findTimestamp': {
        fieldArgRead(args);
        if (!timestamp) {
          const f = argOf(args, 'field');
          const tz = argOf(args, 'timezone');
          timestamp = { field: f !== undefined ? cqlUnquote(f) : null, format: 'findTimestamp', timezone: tz !== undefined ? cqlUnquote(tz) : null };
        }
        return;
      }
      case 'rename': {
        const f = argOf(args, 'field') ?? positional(args)[0];
        if (f === undefined) return;
        if (f.startsWith('[')) {
          for (const pair of splitStages(f.slice(1, -1), ',')) {
            const [from, to] = parseCqlList(pair);
            readField(from);
            writeField(to);
          }
        } else {
          readField(f);
          writeField(argOf(args, 'as'));
        }
        return;
      }
      case 'drop':
        return;
      default: {
        if (!KNOWN.has(st.fn)) {
          unknownFunctions.push({ name: st.fn, stage: idx });
          if (/^parse/.test(st.fn)) setShape('raw_line');
        }
        fieldArgRead(args);
        if (st.fn === 'lower' || st.fn === 'upper' || st.fn === 'replace') {
          const first = positional(args)[0];
          if (first !== undefined) expr(first, idx);
        }
      }
    }
  };

  tokenizeCql(p?.script ?? '').forEach((st, idx) => stageOf(st, idx));
  for (const t of p?.tagFields ?? []) writeField(t);

  const sorted = (s: Set<string>) => [...s].sort();
  return {
    inputShape: inputShape ?? 'raw_line',
    csvColumns,
    fieldsRead: sorted(read),
    fieldsWritten: sorted(written),
    timestamp,
    unknownFunctions,
  };
}

/* ── Emulator ── */

export type NgsiemEmulation = { fields: Record<string, string>; error: string | null; unsupported: string[] };
type EmuCtx = { ev: Record<string, string>; error: string | null };

const RAW = '@rawstring';
const fieldOrRaw = (args: CqlArg[]): string => {
  const f = argOf(args, 'field');
  return f === undefined ? RAW : cqlUnquote(f);
};
const boolArg = (args: CqlArg[], key: string, dflt: boolean): boolean => {
  const v = argOf(args, key);
  return v === undefined ? dflt : cqlUnquote(v).toLowerCase() === 'true';
};

function flattenJson(v: unknown, path: string, out: Record<string, string>): void {
  if (Array.isArray(v)) {
    v.forEach((x, i) => flattenJson(x, `${path}[${i}]`, out));
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) flattenJson(x, path ? `${path}.${k}` : k, out);
  } else if (path) {
    out[path] = v === null || v === undefined ? '' : String(v);
  }
}

function emuParseJson(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const src = ctx.ev[fieldOrRaw(args)];
  const prefix = cqlUnquote(argOf(args, 'prefix') ?? '');
  let doc: unknown;
  try {
    if (src === undefined) throw new Error('input field is missing');
    doc = JSON.parse(src);
  } catch (e) {
    ctx.error = `parseJson: cannot read the input as JSON (${e instanceof Error ? e.message : String(e)})`;
    return;
  }
  if (!doc || typeof doc !== 'object') {
    ctx.error = 'parseJson: the input is not a JSON object or array';
    return;
  }
  const out: Record<string, string> = {};
  flattenJson(doc, '', out);
  for (const [k, v] of Object.entries(out)) ctx.ev[prefix + k] = v;
}

function splitCsvLine(line: string, delim: string, quote: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === quote) {
        if (line[i + 1] === quote) { cur += quote; i++; } else inQ = false;
      } else cur += c;
    } else if (quote && c === quote) inQ = true;
    else if (line.startsWith(delim, i)) { out.push(cur); cur = ''; i += delim.length - 1; }
    else cur += c;
  }
  if (inQ) throw new Error('unterminated quote');
  out.push(cur);
  return out;
}

function emuParseCsv(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const colsArg = argOf(args, 'columns');
  const cols = colsArg ? parseCqlList(colsArg) : [];
  const delim = cqlUnquote(argOf(args, 'delimiter') ?? ',') || ',';
  const quote = cqlUnquote(argOf(args, 'quoteChar') ?? '"');
  const trim = boolArg(args, 'trim', false);
  const src = ctx.ev[fieldOrRaw(args)];
  if (src === undefined) { ctx.error = 'parseCsv: the input field is missing'; return; }
  let vals: string[];
  try {
    vals = splitCsvLine(src, delim, quote);
  } catch (e) {
    ctx.error = `parseCsv: ${e instanceof Error ? e.message : String(e)}`;
    return;
  }
  cols.forEach((c, i) => {
    if (i < vals.length && c) ctx.ev[c] = trim ? vals[i].trim() : vals[i];
  });
}

function emuKvParse(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const sep = cqlUnquote(argOf(args, 'separator') ?? '=') || '=';
  const pairSepArg = argOf(args, 'pairSeparator');
  const pairSep = pairSepArg === undefined ? null : cqlUnquote(pairSepArg);
  const src = ctx.ev[fieldOrRaw(args)];
  if (src === undefined) { ctx.error = 'kvParse: the input field is missing'; return; }
  // split into pairs on pairSep (or whitespace), outside double quotes
  const pairs: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') { inQ = !inQ; cur += c; continue; }
    if (!inQ) {
      if (pairSep ? src.startsWith(pairSep, i) : /\s/.test(c)) {
        pairs.push(cur);
        cur = '';
        if (pairSep) i += pairSep.length - 1;
        continue;
      }
    }
    cur += c;
  }
  pairs.push(cur);
  for (const p of pairs) {
    const at = p.indexOf(sep);
    if (at <= 0) continue;
    const k = p.slice(0, at).trim();
    let v = p.slice(at + sep.length).trim();
    if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') v = v.slice(1, -1);
    if (k) ctx.ev[k] = v;
  }
}

function applyRegex(re: string, flags: string, strict: boolean, field: string, fn: string, ctx: EmuCtx): void {
  const src = ctx.ev[field];
  if (src === undefined) {
    if (strict) ctx.error = `${fn}: the input field ${field} is missing`;
    return;
  }
  let rx: RegExp;
  try {
    rx = new RegExp(re, flags.replace(/[^imsu]/g, ''));
  } catch (e) {
    ctx.error = `${fn}: invalid regular expression (${e instanceof Error ? e.message : String(e)})`;
    return;
  }
  const m = rx.exec(src);
  if (!m) {
    if (strict) ctx.error = `${fn}: the regular expression did not match`;
    return;
  }
  for (const [k, v] of Object.entries(m.groups ?? {})) if (v !== undefined) ctx.ev[k] = v;
}

function emuRegex(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const first = positional(args)[0] ?? argOf(args, 'regex') ?? '';
  const re = isQuoted(first) ? cqlUnquote(first) : regexLiteralBody(first);
  const flags = cqlUnquote(argOf(args, 'flags') ?? '') + (/\/[a-z]+$/.test(first) ? first.slice(first.lastIndexOf('/') + 1) : '');
  applyRegex(re, flags, boolArg(args, 'strict', true), fieldOrRaw(args), 'regex', ctx);
}

function emuRegexAssign(st: CqlStage, ctx: EmuCtx): void {
  const m = /^(?:([#@]?[A-Za-z_][\w.[\]:-]*)\s*=\s*)?(\/[\s\S]*\/[a-z]*)$/.exec(st.raw);
  if (!m) return;
  const lit = m[2];
  const flags = lit.slice(lit.lastIndexOf('/') + 1);
  applyRegex(regexLiteralBody(lit), flags, false, m[1] ?? RAW, 'regex', ctx);
}

/* timestamps */
const TS_TOKEN = /yyyy|MM|dd|HH|mm|ss|SSS|XXX|Z/g;
function tzOffsetMin(tz: string, utcMs: number): number | null {
  if (!tz || /^(utc|gmt|z)$/i.test(tz)) return 0;
  const o = /^(?:utc|gmt)?([+-])(\d{1,2}):?(\d{2})?$/i.exec(tz);
  if (o) return (o[1] === '-' ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3] ?? 0));
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(new Date(utcMs));
    const g = (t: string) => Number(parts.find((x) => x.type === t)?.value);
    return Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(utcMs / 1000) * 1000) / 60000);
  } catch {
    return null;
  }
}

/** Parse `value` with a Java pattern. Returns epoch ms, or a string reason. */
function parseWithPattern(value: string, pattern: string, tz: string): number | { unsupported: true } | { fail: string } {
  const letters = pattern.replace(/'[^']*'/g, '').replace(TS_TOKEN, '');
  if (/[A-Za-z]/.test(letters)) return { unsupported: true };
  const order: string[] = [];
  let rx = '';
  let last = 0;
  const lit = (s: string) => s.replace(/'([^']*)'/g, '$1').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  for (const m of pattern.matchAll(TS_TOKEN)) {
    rx += lit(pattern.slice(last, m.index));
    last = (m.index ?? 0) + m[0].length;
    order.push(m[0]);
    rx += m[0] === 'yyyy' ? '(\\d{4})' : m[0] === 'SSS' ? '(\\d{1,9})' : m[0] === 'Z' ? '([+-]\\d{4}|Z)' : m[0] === 'XXX' ? '([+-]\\d{2}:\\d{2}|Z)' : '(\\d{2})';
  }
  rx += lit(pattern.slice(last));
  const mm = new RegExp(`^\\s*${rx}\\s*$`).exec(value);
  if (!mm) return { fail: `value "${value}" does not match ${pattern}` };
  const v: Record<string, string> = {};
  order.forEach((t, i) => { v[t] = mm[i + 1]; });
  const ms = v.SSS ? Number(`0.${v.SSS}`) * 1000 : 0;
  const utc = Date.UTC(Number(v.yyyy ?? 1970), Number(v.MM ?? 1) - 1, Number(v.dd ?? 1), Number(v.HH ?? 0), Number(v.mm ?? 0), Number(v.ss ?? 0)) + Math.round(ms);
  let off: number | null;
  const z = v.Z ?? v.XXX;
  if (z !== undefined) {
    const o = /^([+-])(\d{2}):?(\d{2})$/.exec(z);
    off = o ? (o[1] === '-' ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3])) : 0;
  } else {
    off = tzOffsetMin(tz, utc);
    if (off !== null) off = tzOffsetMin(tz, utc - off * 60000);
    if (off === null) return { fail: `unknown timezone ${tz}` };
  }
  return utc - off * 60000;
}

function emuParseTimestamp(st: CqlStage, ctx: EmuCtx, unsupported: string[]): void {
  const args = parseCqlArgs(st.args);
  const fmtRaw = argOf(args, 'format') ?? positional(args)[0];
  const fmt = cqlUnquote(fmtRaw ?? '');
  const tz = cqlUnquote(argOf(args, 'timezone') ?? 'UTC');
  const src = ctx.ev[fieldOrRaw(args)];
  if (src === undefined) { ctx.error = 'parseTimestamp: the input field is missing'; return; }
  const value = src.trim();
  let ms: number | { unsupported: true } | { fail: string };
  if (fmt === 'unixtime' || fmt === 'unixtimeMillis') {
    ms = /^\d+(\.\d+)?$/.test(value) ? (fmt === 'unixtime' ? Math.round(Number(value) * 1000) : Math.round(Number(value))) : { fail: `value "${value}" is not a number` };
  } else if (!fmt) {
    ms = { unsupported: true };
  } else ms = parseWithPattern(value, fmt, tz);
  if (typeof ms === 'number') ctx.ev['@timestamp'] = String(ms);
  else if ('unsupported' in ms) unsupported.push(`parseTimestamp(${fmt})`);
  else ctx.error = `parseTimestamp: ${ms.fail}`;
}

function emuFindTimestamp(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const tz = cqlUnquote(argOf(args, 'timezone') ?? 'UTC');
  const src = ctx.ev[fieldOrRaw(args)];
  if (src === undefined) { ctx.error = 'findTimestamp: the input field is missing'; return; }
  const iso = /(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?\s*(Z|[+-]\d{2}:?\d{2})?/.exec(src);
  if (iso) {
    const [, y, mo, d, h, mi, s, f, z] = iso;
    const pat = `yyyy-MM-dd${src[iso.index + 10] === 'T' ? "'T'" : ' '}HH:mm:ss${f ? '.SSS' : ''}${z ? (z.includes(':') || z === 'Z' ? 'XXX' : 'Z') : ''}`;
    const r = parseWithPattern(`${y}-${mo}-${d}${src[iso.index + 10] === 'T' ? 'T' : ' '}${h}:${mi}:${s}${f ? `.${f}` : ''}${z ?? ''}`, pat, tz);
    if (typeof r === 'number') { ctx.ev['@timestamp'] = String(r); return; }
  }
  const ep = /\b(\d{13}|\d{10})(?:\.\d+)?\b/.exec(src);
  if (ep) { ctx.ev['@timestamp'] = ep[1].length === 13 ? ep[1] : String(Number(ep[0]) * 1000); return; }
  ctx.error = 'findTimestamp: no timestamp found in the input';
}

/* field ops, filters, case */
const FILTERED = 'filtered';

function emuRename(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const f = argOf(args, 'field') ?? positional(args)[0];
  if (f === undefined) return;
  const mv = (from: string, to: string | undefined) => {
    if (!to || from === to || ctx.ev[from] === undefined) return;
    ctx.ev[to] = ctx.ev[from];
    delete ctx.ev[from];
  };
  if (f.startsWith('[')) {
    for (const pair of splitStages(f.slice(1, -1), ',')) {
      const [from, to] = parseCqlList(pair);
      mv(from, to);
    }
  } else mv(cqlUnquote(f), argOf(args, 'as') === undefined ? undefined : cqlUnquote(argOf(args, 'as') as string));
}

function emuDrop(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const v = positional(args)[0] ?? argOf(args, 'fields') ?? argOf(args, 'field') ?? '';
  for (const f of parseCqlList(v)) delete ctx.ev[f];
}

function emuDefault(st: CqlStage, ctx: EmuCtx): void {
  const args = parseCqlArgs(st.args);
  const f = argOf(args, 'field');
  if (f === undefined) return;
  const name = cqlUnquote(f);
  if (ctx.ev[name] === undefined) ctx.ev[name] = cqlUnquote(argOf(args, 'value') ?? '');
}

/** A value operand: quoted literal, number, or a field reference (missing → undefined). */
function operand(v: string, ctx: EmuCtx): string | undefined {
  const t = v.trim();
  if (isQuoted(t)) return cqlUnquote(t);
  if (/^-?\d+(\.\d+)?$/.test(t)) return t;
  return ctx.ev[t];
}

function cqlRegex(v: string): RegExp | null {
  const t = v.trim();
  try {
    if (isQuoted(t)) return new RegExp(cqlUnquote(t));
    return new RegExp(regexLiteralBody(t), t.slice(t.lastIndexOf('/') + 1).replace(/[^imsu]/g, ''));
  } catch {
    return null;
  }
}

function emuAssign(st: CqlStage, ctx: EmuCtx): void {
  const m = /^([#@]?[\w.[\]:-]+)\s*:=/.exec(st.raw);
  if (!m) return;
  const dest = m[1];
  const rhs = st.args.trim();
  const call = /^(lower|upper|concat|replace)\s*\(([\s\S]*)\)$/.exec(rhs);
  let out: string | undefined;
  if (!call) out = operand(rhs, ctx);
  else {
    const args = parseCqlArgs(call[2]);
    if (call[1] === 'concat') {
      const items = splitStages((positional(args)[0] ?? '').replace(/^\[|\]$/g, ''), ',');
      const vals = items.map((i) => operand(i, ctx));
      out = vals.some((x) => x === undefined) ? undefined : vals.join('');
    } else if (call[1] === 'replace') {
      const src = operand(argOf(args, 'field') ?? positional(args)[0] ?? '', ctx);
      const rx = cqlRegex(argOf(args, 'regex') ?? '');
      if (src !== undefined && rx) {
        const g = new RegExp(rx.source, rx.flags.includes('g') ? rx.flags : `${rx.flags}g`);
        const w = cqlUnquote(argOf(args, 'with') ?? '').replace(/\\(\d)/g, '$$$1');
        out = src.replace(g, w);
      }
    } else {
      const src = operand(positional(args)[0] ?? argOf(args, 'field') ?? '', ctx);
      if (src !== undefined) out = call[1] === 'lower' ? src.toLowerCase() : src.toUpperCase();
    }
  }
  if (out !== undefined) ctx.ev[dest] = out;
}

/** Evaluate a filter expression against the event; null = not a filter we can read. */
function evalFilter(text: string, ctx: EmuCtx): boolean {
  const t = text.trim();
  if (t === '*') return true;
  const inm = /^in\s*\(([\s\S]*)\)$/.exec(t);
  if (inm) {
    const args = parseCqlArgs(inm[1]);
    const v = ctx.ev[cqlUnquote(argOf(args, 'field') ?? '')];
    return v !== undefined && parseCqlList(argOf(args, 'values') ?? '').includes(v);
  }
  const m = /^([#@]?[A-Za-z_][\w.[\]:-]*)\s*(!=|=)\s*([\s\S]*)$/.exec(t);
  if (!m) {
    const needle = cqlUnquote(t);
    return (ctx.ev[RAW] ?? '').toLowerCase().includes(needle.toLowerCase());
  }
  const [, field, op, rhs] = m;
  const v = ctx.ev[field];
  let hit: boolean;
  if (rhs.trim() === '*') hit = v !== undefined;
  else if (rhs.trim().startsWith('/')) hit = v !== undefined && !!cqlRegex(rhs)?.test(v);
  else {
    const want = cqlUnquote(rhs);
    hit = v !== undefined && (want.includes('*') && !isQuoted(rhs.trim()) ? new RegExp(`^${want.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(v) : v === want);
  }
  return op === '!=' ? !hit : hit;
}

function emuFilter(st: CqlStage, ctx: EmuCtx): void {
  if (!evalFilter(st.raw, ctx)) ctx.error = FILTERED;
}

function emuCase(st: CqlStage, ctx: EmuCtx, unsupported: string[]): void {
  for (const branch of splitStages(st.args, ';')) {
    const [cond, ...rest] = splitStages(branch);
    if (cond === undefined || !evalFilter(cond, ctx)) continue;
    runStages(rest.map(classify), ctx, unsupported);
    return;
  }
}

/** Stage dispatch: add a stage kind here. Anything absent is skipped and reported. */
const STAGE_HANDLERS: Record<string, (st: CqlStage, ctx: EmuCtx, unsupported: string[]) => void> = {
  rename: emuRename,
  drop: emuDrop,
  default: emuDefault,
  assign: emuAssign,
  filter: emuFilter,
  in: emuFilter,
  case: emuCase,
  parseJson: emuParseJson,
  parseCsv: emuParseCsv,
  kvParse: emuKvParse,
  regex: emuRegex,
  regexAssign: emuRegexAssign,
  parseTimestamp: emuParseTimestamp,
  findTimestamp: emuFindTimestamp,
};

function runStages(stages: CqlStage[], ctx: EmuCtx, unsupported: string[]): void {
  for (const st of stages) {
    const h = STAGE_HANDLERS[st.fn];
    if (!h) {
      if (!unsupported.includes(st.fn)) unsupported.push(st.fn);
      continue;
    }
    h(st, ctx, unsupported);
    if (ctx.error) break;
  }
}

export type NgsiemTestResult = { status: 'pass' | 'fail' | 'unverified'; field?: string };
export type NgsiemTestRun = { results: NgsiemTestResult[]; pass: number; fail: number; unverified: number };

export function runParserTests(p: NgsiemParser): NgsiemTestRun {
  const hasUnknown = analyseNgsiemParser(p).unknownFunctions.length > 0;
  const out: NgsiemTestRun = { results: [], pass: 0, fail: 0, unverified: 0 };
  for (const t of p.tests) {
    const em = emulateNgsiem(p, t.raw);
    let result: NgsiemTestResult;
    if (em.error) {
      result = { status: hasUnknown ? 'unverified' : 'fail' };
    } else {
      const bad = Object.keys(t.expect).find((k) => em.fields[k] === undefined || String(em.fields[k]) !== String(t.expect[k]));
      result = bad === undefined ? { status: 'pass' } : hasUnknown ? { status: 'unverified', field: bad } : { status: 'fail', field: bad };
    }
    out.results.push(result);
    out[result.status]++;
  }
  return out;
}

export function formatParserTestSummary(p: NgsiemParser, run: NgsiemTestRun = runParserTests(p)): string {
  const names = [...new Set(analyseNgsiemParser(p).unknownFunctions.map((u) => u.name))];
  const base = `${run.pass} / ${run.results.length} pass in the emulator`;
  return names.length ? `${base} · ${names.length} not emulated: ${names.map((n) => `${n}()`).join(', ')}` : base;
}

export function ngsiemContract(p: NgsiemParser): DestinationContract {
  const a = analyseNgsiemParser(p);
  return {
    kind: 'ngsiem_parser',
    label: `NG-SIEM parser ${p.name}`,
    inputShape: a.inputShape,
    extract(raw: string) {
      const em = emulateNgsiem(p, raw);
      const unsupported = [...new Set([...em.unsupported, ...a.unknownFunctions.map((u) => u.name)])];
      // Spec: @rawstring and @timestamp are never listed as fields. Counting @rawstring made `compared`
      // non-zero for a parser that extracts nothing, so such a sample got cap 0 instead of the
      // "compared nothing" note.
      const fields: Record<string, unknown> = em.error ? {} : { ...em.fields };
      delete fields['@rawstring'];
      delete fields['@timestamp'];
      return { fields: fields as typeof em.fields, unsupported };
    },
  };
}

/* ── Scoring: how much of what the parser extracts survives in our output ── */

export type NgsiemParserAudit = {
  /** Field agreement was measurable (output lines up with the sample). */
  applicable: boolean;
  compared: number;
  agreeing: number;
  /** Output lines whose emulated parse ends in an error ('filtered' included). */
  errored: number;
  events: number;
  /** contractAgreement cap (agreeing/compared), null when nothing was lost or nothing compared. */
  cap: number | null;
  note?: string;
};

/**
 * Counts only: no field names, script text or test strings ever leave this function,
 * so its result may be logged and shown. The error-share cap (XSIAM_PARSE_KEEP_CAP) is
 * applied by capNgsiemParser in scoreAuthoritative, which owns that constant's import.
 */
export function auditNgsiemParser(input: {
  parser: NgsiemParser;
  rawEvents: string[];
  outputEvents: unknown[];
}): NgsiemParserAudit {
  const { parser, rawEvents, outputEvents } = input;
  const outputRaws = outputEvents.map(e => String((e as { _raw?: unknown } | null)?._raw ?? ''));
  const errored = outputRaws.filter(r => emulateNgsiem(parser, r).error != null).length;
  const events = outputRaws.length;
  if (rawEvents.length !== outputEvents.length) {
    return { applicable: false, compared: 0, agreeing: 0, errored, events, cap: null, note: 'Parser field agreement not measured: output events do not line up with the sample' };
  }
  const { compared, agreeing } = contractAgreement(ngsiemContract(parser), rawEvents, outputRaws);
  if (compared === 0) {
    return { applicable: true, compared, agreeing, errored, events, cap: null, note: 'Parser compared nothing: it extracts no fields from this sample' };
  }
  return { applicable: true, compared, agreeing, errored, events, cap: agreeing < compared ? Math.round((100 * agreeing) / compared) : null };
}

/**
 * The score-event fields for an NG-SIEM custom parser. Counts only — a parser is
 * customer content, so its script, test strings and field names never enter the event.
 */
export function ngsiemScoreFields(p: NgsiemParser): Record<string, string | number> {
  const a = analyseNgsiemParser(p);
  const run = runParserTests(p);
  return {
    dest_contract: 'ngsiem_parser',
    ngsiem_tests_pass: run.pass,
    ngsiem_tests_fail: run.fail,
    ngsiem_tests_unverified: run.unverified,
    ngsiem_stages: tokenizeCql(p.script).length,
    ngsiem_fields_read: a.fieldsRead.length,
    ngsiem_fields_written: a.fieldsWritten.length,
    ngsiem_csv_columns: a.csvColumns.length,
    ngsiem_unknown_functions: a.unknownFunctions.length,
    ngsiem_tag_fields: p.tagFields.length,
    ngsiem_input_shape: a.inputShape,
  };
}

/* ── Step 2 data: how the uploaded sample fits the parser ── */

export type NgsiemSampleCheck = {
  events: number;
  testCases: { pass: number; total: number; summary: string };
  /** csv parsers only: majority column count in the sample vs the parser's columns. */
  columns: { sample: number; parser: number; match: boolean } | null;
  timestamps: { parsed: number; total: number; label: string };
  required: { field: string; present: boolean }[];
  functions: { understood: string[]; notEmulated: string[] };
  failed: { count: number; groups: { error: string; count: number }[]; message: string | null };
};

const csvCount = (line: string): number => {
  let n = 1;
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) n++;
  }
  return n;
};

export function checkSampleAgainstParser(p: NgsiemParser, events: string[]): NgsiemSampleCheck {
  const a = analyseNgsiemParser(p);
  const run = runParserTests(p);
  const total = events.length;

  let columns: NgsiemSampleCheck['columns'] = null;
  if (a.inputShape === 'csv') {
    const counts = new Map<number, number>();
    for (const e of events) { const c = csvCount(e); counts.set(c, (counts.get(c) ?? 0) + 1); }
    let best = 0;
    let bestN = -1;
    for (const [c, n] of counts) if (n > bestN || (n === bestN && c > best)) { best = c; bestN = n; }
    columns = { sample: best, parser: a.csvColumns.length, match: best === a.csvColumns.length };
  }

  const ems = events.map((e) => emulateNgsiem(p, e));
  const parsed = ems.filter((em) => !em.error && em.fields['@timestamp'] !== undefined).length;

  const expectKeys = [...new Set(p.tests.flatMap((t) => Object.keys(t.expect)))];
  const names = expectKeys.length ? expectKeys : a.fieldsWritten.slice(0, 5);
  const required = names.map((field) => ({
    field,
    present: ems.some((em) => !em.error && em.fields[field] !== undefined && em.fields[field] !== ''),
  }));

  const groupMap = new Map<string, number>();
  for (const em of ems) if (em.error) groupMap.set(em.error, (groupMap.get(em.error) ?? 0) + 1);
  const groups = [...groupMap].map(([error, count]) => ({ error, count })).sort((x, y) => y.count - x.count);
  const failedCount = groups.reduce((s, g) => s + g.count, 0);
  const humanErr = (e: string) => (e === 'filtered' ? 'dropped by a filter in the parser' : e);
  const message = failedCount
    ? `${failedCount} of ${total} events are filtered or fail in this parser (${groups.map((g) => `${g.count} × ${humanErr(g.error)}`).join('; ')}). They are not hidden: route them to a separate destination, or add a second parser.`
    : null;

  const notEmulated = [...new Set([...a.unknownFunctions.map((u) => u.name), ...ems.flatMap((em) => em.unsupported)])];
  const used = [...new Set(tokenizeCql(p.script).map((s) => s.fn))].filter((f) => NGSIEM_KNOWN_FUNCTIONS.includes(f) && !notEmulated.includes(f));

  return {
    events: total,
    testCases: { pass: run.pass, total: run.results.length, summary: formatParserTestSummary(p, run) },
    columns,
    timestamps: { parsed, total, label: `${parsed} / ${total}` },
    required,
    functions: { understood: used, notEmulated },
    failed: { count: failedCount, groups, message },
  };
}

export function emulateNgsiem(p: NgsiemParser, raw: string): NgsiemEmulation {
  const ctx: EmuCtx = { ev: { [RAW]: String(raw ?? '') }, error: null };
  for (const f of p.removeBefore) delete ctx.ev[f];
  const unsupported: string[] = [];
  runStages(tokenizeCql(p.script), ctx, unsupported);
  return { fields: ctx.ev, error: ctx.error, unsupported };
}

/* ── Routing hints (nextgen_parser pipeline) ── */

export type NgsiemRoutingHints = { vendor?: string; product?: string };

const HINT_VENDOR = new Set(['vendor', 'event.vendor', 'observer.vendor']);
const HINT_PRODUCT = new Set(['product', 'event.module', 'event.product', 'observer.product']);
// A hint lands in a Cribl eval as a string literal: keep it to plain tokens.
const SAFE_HINT = /^[\w .:/-]{1,64}$/;

/**
 * The parser's tag fields that the script assigns a LITERAL at its top level
 * (`#Vendor := "paloalto"`, `#event.module := "firewall"`), as the
 * `__vendor`/`__product` routing hints. An assignment inside a `case` branch is
 * conditional and a field-to-field copy is per-event, so neither is a hint. A
 * tag is a `#` field or one named in `fieldsToTag`. The last assignment wins.
 */
export function ngsiemRoutingHints(p: NgsiemParser): NgsiemRoutingHints {
  const out: NgsiemRoutingHints = {};
  const tags = new Set((p?.tagFields ?? []).map((t) => t.replace(/^#/, '').toLowerCase()));
  for (const st of tokenizeCql(p?.script ?? '')) {
    if (st.fn !== 'assign') continue;
    const target = /^([#@]?[\w.[\]:-]+)\s*:=/.exec(st.raw)?.[1];
    if (!target || !isQuoted(st.args)) continue;
    const bare = target.replace(/^#/, '').toLowerCase();
    if (!target.startsWith('#') && !tags.has(bare)) continue;
    const value = cqlUnquote(st.args).trim();
    if (!SAFE_HINT.test(value)) continue;
    if (HINT_VENDOR.has(bare)) out.vendor = value;
    else if (HINT_PRODUCT.has(bare)) out.product = value;
  }
  return out;
}
