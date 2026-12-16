// Spec 301: the TA's search-time knowledge in the pack ("Cribl pre-parses").
//   translateExtraction  EXTRACT-* / REPORT-* / KV_MODE        → regex_extract / serde
//   translateAliases     FIELDALIAS-* (AS copies, ASNEW fills)  → eval
//   translateEvals       EVAL-* (all see the pre-eval event)     → eval (spl-eval.ts)
//   translateLookups     LOOKUP-* over the TA's CSVs            → lookup (+ the CSVs for the pack)
//   translateEventtypes  eventtypes.conf + tags.conf            → eventtype / tag arrays
//   searchHeadOverrideProps  mode B: the search-head app that switches the TA's extractions off
//   taContractFull       the whole search-time layer as a contract (297 emulator + the rest)
// Every TA line yields one item: applied, manual (finish by hand), unsupported or missing.
import {
  emulateTaExtraction, pcreToJs, splitTransformList, taSourcetypeDefinition,
  type TaFile, type TaInventory, type TaKey, type TaSourcetypeDefinition,
} from './splunk-ta';
import { parseSplEval, translateSplEval, evaluateSplAst, splFieldRef, type SplAst } from './spl-eval';
import { replaceIdent } from './ocsf-finalize';
import type { PipelineFunction } from './source-recognition';
import type { DestinationContract } from './destination-contract';

export type SearchTimeState = 'applied' | 'manual' | 'unsupported' | 'missing';
export type SearchTimeItem = { key: string; state: SearchTimeState; note: string };
export type SearchTimeResult = { functions: PipelineFunction[]; items: SearchTimeItem[] };

/** Description prefix of every function this module emits. */
export const SEARCH_TIME_DESCRIPTION = 'TA search-time';

const byClass = (keys: TaKey[], ...prefixes: string[]) => keys
  .filter((k) => k.cls !== null && prefixes.includes(k.prefix.toUpperCase()))
  .map((k, i) => ({ k, i }))
  .sort((a, b) => (a.k.cls! < b.k.cls! ? -1 : a.k.cls! > b.k.cls! ? 1 : a.i - b.i))
  .map(({ k }) => k);
const reLit = (source: string, flags: string) => `/${source.replace(/(^|[^\\])\//g, '$1\\/')}/${flags}`;
const q = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const desc = (s: string) => `${SEARCH_TIME_DESCRIPTION}: ${s}`;
const ev = (description: string, add: { name: string; value: string }[], remove?: string[]): PipelineFunction =>
  ({ id: 'eval', filter: 'true', description: desc(description), conf: { add, ...(remove?.length ? { remove } : {}) } });

/* ── capturing groups ── */

type Group = { start: number; open: number; name: string | null };
/** Every capturing group in order: its index in `src`, the length of its opening token and its name. */
function capturingGroups(src: string): Group[] {
  const out: Group[] = [];
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c !== '(') continue;
    if (src[i + 1] !== '?') { out.push({ start: i, open: 1, name: null }); continue; }
    const named = /^\(\?<([A-Za-z_]\w*)>/.exec(src.slice(i));
    if (named) out.push({ start: i, open: named[0].length, name: named[1] });
  }
  return out;
}
/** Rewrite group openings: `names[n]` (1-based) → `(?<name>`, null → `(?:`, undefined → unchanged. */
function renameGroups(src: string, names: (string | null | undefined)[]): string {
  const gs = capturingGroups(src);
  let out = '';
  let last = 0;
  gs.forEach((g, i) => {
    const n = names[i + 1];
    if (n === undefined) return;
    out += src.slice(last, g.start) + (n === null ? '(?:' : `(?<${n}>`);
    last = g.start + g.open;
  });
  return out + src.slice(last);
}
/** The regex with every named group turned into a plain one (for a .test()). */
const nonNamed = (src: string) => src.replace(/\(\?<([A-Za-z_]\w*)>/g, '(');
const SPLUNK_KV_GROUP = /\(\?<_(KEY|VAL)_(\w+)>/g;
const HAS_SPLUNK_KV_GROUP = /\(\?<_(KEY|VAL)_\w+>/;

/* ── extraction layer ── */

/**
 * EXTRACT-*, REPORT-* and KV_MODE → Cribl parsers, in Splunk's class order. The functions go through
 * sanitizeCriblFunctions before they deploy: the build passes it here as `sanitize`, with the user's
 * options (src/staged-build.ts sanitizes every TA function once). It is a parameter, not an import,
 * because pack-builder imports this module for the TA score, and a cycle breaks bundled code.
 */
export function translateExtraction(def: TaSourcetypeDefinition, sanitize: (fns: PipelineFunction[]) => PipelineFunction[] = (f) => f): SearchTimeResult {
  const functions: PipelineFunction[] = [];
  const items: SearchTimeItem[] = [];
  const constFns: PipelineFunction[] = [];
  for (const k of byClass(def.searchTime, 'EXTRACT', 'REPORT')) {
    if (k.prefix.toUpperCase() === 'EXTRACT') {
      let re = String(k.value ?? '').trim();
      let from = '_raw';
      const m = /^([\s\S]*)\s+in\s+([A-Za-z_][\w.]*)$/.exec(re);
      if (m) { re = m[1]; from = m[2]; }
      const conv = pcreToJs(re);
      if ('unsupported' in conv) { items.push({ key: k.key, state: 'manual', note: `regex: ${conv.unsupported}` }); continue; }
      let src = conv.source;
      let flags = conv.flags;
      if (HAS_SPLUNK_KV_GROUP.test(src)) { src = src.replace(SPLUNK_KV_GROUP, (_x, t, n) => `(?<_${t === 'KEY' ? 'NAME' : 'VALUE'}_${n}>`); flags += 'g'; }
      functions.push({ id: 'regex_extract', filter: 'true', description: desc(k.key), conf: { source: from, regex: reLit(src, flags) } });
      items.push({ key: k.key, state: 'applied', note: from === '_raw' ? 'regex extraction' : `regex extraction from ${from}` });
      continue;
    }
    const notes: string[] = [];
    let bad = 0;
    for (const name of splitTransformList(k.value)) {
      const t = def.transforms.find((x) => x.name === name && x.usedBy === k.key);
      if (!t) { notes.push(`${name}: not in transforms.conf`); bad++; continue; }
      if (t.role !== 'extract') { notes.push(`${name}: a ${t.role} transform`); bad++; continue; }
      const tk = t.keys;
      const from = String(tk.SOURCE_KEY ?? '').trim() || '_raw';
      if (tk.DELIMS !== undefined && String(tk.DELIMS).trim() !== '') {
        const delims = [...String(tk.DELIMS).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((d) => d[1].replace(/\\t/g, '\t').replace(/\\(.)/g, '$1'));
        const fields = String(tk.FIELDS ?? '').split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
        if (delims.length === 1 && fields.length) {
          const d = delims[0];
          functions.push(d === ','
            ? { id: 'serde', filter: 'true', description: desc(`${k.key} → ${name}`), conf: { mode: 'extract', type: 'csv', srcField: from, fields, cleanFields: true } }
            : { id: 'serde', filter: 'true', description: desc(`${k.key} → ${name}`), conf: { mode: 'extract', type: 'delim', srcField: from, fields, delimChar: d[0], cleanFields: true } });
          notes.push(`${name}: delimited fields`);
        } else if (delims.length === 2) {
          functions.push({ id: 'serde', filter: 'true', description: desc(`${k.key} → ${name}`), conf: { mode: 'extract', type: 'kvp', srcField: from, cleanFields: true, ...(delims[0] !== ' ' ? { delimChar: delims[0][0] } : {}) } });
          notes.push(delims[1].includes('=') ? `${name}: key=value pairs` : `${name}: key${delims[1]}value pairs read as key=value, check`);
        } else { notes.push(`${name}: DELIMS without FIELDS`); bad++; }
        continue;
      }
      const conv = pcreToJs(String(tk.REGEX ?? ''));
      if (!String(tk.REGEX ?? '').trim() || 'unsupported' in conv) { notes.push(`${name}: REGEX missing or not JavaScript-compatible`); bad++; continue; }
      const fmt = String(tk.FORMAT ?? '').trim();
      let src = conv.source;
      let flags = conv.flags;
      if (!fmt) {
        if (HAS_SPLUNK_KV_GROUP.test(src)) { src = src.replace(SPLUNK_KV_GROUP, (_x, tt, n) => `(?<_${tt === 'KEY' ? 'NAME' : 'VALUE'}_${n}>`); flags += 'g'; }
      } else if (/^\$1::\$2$/.test(fmt)) {
        src = renameGroups(src, [undefined, '_NAME_0', '_VALUE_0', ...capturingGroups(src).slice(2).map(() => null)]);
        flags += 'g';
      } else {
        // FORMAT name::$n pairs, and name::<literal> constants (set when the regex matches).
        const all = fmt.split(/\s+/).map((p) => /^([A-Za-z_]\w*)::(.*)$/.exec(p));
        if (all.some((p) => !p) || all.some((p) => /\$/.test(p![2]) && !/^\$\d$/.test(p![2]))) { notes.push(`${name}: FORMAT ${fmt} is not translated`); bad++; continue; }
        const pairs = all.filter((p) => /^\$\d$/.test(p![2]));
        const consts = all.filter((p) => !/^\$\d$/.test(p![2]));
        const names: (string | null | undefined)[] = [undefined, ...capturingGroups(src).map(() => null)];
        for (const p of pairs) names[Number(p![2].slice(1))] = p![1];
        if (new Set(all.map((p) => p![1])).size !== all.length) { notes.push(`${name}: FORMAT repeats a field name`); bad++; continue; }
        const plain = src;
        src = renameGroups(src, names);
        if (consts.length) {
          const test = `${reLit(nonNamed(plain), conv.flags)}.test(${splFieldRef(from)})`;
          constFns.push(ev(`${k.key} → ${name} (FORMAT constants)`, consts.map((p) => ({ name: p![1], value: `${test} ? ${q(p![2])} : ${splFieldRef(p![1])}` }))));
        }
      }
      if (/^(true|1)$/i.test(String(tk.MV_ADD ?? '').trim())) notes.push(`${name}: MV_ADD (only the first value is kept)`);
      functions.push({ id: 'regex_extract', filter: 'true', description: desc(`${k.key} → ${name}`), conf: { source: from, regex: reLit(src, flags) } }, ...constFns.splice(0));
      notes.push(`${name}: regex extraction`);
    }
    items.push({ key: k.key, state: bad ? (bad === splitTransformList(k.value).length ? 'unsupported' : 'manual') : 'applied', note: notes.join('; ') });
  }
  const kvKey = def.searchTime.find((x) => x.key === 'KV_MODE');
  const kv = (kvKey?.value ?? 'auto').trim().toLowerCase() || 'auto';
  if (kv === 'auto' || kv === 'auto_escaped') {
    functions.push({ id: 'serde', filter: 'true', description: desc('KV_MODE = auto'), conf: { mode: 'extract', type: 'kvp', srcField: '_raw', cleanFields: true } });
    if (kvKey) items.push({ key: 'KV_MODE', state: 'applied', note: 'automatic key=value' });
  } else if (kv === 'json') {
    functions.push({ id: 'serde', filter: 'true', description: desc('KV_MODE = json'), conf: { mode: 'extract', type: 'json', srcField: '_raw' } });
    items.push({ key: 'KV_MODE', state: 'applied', note: 'JSON' });
  } else if (kv !== 'none') items.push({ key: 'KV_MODE', state: 'manual', note: `KV_MODE = ${kv} is not translated` });
  else items.push({ key: 'KV_MODE', state: 'applied', note: 'none: no automatic extraction' });
  return { functions: sanitize(functions), items };
}

/* ── aliases ── */

type AliasPair = { src: string; dst: string; asnew: boolean };
/** `a AS b c ASNEW d` → pairs; quoted names keep spaces. Null when the line does not read as pairs. */
export function parseAliases(value: string): AliasPair[] | null {
  // Pairs may be separated by spaces or commas (`host AS dvc_nt_host,Computer AS dvc`).
  const toks = [...String(value ?? '').matchAll(/"([^"]*)"|'([^']*)'|([^\s,]+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  const out: AliasPair[] = [];
  for (let i = 0; i < toks.length; i += 3) {
    const op = (toks[i + 1] ?? '').toUpperCase();
    if (!toks[i + 2] || (op !== 'AS' && op !== 'ASNEW')) return null;
    out.push({ src: toks[i], dst: toks[i + 2], asnew: op === 'ASNEW' });
  }
  return out.length ? out : null;
}

/** FIELDALIAS-* → one eval: AS copies (overwrites), ASNEW fills an absent field only. */
export function translateAliases(def: TaSourcetypeDefinition): SearchTimeResult {
  const items: SearchTimeItem[] = [];
  const add: { name: string; value: string }[] = [];
  const written = new Set<string>();
  for (const k of byClass(def.searchTime, 'FIELDALIAS')) {
    const pairs = parseAliases(k.value);
    if (!pairs) { items.push({ key: k.key, state: 'manual', note: 'could not read the alias pairs' }); continue; }
    const chain = pairs.some((p) => written.has(p.src));
    for (const p of pairs) {
      const S = splFieldRef(p.src), D = splFieldRef(p.dst);
      add.push({ name: p.dst, value: p.asnew ? `${D} === undefined ? ${S} : ${D}` : `${S} !== undefined ? ${S} : ${D}` });
      written.add(p.dst);
    }
    items.push({ key: k.key, state: 'applied', note: `${pairs.map((p) => `${p.src} ${p.asnew ? 'ASNEW' : 'AS'} ${p.dst}`).join(', ')}${chain ? '; alias chain: check' : ''}` });
  }
  return { functions: add.length ? [ev('FIELDALIAS', add)] : [], items };
}

/* ── calculated fields ── */

const preName = (f: string) => `__pre_${f}`;
/** EVAL-* → one eval in class order; every EVAL sees the event as it was before any EVAL ran. */
export function translateEvals(def: TaSourcetypeDefinition): SearchTimeResult {
  const items: SearchTimeItem[] = [];
  const evals = byClass(def.searchTime, 'EVAL');
  const written = new Set(evals.map((k) => k.cls!));
  const done: { name: string; js: string }[] = [];
  const snap = new Set<string>();
  for (const k of evals) {
    const t = translateSplEval(k.value);
    if ('manual' in t) { items.push({ key: k.key, state: 'manual', note: `${t.manual}: ${k.value}` }); continue; }
    let js = t.js;
    for (const f of written) {
      const ref = splFieldRef(f);
      const pre = splFieldRef(preName(f));
      const next = ref === f ? replaceIdent(js, f, pre) : js.split(ref).join(pre);
      if (next !== js) { snap.add(f); js = next; }
    }
    done.push({ name: k.cls!, js });
    items.push({ key: k.key, state: 'applied', note: 'calculated field' });
  }
  if (!done.length) return { functions: [], items };
  const pre = [...snap].sort().map((f) => ({ name: preName(f), value: splFieldRef(f) }));
  return { functions: [ev('EVAL (calculated fields)', [...pre, ...done.map((d) => ({ name: d.name, value: d.js }))], pre.map((p) => p.name))], items };
}

/* ── lookups ── */

/** Minimal RFC 4180 CSV parser (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQ = false;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') inQ = false; else cur += c;
      continue;
    }
    if (c === '"') inQ = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}
const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const toCsv = (rows: string[][]) => `${rows.map((r) => r.map(csvCell).join(',')).join('\n')}\n`;
const wildcardRe = (v: string) => `^${v.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`;

type LookupSpec = { table: string; inputs: { lookupField: string; eventField: string }[]; outNew: boolean; outputs: { lookupField: string; eventField: string }[] | null };
/** `table in [AS ev][, …] [OUTPUT|OUTPUTNEW out [AS ev], …]` → its parts, or null. */
export function parseLookupSpec(value: string): LookupSpec | null {
  const toks = String(value ?? '').replace(/,/g, ' , ').split(/\s+/).filter(Boolean);
  if (!toks.length) return null;
  const table = toks[0];
  const i = toks.findIndex((x) => /^OUTPUT(NEW)?$/i.test(x));
  const pairs = (list: string[]) => {
    const out: { lookupField: string; eventField: string }[] = [];
    for (let j = 0; j < list.length;) {
      if (list[j] === ',') { j++; continue; }
      const lf = list[j];
      if (/^AS$/i.test(list[j + 1] ?? '') && list[j + 2]) { out.push({ lookupField: lf, eventField: list[j + 2] }); j += 3; } else { out.push({ lookupField: lf, eventField: lf }); j++; }
    }
    return out;
  };
  const inputs = pairs(i < 0 ? toks.slice(1) : toks.slice(1, i));
  if (!inputs.length) return null;
  return { table, inputs, outNew: i >= 0 && /NEW$/i.test(toks[i]), outputs: i < 0 ? null : pairs(toks.slice(i + 1)) };
}

/** The missing-lookup warning (the mockup's wording). */
const missingNote = (csv: string, key: string) => `${csv} is referenced by ${key} but not in the TA: add the CSV to include it, or carry on without it (that field stays empty)`;

/** LOOKUP-* → Cribl lookups over the TA's CSVs, which the pack ships at data/lookups/<appId>__<csv>. */
export function translateLookups(def: TaSourcetypeDefinition, lookups: TaFile[], appId: string):
  SearchTimeResult & { files: { path: string; text: string }[] } {
  const functions: PipelineFunction[] = [];
  const items: SearchTimeItem[] = [];
  const files = new Map<string, string>();
  const csvOf = (name: string) => (lookups || []).find((f) => /(^|\/)lookups\//.test(f.path) && f.path.split('/').pop() === name);
  for (const k of byClass(def.searchTime, 'LOOKUP')) {
    const spec = parseLookupSpec(k.value);
    if (!spec) { items.push({ key: k.key, state: 'manual', note: 'could not read the lookup line' }); continue; }
    const t = def.transforms.find((x) => x.usedBy === k.key && x.name === spec.table);
    if (!t) { items.push({ key: k.key, state: 'missing', note: `lookup ${spec.table} is not defined in transforms.conf` }); continue; }
    const tk = t.keys;
    if (t.role === 'unsupported' || String(tk.external_type ?? '').trim() || String(tk.collection ?? '').trim()) {
      items.push({ key: k.key, state: 'unsupported', note: `${spec.table}: KV store and scripted lookups have no Cribl equivalent` }); continue;
    }
    const filename = String(tk.filename ?? '').trim();
    if (!filename) { items.push({ key: k.key, state: 'unsupported', note: `${spec.table} has no filename` }); continue; }
    const maxM = Number(String(tk.max_matches ?? '').trim() || '1');
    if (maxM > 1) { items.push({ key: k.key, state: 'manual', note: `${spec.table}: max_matches = ${maxM} (several rows per event) is not translated` }); continue; }
    const csv = csvOf(filename);
    if (!csv) { items.push({ key: k.key, state: 'missing', note: missingNote(filename, k.key) }); continue; }
    const mt = String(tk.match_type ?? '');
    const cidr = /CIDR\(\s*([^)\s]+)\s*\)/i.exec(mt)?.[1];
    const wild = /WILDCARD\(\s*([^)\s]+)\s*\)/i.exec(mt)?.[1];
    const matchMode = cidr ? 'cidr' : wild ? 'regex' : 'exact';
    const rows = parseCsv(csv.text);
    const header = rows[0] ?? [];
    let shipName = `${appId}__${filename}`;
    let text = csv.text;
    if (wild) {
      const col = header.indexOf(wild);
      if (col < 0) { items.push({ key: k.key, state: 'manual', note: `WILDCARD(${wild}) is not a column of ${filename}` }); continue; }
      text = toCsv(rows.map((r, i) => (i === 0 ? r : r.map((v, j) => (j === col ? wildcardRe(v) : v)))));
      if (files.has(`data/lookups/${shipName}`) && files.get(`data/lookups/${shipName}`) !== text) shipName = `${appId}__wildcard__${filename}`;
    } else if (files.has(`data/lookups/${shipName}`) && files.get(`data/lookups/${shipName}`) !== text) shipName = `${appId}__exact__${filename}`;
    files.set(`data/lookups/${shipName}`, text);
    const inSet = new Set(spec.inputs.map((p) => p.lookupField));
    const outs = spec.outputs ?? header.filter((h) => !inSet.has(h)).map((h) => ({ lookupField: h, eventField: h }));
    const outFields = outs.map((o) => ({ lookupField: o.lookupField, eventField: spec.outNew ? `__lk_${o.eventField}` : o.eventField }));
    functions.push({
      id: 'lookup', filter: 'true', description: desc(`${k.key} → ${spec.table}`),
      conf: {
        file: shipName, matchMode, ...(matchMode !== 'exact' ? { matchType: matchMode === 'cidr' ? 'specific' : 'first' } : {}),
        inFields: spec.inputs.map((p) => ({ eventField: p.eventField, lookupField: p.lookupField })), outFields,
        ignoreCase: /^(false|0)$/i.test(String(tk.case_sensitive_match ?? '').trim()),
      },
    });
    if (spec.outNew) {
      functions.push(ev(`${k.key} OUTPUTNEW (fill absent fields only)`,
        outs.map((o) => ({ name: o.eventField, value: `${splFieldRef(o.eventField)} === undefined ? ${splFieldRef(`__lk_${o.eventField}`)} : ${splFieldRef(o.eventField)}` })),
        outs.map((o) => `__lk_${o.eventField}`)));
    }
    items.push({ key: k.key, state: 'applied', note: `${filename} (${matchMode}${spec.outNew ? ', OUTPUTNEW' : ''})` });
  }
  return { functions, items, files: [...files.entries()].map(([path, text]) => ({ path, text })).sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/* ── eventtypes and tags ── */

type SearchAst = { t: 'and' | 'or'; l: SearchAst; r: SearchAst } | { t: 'not'; x: SearchAst } | { t: 'cmp'; field: string; neg: boolean; value: string } | { t: 'term'; value: string } | { t: 'const'; v: boolean };

/** An eventtype search as a boolean of field=value terms, or the reason it is not one. */
export function parseEventtypeSearch(search: string, sourcetype: string): SearchAst | { manual: string } {
  const toks = [...String(search ?? '').matchAll(/\(|\)|[^\s()=!"]+!?=(?:"[^"]*"|[^\s()]*)|"[^"]*"|`[^`]*`|\[|\]|[^\s()]+/g)].map((m) => m[0]);
  let i = 0;
  const peek = () => toks[i];
  const fail = (why: string): never => { throw new Error(why); };
  const atom = (): SearchAst => {
    const t = toks[i++];
    if (t === undefined) return fail('unexpected end');
    if (t === '(') { const e = or(); if (toks[i++] !== ')') fail('missing )'); return e; }
    if (/^[`[]/.test(t)) fail('macros and subsearches are not translated');
    const m = /^([^\s()=!"]+)(!?=)(?:"([^"]*)"|(.*))$/.exec(t);
    if (!m) {
      // Free text: Splunk matches the term (or quoted phrase) anywhere in _raw, case-insensitively,
      // on breaker boundaries. A term with a breaker-only body or a `*`-only term is left to the reader.
      const term = /^"([^"]*)"$/.exec(t)?.[1] ?? t;
      if (!/[A-Za-z0-9]/.test(term)) fail(`free-text term ${t} is not translated`);
      return { t: 'term', value: term };
    }
    const field = m![1], neg = m![2] === '!=', value = m![3] ?? m![4] ?? '';
    if (/^eventtype$/i.test(field)) fail('eventtype= inside an eventtype is not translated');
    if (/^sourcetype$/i.test(field)) {
      const hit = new RegExp(`^${value.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(sourcetype);
      return { t: 'const', v: neg ? !hit : hit };
    }
    return { t: 'cmp', field, neg, value };
  };
  const not = (): SearchAst => { if (/^NOT$/.test(peek() ?? '')) { i++; return { t: 'not', x: not() }; } return atom(); };
  const and = (): SearchAst => {
    let l = not();
    while (peek() !== undefined && peek() !== ')' && !/^OR$/.test(peek()!)) { if (/^AND$/.test(peek()!)) i++; l = { t: 'and', l, r: not() }; }
    return l;
  };
  const or = (): SearchAst => { let l = and(); while (/^OR$/.test(peek() ?? '')) { i++; l = { t: 'or', l, r: and() }; } return l; };
  try {
    const e = or();
    if (i < toks.length) fail(`unexpected ${toks[i]}`);
    return e;
  } catch (e) { return { manual: (e as Error).message }; }
}
const valueRe = (v: string) => `^${v.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`;
/** A free-text term or phrase as a regex body: runs of whitespace match any whitespace, `*` any text, word edges are breakers. */
const termRe = (v: string) => {
  const body = v.trim().split(/\s+/).map((w) => w.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('[^\\s]*')).join('\\s+');
  return `${/^[A-Za-z0-9_]/.test(v.trim()) ? '(?<![A-Za-z0-9_])' : ''}${body}${/[A-Za-z0-9_]$/.test(v.trim()) ? '(?![A-Za-z0-9_])' : ''}`;
};
function searchJs(a: SearchAst): string {
  switch (a.t) {
    case 'const': return a.v ? 'true' : 'false';
    case 'not': return `!(${searchJs(a.x)})`;
    case 'and': return `(${searchJs(a.l)} && ${searchJs(a.r)})`;
    case 'or': return `(${searchJs(a.l)} || ${searchJs(a.r)})`;
    case 'cmp': { const F = splFieldRef(a.field); return `(${F} !== undefined && ${a.neg ? '!' : ''}/${valueRe(a.value)}/i.test(String(${F})))`; }
    case 'term': return `/${termRe(a.value)}/i.test(String(_raw))`;
  }
}
function searchEval(a: SearchAst, e: Record<string, unknown>): boolean {
  switch (a.t) {
    case 'const': return a.v;
    case 'not': return !searchEval(a.x, e);
    case 'and': return searchEval(a.l, e) && searchEval(a.r, e);
    case 'or': return searchEval(a.l, e) || searchEval(a.r, e);
    case 'term': return new RegExp(termRe(a.value), 'i').test(String(e._raw ?? ''));
    case 'cmp': {
      const v = e[a.field];
      if (v === undefined || v === null) return false;
      const hit = new RegExp(valueRe(a.value), 'i').test(String(v));
      return a.neg ? !hit : hit;
    }
  }
}

type EtPlan = { applied: { name: string; ast: SearchAst; tags: string[] }[]; items: SearchTimeItem[] };
function eventtypePlan(def: TaSourcetypeDefinition): EtPlan {
  const applied: EtPlan['applied'] = [];
  const items: SearchTimeItem[] = [];
  for (const et of [...def.eventtypes].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const ast = parseEventtypeSearch(et.search, def.sourcetype);
    if ('manual' in ast) { items.push({ key: et.name, state: 'manual', note: `${ast.manual}: ${et.search}` }); continue; }
    applied.push({ name: et.name, ast, tags: [...et.tags].sort() });
    items.push({ key: et.name, state: 'applied', note: et.tags.length ? `tags ${et.tags.join(', ')}` : 'no enabled tags' });
  }
  return { applied, items };
}

/** eventtypes.conf + tags.conf → `eventtype` and `tag` arrays (sorted, absent when nothing matched). */
export function translateEventtypes(def: TaSourcetypeDefinition): SearchTimeResult {
  const { applied, items } = eventtypePlan(def);
  if (!applied.length) return { functions: [], items };
  const flag = (i: number) => `__et_${i}`;
  const tags = [...new Set(applied.flatMap((a) => a.tags))].sort();
  const add = [
    ...applied.map((a, i) => ({ name: flag(i), value: searchJs(a.ast) })),
    { name: '__et_list', value: `[${applied.map((a, i) => `${flag(i)} ? ${q(a.name)} : ''`).join(', ')}].filter(Boolean)` },
    { name: '__tag_list', value: `[${tags.map((t) => `(${applied.map((a, i) => (a.tags.includes(t) ? flag(i) : '')).filter(Boolean).join(' || ')}) ? ${q(t)} : ''`).join(', ')}].filter(Boolean)` },
    { name: 'eventtype', value: '__et_list.length ? __et_list : undefined' },
    { name: 'tag', value: '__tag_list.length ? __tag_list : undefined' },
  ];
  return { functions: [ev('eventtypes and tags', add, [...applied.map((_a, i) => flag(i)), '__et_list', '__tag_list'])], items };
}

/* ── mode B ── */

/** Mode B's search-head app: local/props.conf that reads the JSON events and blanks the TA's extractions. */
export function searchHeadOverrideProps(def: TaSourcetypeDefinition, output: 'indexed' | 'json' = 'json'): string {
  const lines = [`[${def.sourcetype}]`, `KV_MODE = ${output === 'json' ? 'json' : 'none'}`];
  for (const k of byClass(def.searchTime, 'EXTRACT', 'REPORT')) lines.push(`${k.key} =`);
  return `${lines.join('\n')}\n`;
}

/* ── the whole layer as a contract ── */

/**
 * 297's emulator, then aliases, EVALs (through the SPL interpreter), exact-match lookups over the
 * provided CSVs, then eventtype/tag — Splunk's order. Manual, unsupported and missing items add no
 * field, so they leave both sides of contractAgreement and never look covered.
 */
export function taContractFull(inv: TaInventory, st: string, lookups: TaFile[]): DestinationContract {
  const def = taSourcetypeDefinition(inv, st);
  const aliases = byClass(def.searchTime, 'FIELDALIAS').map((k) => parseAliases(k.value)).filter((p): p is AliasPair[] => !!p).flat();
  const evals = byClass(def.searchTime, 'EVAL').map((k) => ({ name: k.cls!, ast: parseSplEval(k.value) })).filter((x): x is { name: string; ast: SplAst } => !('manual' in x.ast));
  const lk = translateLookups(def, lookups, 'contract');
  const tables = new Map(lk.files.map((f) => [f.path.split('/').pop()!, parseCsv(f.text)]));
  const exact = lk.functions.filter((f) => f.id === 'lookup' && (f.conf as { matchMode?: string }).matchMode === 'exact');
  const outNew = new Set(lk.functions.filter((f) => f.id === 'eval').flatMap((f) => ((f.conf as { add?: { name: string }[] }).add || []).map((a) => a.name)));
  const ets = eventtypePlan(def).applied;
  const kv = (def.searchTime.find((k) => k.key === 'KV_MODE')?.value ?? '').trim().toLowerCase();
  const app = inv.app?.label || inv.app?.id || 'Splunk TA';
  return {
    kind: 'splunk_ta',
    label: `${app}${inv.app?.version ? ` ${inv.app.version}` : ''} · ${st} (search-time)`,
    inputShape: kv === 'json' ? 'json' : 'raw_line',
    extract: (raw: string) => {
      const base = emulateTaExtraction(def, raw);
      const f: Record<string, unknown> = { ...base.fields };
      for (const p of aliases) {
        if (p.asnew) { if (f[p.dst] === undefined && f[p.src] !== undefined) f[p.dst] = f[p.src]; } else if (f[p.src] !== undefined) f[p.dst] = f[p.src];
      }
      const pre = { ...f };
      for (const e of evals) {
        const v = evaluateSplAst(e.ast, pre);
        if (v === undefined) delete f[e.name]; else f[e.name] = v;
      }
      for (const fn of exact) {
        const c = fn.conf as { file: string; inFields: { eventField: string; lookupField: string }[]; outFields: { lookupField: string; eventField: string }[]; ignoreCase?: boolean };
        const rows = tables.get(c.file);
        if (!rows?.length) continue;
        const h = rows[0];
        const norm = (s: unknown) => (c.ignoreCase ? String(s).toLowerCase() : String(s));
        const row = rows.slice(1).find((r) => c.inFields.every((i) => f[i.eventField] !== undefined && norm(r[h.indexOf(i.lookupField)]) === norm(f[i.eventField])));
        if (!row) continue;
        for (const o of c.outFields) {
          const target = o.eventField.replace(/^__lk_/, '');
          const v = row[h.indexOf(o.lookupField)];
          if (v === undefined || v === '') continue;
          if (o.eventField.startsWith('__lk_') && outNew.has(target) && f[target] !== undefined) continue;
          f[target] = v;
        }
      }
      const hits = ets.filter((e) => searchEval(e.ast, { ...f, _raw: raw }));
      if (hits.length) {
        f.eventtype = hits.map((e) => e.name);
        const tags = [...new Set(hits.flatMap((e) => e.tags))].sort();
        if (tags.length) f.tag = tags;
      }
      const fields: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(f)) if (v !== undefined) fields[k] = Array.isArray(v) ? v.map(String) : (v as string);
      return { fields, unsupported: base.unsupported };
    },
  };
}

/* ── the two Cribl pre-parse modes, as a pipeline tail ── */

/** Rebuild `_raw` as JSON of the parsed fields and keep only it plus the Splunk metadata (as Splunk JSON). */
export const SEARCH_TIME_JSON_OUTPUT: PipelineFunction[] = [
  {
    id: 'serialize', filter: 'true', description: desc('_raw becomes JSON of the TA fields'),
    conf: { type: 'json', dstField: '_raw', fields: ['!_raw', '!_time', '!index', '!source', '!sourcetype', '!host', '!cribl_breaker', '!cribl_pipe', '!__*', '!cribl*', '*'] },
  },
  {
    id: 'eval', filter: 'true', description: desc('keep only _raw (JSON) + routing metadata'),
    conf: { remove: ['*'], keep: ['_raw', '_time', 'index', 'source', 'sourcetype', 'host', 'cribl_breaker', 'cribl_pipe'] },
  },
];

/**
 * Keep the original `_raw`: the TA fields stay top-level, and the Splunk HEC destination sends them as
 * indexed fields, which Splunk's licence does not meter (it counts `_raw` only). Splunk also still reads
 * the event's timestamp from `_raw` (auto_extract_timestamp).
 */
export const SEARCH_TIME_INDEXED_OUTPUT: PipelineFunction[] = [
  { id: 'comment', filter: 'true', description: desc('original _raw kept; the TA fields go to Splunk as indexed fields'), conf: { comment: 'Splunk Search-time TA fields are sent as HEC indexed fields; _raw is unchanged, so the Splunk licence counts the same bytes as without this pack.' } },
];

/** How the pre-parse modes hand the TA fields to Splunk. */
export type SearchTimeOutput = 'indexed' | 'json';
export type SearchTimeBuild = { functions: PipelineFunction[]; items: SearchTimeItem[]; files: { path: string; text: string }[]; output?: SearchTimeOutput };

/**
 * Mode B ('extract'): the TA's extraction layer in the pack, the TA's aliases/evals/lookups/tags
 * stay on the Splunk search head. Mode C ('full'): everything the TA does at search time, in
 * Splunk's order. 'indexed' (default) keeps `_raw` and sends the fields as indexed fields; 'json'
 * sends `_raw` as JSON of the resulting fields.
 */
export function searchTimeFor(def: TaSourcetypeDefinition, files: TaFile[], appId: string, mode: 'extract' | 'full', output: SearchTimeOutput = 'indexed'): SearchTimeBuild {
  const tail = output === 'json' ? SEARCH_TIME_JSON_OUTPUT : SEARCH_TIME_INDEXED_OUTPUT;
  const ex = translateExtraction(def);
  if (mode === 'extract') return { functions: [...ex.functions, ...tail], items: ex.items, files: [], output };
  const al = translateAliases(def), evs = translateEvals(def), lk = translateLookups(def, files, appId), et = translateEventtypes(def);
  return {
    functions: [...ex.functions, ...al.functions, ...evs.functions, ...lk.functions, ...et.functions, ...tail],
    items: [...ex.items, ...al.items, ...evs.items, ...lk.items, ...et.items],
    files: lk.files,
    output,
  };
}

/**
 * The fields the pack computes rather than reads from `_raw` (aliases, calculated fields, lookup
 * outputs, eventtype, tag). Sent as indexed fields, their values are not words in `_raw`, so Splunk
 * needs `INDEXED = true` in fields.conf for a plain `field=value` search to find them.
 */
export function computedFieldNames(build: SearchTimeBuild): string[] {
  const names = new Set<string>();
  for (const f of build.functions) {
    const d = String(f.description || '');
    const c = (f.conf || {}) as { add?: { name: string }[]; outFields?: { eventField: string }[] };
    if (f.id === 'eval' && /FIELDALIAS|EVAL|OUTPUTNEW|FORMAT constant|eventtypes and tags/.test(d)) for (const a of c.add || []) if (!a.name.startsWith('__')) names.add(a.name);
    if (f.id === 'lookup') for (const o of c.outFields || []) if (!o.eventField.startsWith('__')) names.add(o.eventField);
  }
  return [...names].sort();
}

/** Counts only, for score events (never a TA line, SPL text or lookup row). */
export function searchTimeCounts(items: SearchTimeItem[]): Record<string, number> {
  const out: Record<string, number> = { ta_st_applied: 0, ta_st_manual: 0, ta_st_unsupported: 0, ta_st_missing: 0 };
  for (const i of items) out[`ta_st_${i.state}`]++;
  return out;
}

const STATE_TEXT: Record<SearchTimeState, string> = { applied: 'done in the pack', manual: 'finish by hand', unsupported: 'not possible in Cribl', missing: 'missing from the TA' };

/** The pack README's search-time section for mode B or C. */
export function searchTimeReadmeSection(def: TaSourcetypeDefinition, build: SearchTimeBuild, mode: 'extract' | 'full', taName: string): string {
  const value = new Map(def.searchTime.map((k) => [k.key, k.value]));
  const et = new Map(def.eventtypes.map((e) => [e.name, e.search]));
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const json = build.output === 'json';
  const how = json
    ? '`_raw` is sent as JSON with every field under the TA\'s names'
    : 'the original `_raw` is kept and every field goes to Splunk as an indexed field under the TA\'s name, so the Splunk licence counts the same bytes as without this pack';
  const lines = [
    mode === 'full' ? '## Search-time work done in this pack (no TA needed)' : "## Extraction done in this pack (the TA enriches in Splunk)",
    '',
    mode === 'full'
      ? `This pack does what ${taName} does at search time for \`${def.sourcetype}\`: field extractions, aliases, calculated fields, lookups, eventtypes and tags, in Splunk's order. ${how[0].toUpperCase()}${how.slice(1)}. Splunk needs no TA for this sourcetype.`
      : `This pack runs ${taName}'s field extractions for \`${def.sourcetype}\`; ${how}. The TA on your search head still adds its aliases, calculated fields, lookups and tags, once its extractions are switched off (below).`,
    '',
  ];
  if (build.items.length) {
    lines.push('| TA setting | In this pack | Note |', '|---|---|---|');
    for (const i of build.items) lines.push(`| \`${cell(i.key)}\` | ${STATE_TEXT[i.state]} | ${cell(i.note)} |`);
    lines.push('');
  }
  const todo = build.items.filter((i) => i.state !== 'applied');
  if (todo.length) {
    lines.push('These TA lines are not done by the pack, to finish by hand (as written in the TA):', '', '```');
    for (const i of todo) lines.push(value.has(i.key) ? `${i.key} = ${value.get(i.key)}` : et.has(i.key) ? `[${i.key}] search = ${et.get(i.key)}` : i.key);
    lines.push('```', '');
  }
  if (build.files.length) lines.push(`The TA's lookup tables ship in this pack under \`data/lookups/\` (${build.files.map((f) => `\`${f.path.split('/').pop()}\``).join(', ')}).`, '');
  if (mode === 'extract') {
    lines.push('### Splunk setup (search head)', '',
      `Add this to \`$SPLUNK_HOME/etc/apps/<the TA's folder>/local/props.conf\` on the search head (merge it if the file exists). It ${json ? 'reads the JSON events and ' : ''}switches the TA's own extractions off, so its aliases, calculated fields and lookups run on the pack's fields${json ? '' : ' without doubling them'}. Restart, or run \`| extract reload=T\`.`,
      '', '```ini', searchHeadOverrideProps(def, json ? 'json' : 'indexed').trimEnd(), '```', '');
  }
  const computed = mode === 'full' && !json ? computedFieldNames(build) : [];
  if (computed.length) {
    lines.push('### Splunk setup (search head, optional)', '',
      `Fields the pack computes (aliases, calculated fields, lookup outputs, \`eventtype\`, \`tag\`) carry values that are not words in \`_raw\`. Search them as \`field::value\`, or add this to \`$SPLUNK_HOME/etc/system/local/fields.conf\` on the search head so a plain \`field=value\` finds them too:`,
      '', '```ini', ...computed.flatMap((n) => [`[${n}]`, 'INDEXED = true']), '```', '');
  }
  return lines.join('\n');
}
