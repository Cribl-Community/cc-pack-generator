// Field references a consumer query reads (spec 299). Pure: no AI, network, node:* or bundled data.
// splReferences walks an SPL query and reports the event fields, raw text, tags, eventtypes and data
// models it reads. Anything it cannot prove (an unexpanded macro, an unknown command, a wildcard) is
// reported too, so the caller can refuse to drop fields on a guess.

import { parseConf } from './splunk-ta';
import { cimModelFields } from './cim-knowledge';
import { tokenizeCql, parseCqlArgs, parseCqlList, cqlUnquote, regexGroupNames } from './ngsiem-parser';

export type UsageRefs = {
  fields: string[];
  wildcards: string[];
  rawText: { kind: 'term' | 'regex'; value: string }[];
  datamodels: { model: string; fields: string[] }[];
  tags: string[];
  eventtypes: string[];
  unknown: string[];
  /** The consumer's dashboard / saved-search title, set by the intake (src/usage-intake.ts).
   * Customer content: browser state + wizard draft only; the README shows it only on opt-in. */
  title?: string;
};

export type UsageMacro = { name: string; args: string[]; definition: string };

/** macros.conf → `[name]` / `[name(n)]` stanzas with `definition` and a comma-separated `args`. */
export function readMacros(confText: string): UsageMacro[] {
  const out: UsageMacro[] = [];
  for (const s of parseConf(confText).stanzas) {
    if (!Object.prototype.hasOwnProperty.call(s.keys, 'definition')) continue;
    const m = /^(.+?)(?:\(\s*\d+\s*\))?$/.exec(s.name.trim());
    if (!m) continue;
    const args = String(s.keys.args ?? '')
      .split(',')
      .map(a => a.trim())
      .filter(Boolean);
    out.push({ name: m[1].trim(), args, definition: s.keys.definition });
  }
  return out;
}

/* ── accumulator ── */

class Acc {
  fields = new Set<string>();
  wildcards = new Set<string>();
  raw = new Map<string, { kind: 'term' | 'regex'; value: string }>();
  datamodels = new Map<string, Set<string>>();
  tags = new Set<string>();
  eventtypes = new Set<string>();
  unknown = new Set<string>();
  /** Names the query itself writes (`as` outputs, aggregate results): not event fields. */
  local = new Set<string>();

  /** `rename a AS b`: a later reference to b reads a. */
  alias = new Map<string, string>();

  dm(model: string, fields: string[]): void {
    const set = this.datamodels.get(model) ?? new Set<string>();
    fields.forEach(f => set.add(f));
    this.datamodels.set(model, set);
  }
  field(name: string): void {
    let n = String(name ?? '').trim();
    n = this.alias.get(n) ?? n;
    if (!n || this.local.has(n)) return;
    if (n.includes('*')) this.wildcards.add(n);
    else this.fields.add(n);
  }
  term(kind: 'term' | 'regex', value: string): void {
    if (!value) return;
    this.raw.set(`${kind}\u0000${value}`, { kind, value });
  }
  merge(r: UsageRefs): void {
    r.fields.forEach(f => this.fields.add(f));
    r.wildcards.forEach(f => this.wildcards.add(f));
    r.rawText.forEach(t => this.term(t.kind, t.value));
    r.tags.forEach(t => this.tags.add(t));
    r.eventtypes.forEach(t => this.eventtypes.add(t));
    r.unknown.forEach(t => this.unknown.add(t));
    for (const d of r.datamodels) {
      const set = this.datamodels.get(d.model) ?? new Set<string>();
      d.fields.forEach(f => set.add(f));
      this.datamodels.set(d.model, set);
    }
  }
  result(): UsageRefs {
    const sorted = (s: Iterable<string>) => [...new Set(s)].sort(cmp);
    return {
      fields: sorted(this.fields),
      wildcards: sorted(this.wildcards),
      rawText: [...this.raw.values()].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.value, b.value)),
      datamodels: [...this.datamodels.entries()]
        .map(([model, f]) => ({ model, fields: sorted(f) }))
        .sort((a, b) => cmp(a.model, b.model)),
      tags: sorted(this.tags),
      eventtypes: sorted(this.eventtypes),
      unknown: sorted(this.unknown),
    };
  }
}

/** Code-unit order (what Array.prototype.sort does by default), usable as a comparator. */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* ── text scanning helpers ── */

/** Index just past the closing double quote of the string starting at `i` (which is `"`). */
function skipQuoted(s: string, i: number): number {
  let j = i + 1;
  while (j < s.length) {
    if (s[j] === '\\') j += 2;
    else if (s[j] === '"') return j + 1;
    else j++;
  }
  return s.length;
}

const MAX_MACRO_DEPTH = 10;

/** Expand backticked macros outside double quotes; unknown ones are reported and removed. */
function expandMacros(spl: string, macros: UsageMacro[], acc: Acc, depth = 0): string {
  let out = '';
  let i = 0;
  while (i < spl.length) {
    const c = spl[i];
    if (c === '"') {
      const j = skipQuoted(spl, i);
      out += spl.slice(i, j);
      i = j;
      continue;
    }
    if (c !== '`') {
      out += c;
      i++;
      continue;
    }
    const end = spl.indexOf('`', i + 1);
    if (end < 0) {
      out += spl.slice(i);
      break;
    }
    const body = spl.slice(i + 1, end).trim();
    i = end + 1;
    const m = /^([^(]+?)\s*(?:\(([\s\S]*)\))?$/.exec(body);
    const name = (m?.[1] ?? body).trim();
    const args = m?.[2] !== undefined ? splitArgs(m[2]) : [];
    const def = macros.find(x => x.name === name && x.args.length === args.length);
    if (!def || depth >= MAX_MACRO_DEPTH) {
      if (name) acc.unknown.add(name);
      out += ' ';
      continue;
    }
    let text = def.definition;
    def.args.forEach((a, k) => {
      text = text.split(`$${a}$`).join(args[k]);
    });
    out += ` ${expandMacros(text, macros, acc, depth + 1)} `;
  }
  return out;
}

/** Split macro arguments on top-level commas (quotes and parens respected). */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      const j = skipQuoted(s, i);
      cur += s.slice(i, j);
      i = j - 1;
    } else if (c === '(') {
      depth++;
      cur += c;
    } else if (c === ')') {
      depth--;
      cur += c;
    } else if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim() || out.length) out.push(cur.trim());
  return out;
}

/** Pull every top-level `[ … ]` subsearch out of the text; returns the outer text and the bodies. */
function extractSubsearches(spl: string): { outer: string; subs: string[] } {
  let outer = '';
  const subs: string[] = [];
  let i = 0;
  while (i < spl.length) {
    const c = spl[i];
    if (c === '"') {
      const j = skipQuoted(spl, i);
      outer += spl.slice(i, j);
      i = j;
      continue;
    }
    if (c !== '[') {
      outer += c;
      i++;
      continue;
    }
    let depth = 0;
    let j = i;
    for (; j < spl.length; j++) {
      const d = spl[j];
      if (d === '"') {
        j = skipQuoted(spl, j) - 1;
        continue;
      }
      if (d === '[') depth++;
      else if (d === ']' && --depth === 0) break;
    }
    subs.push(spl.slice(i + 1, j));
    outer += ' ';
    i = j + 1;
  }
  return { outer, subs };
}

/** Split on top-level pipes (outside double quotes). */
function splitPipes(spl: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < spl.length; i++) {
    const c = spl[i];
    if (c === '"') {
      const j = skipQuoted(spl, i);
      cur += spl.slice(i, j);
      i = j - 1;
    } else if (c === '|') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/* ── tokenizer ── */

type Tok = { k: 'w' | 's' | 'op' | '(' | ')' | ','; v: string };

/** Words, double-quoted strings (unquoted value), comparison operators, parens and commas. */
function tokenize(s: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const isOpAt = (j: number) =>
    s[j] === '=' || s[j] === '<' || s[j] === '>' || (s[j] === '!' && s[j + 1] === '=');
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '"') {
      const j = skipQuoted(s, i);
      const closed = j - 1 > i && s[j - 1] === '"';
      const body = s.slice(i + 1, closed ? j - 1 : j);
      toks.push({ k: 's', v: body.replace(/\\(.)/g, '$1') });
      i = j;
    } else if (c === '(' || c === ')' || c === ',') {
      toks.push({ k: c, v: c });
      i++;
    } else if (isOpAt(i)) {
      const two = s.slice(i, i + 2);
      const op = ['!=', '==', '<=', '>='].includes(two) ? two : c;
      toks.push({ k: 'op', v: op });
      i += op.length;
    } else {
      let j = i;
      while (j < s.length && !/\s/.test(s[j]) && !'"(),'.includes(s[j]) && !isOpAt(j)) j++;
      toks.push({ k: 'w', v: s.slice(i, j) });
      i = j;
    }
  }
  return toks;
}

/** Index of the `)` matching the `(` at `open`, or the last index. */
function closeParen(toks: Tok[], open: number): number {
  let depth = 0;
  for (let j = open; j < toks.length; j++) {
    if (toks[j].k === '(') depth++;
    else if (toks[j].k === ')' && --depth === 0) return j;
  }
  return toks.length - 1;
}

const isNumber = (v: string) => /^[-+]?\d+(\.\d+)?$/.test(v);
const isIdent = (v: string) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(v);
/** Tokens consumed by an option `key=value` starting at `i` (key, op, and the value when present). */
const optionSpan = (toks: Tok[], i: number) => (toks[i + 2] && toks[i + 2].k !== 'op' ? 2 : 1);

/* ── per-command readers ── */

const METADATA = new Set(['index', 'sourcetype', 'source', 'host', 'earliest', 'latest', 'splunk_server']);
const SEARCH_KEYWORDS = new Set(['AND', 'OR', 'NOT']);

function readSearch(toks: Tok[], acc: Acc): void {
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = toks[i + 1];
    if (t.k === 'w' && next?.k === 'op') {
      const key = t.v.toLowerCase();
      const val = toks[i + 2];
      const value = val && (val.k === 'w' || val.k === 's') ? val.v : '';
      if (key === 'tag') {
        if (value) acc.tags.add(value);
      } else if (key === 'eventtype') {
        if (value) acc.eventtypes.add(value);
      } else if (!METADATA.has(key)) acc.field(t.v);
      i += value ? 2 : 1;
      continue;
    }
    if (t.k === 'w' && next?.k === 'w' && next.v.toUpperCase() === 'IN' && toks[i + 2]?.k === '(') {
      acc.field(t.v);
      i = closeParen(toks, i + 2);
      continue;
    }
    if (t.k === 'w') {
      if (SEARCH_KEYWORDS.has(t.v) || t.v === '*') continue;
      if (next?.k === '(' && /^(TERM|CASE)$/i.test(t.v)) continue; // the inner word is the term
      acc.term('term', t.v);
    } else if (t.k === 's') {
      if (t.v && t.v !== '*') acc.term('term', t.v);
    }
  }
}

const EXPR_KEYWORDS = new Set(['and', 'or', 'not', 'xor', 'like', 'in', 'true', 'false', 'null']);

/** Identifiers an eval/where expression reads: not functions, keywords, numbers or string literals. */
export function expressionFields(expr: string): string[] {
  const out: string[] = [];
  const s = String(expr ?? '');
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      i = skipQuoted(s, i);
    } else if (c === "'") {
      const j = s.indexOf("'", i + 1);
      const end = j < 0 ? s.length : j;
      out.push(s.slice(i + 1, end));
      i = end + 1;
    } else if (/[0-9]/.test(c)) {
      while (i < s.length && /[A-Za-z0-9_.]/.test(s[i])) i++;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < s.length && /[A-Za-z0-9_.]/.test(s[j])) j++;
      const word = s.slice(i, j);
      let k = j;
      while (k < s.length && /\s/.test(s[k])) k++;
      if (s[k] !== '(' && !EXPR_KEYWORDS.has(word.toLowerCase())) out.push(word);
      i = j;
    } else i++;
  }
  return out;
}

const STATS_COMMANDS = new Set(['stats', 'eventstats', 'streamstats', 'chart', 'timechart', 'top', 'rare']);

function readStats(cmd: string, toks: Tok[], acc: Acc): void {
  const bareIsField = cmd === 'top' || cmd === 'rare';
  const outputs: string[] = bareIsField ? ['count', 'percent'] : [];
  let inBy = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === ',' || t.k === ')' || t.k === '(' || t.k === 'op') continue;
    if (t.k === 'w' && toks[i + 1]?.k === 'op') {
      i += optionSpan(toks, i); // option: span=1h, limit=10, …
      continue;
    }
    const low = t.v.toLowerCase();
    if (t.k === 'w' && (low === 'by' || low === 'over')) {
      inBy = true;
      continue;
    }
    if (t.k === 'w' && low === 'where') break;
    if (t.k === 'w' && low === 'as') {
      const n = toks[i + 1];
      if (n && (n.k === 'w' || n.k === 's')) {
        outputs.push(n.v);
        i++;
      }
      continue;
    }
    if (t.k === 'w' && toks[i + 1]?.k === '(') {
      const close = closeParen(toks, i + 1);
      const inner = toks.slice(i + 2, close);
      for (let j = 0; j < inner.length; j++) {
        const u = inner[j];
        if (u.k !== 'w' || inner[j + 1]?.k === '(' || isNumber(u.v)) continue;
        if (EXPR_KEYWORDS.has(u.v.toLowerCase())) continue;
        acc.field(u.v);
      }
      outputs.push(`${t.v}(${inner.map(u => u.v).join('')})`);
      i = close;
      continue;
    }
    if (inBy || bareIsField) {
      if (!isNumber(t.v)) acc.field(t.v);
    } else outputs.push(t.v); // a bare aggregate such as `count`
  }
  outputs.forEach(o => acc.local.add(o));
}

const FIELD_LIST_COMMANDS = new Set(['table', 'fields', 'dedup', 'sort', 'transaction', 'iplocation', 'spath']);
const FIELD_LIST_SKIP = new Set(['sortby', 'desc', 'asc']);

function readFieldList(cmd: string, toks: Tok[], acc: Acc): void {
  if (cmd === 'fields' && toks[0]?.k === 'w' && toks[0].v === '-') return; // removes, reads nothing
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === 'w' && toks[i + 1]?.k === 'op') {
      const val = toks[i + 2];
      if (cmd === 'spath' && t.v.toLowerCase() === 'input' && val && (val.k === 'w' || val.k === 's')) acc.field(val.v);
      i += optionSpan(toks, i);
      continue;
    }
    if (cmd === 'spath') continue; // spath reads only input=<f>
    if (t.k !== 'w' && t.k !== 's') continue;
    if (t.k === 'w' && toks[i + 1]?.k === '(') continue; // sort num(x): the inner word is the field
    if (t.k === 'w' && FIELD_LIST_SKIP.has(t.v.toLowerCase())) continue;
    const name = t.k === 'w' ? t.v.replace(/^[-+]+/, '') : t.v;
    if (!name || isNumber(name)) continue;
    acc.field(name);
  }
}

const NO_FIELD_COMMANDS = new Set(['head', 'tail', 'reverse', 'makeresults', 'rest', 'noop']);
const UNKNOWN_ARG_SKIP = new Set(['as', 'by', 'over', 'and', 'or', 'not']);

function readUnknown(cmd: string, toks: Tok[], acc: Acc): void {
  acc.unknown.add(cmd);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === 'w' && toks[i + 1]?.k === 'op') {
      i += optionSpan(toks, i);
      continue;
    }
    if (t.k === 'w' && isIdent(t.v) && toks[i + 1]?.k !== '(' && !UNKNOWN_ARG_SKIP.has(t.v.toLowerCase())) acc.field(t.v);
  }
}

const wordOrStr = (t?: Tok) => (t && (t.k === 'w' || t.k === 's') ? t.v : '');

function readRename(toks: Tok[], acc: Acc): void {
  for (let i = 0; i < toks.length; i++) {
    const a = toks[i];
    if (toks[i + 1]?.k === 'w' && toks[i + 1].v.toLowerCase() === 'as' && wordOrStr(a) && wordOrStr(toks[i + 2])) {
      const from = a.v;
      const to = toks[i + 2].v;
      const wasLocal = acc.local.has(from);
      acc.field(from);
      if (!from.includes('*') && !to.includes('*')) {
        if (wasLocal) acc.local.add(to);
        else acc.alias.set(to, acc.alias.get(from) ?? from);
      }
      i += 2;
    }
  }
}

function readEval(rest: string, acc: Acc): void {
  for (const piece of splitArgs(rest)) {
    const m = /^\s*([A-Za-z_][\w.]*|'[^']*')\s*=(?!=)([\s\S]*)$/.exec(piece);
    if (!m) {
      expressionFields(piece).forEach(f => acc.field(f));
      continue;
    }
    expressionFields(m[2]).forEach(f => acc.field(f));
    acc.local.add(m[1].replace(/^'|'$/g, ''));
  }
}

function readLookup(toks: Tok[], acc: Acc): void {
  let i = 0;
  while (toks[i]?.k === 'w' && toks[i + 1]?.k === 'op') i += optionSpan(toks, i); // options before the table
  i++; // the lookup table
  let outputs = false;
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === ',') continue;
    if (t.k === 'w' && toks[i + 1]?.k === 'op') {
      i += optionSpan(toks, i);
      continue;
    }
    const low = t.v.toLowerCase();
    if (t.k === 'w' && (low === 'output' || low === 'outputnew')) {
      outputs = true;
      continue;
    }
    if (t.k !== 'w' && t.k !== 's') continue;
    let name = t.v;
    if (toks[i + 1]?.k === 'w' && toks[i + 1].v.toLowerCase() === 'as' && wordOrStr(toks[i + 2])) {
      name = toks[i + 2].v; // input: the event field; output: the written name
      i += 2;
    }
    if (outputs) acc.local.add(name);
    else acc.field(name);
  }
}

const unescapeQuote = (s: string) => s.replace(/\\"/g, '"');

function readRex(rest: string, acc: Acc): void {
  const f = /(?:^|\s)field\s*=\s*"?([\w.]+)"?/.exec(rest);
  const field = f ? f[1] : '_raw';
  const p = /"((?:[^"\\]|\\.)*)"/.exec(rest.replace(/(?:^|\s)field\s*=\s*"[^"]*"/, ' '));
  const sed = /(?:^|\s)mode\s*=\s*sed\b/i.test(rest);
  if (field === '_raw') {
    if (p && !sed) acc.term('regex', unescapeQuote(p[1]));
    else if (!p) acc.term('regex', '');
  } else acc.field(field);
  if (p && !sed) for (const g of p[1].matchAll(/\(\?<([A-Za-z_]\w*)>/g)) acc.local.add(g[1]);
}

function readRegexCmd(rest: string, acc: Acc): void {
  const m = /^\s*(?:([\w.]+)\s*(?:!=|=))?\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
  if (!m) return;
  if (!m[1] || m[1] === '_raw') acc.term('regex', unescapeQuote(m[2]));
  else acc.field(m[1]);
}

const lastSegment = (n: string) => n.slice(n.lastIndexOf('.') + 1);

function readTstats(rest: string, acc: Acc): void {
  const dmm = /\bfrom\s+datamodel\s*[=:]\s*"?([A-Za-z0-9_]+)(?:\.([\w.]+))?"?/i.exec(rest);
  const strip = (n: string) => (dmm ? lastSegment(n) : n);
  const names = new Set<string>();
  const add = (n: string) => {
    if (!n || isNumber(n) || EXPR_KEYWORDS.has(n.toLowerCase())) return;
    if (dmm) names.add(strip(n));
    else acc.field(n);
  };
  const split = (dmm ? rest.slice(dmm.index + dmm[0].length) : rest.replace(/^[\s\S]*?\bfrom\b/i, ' ') );
  const pre = dmm ? rest.slice(0, dmm.index) : rest;
  // aggregates before `from`: count(x), values(x) as y
  const preToks = tokenize(pre);
  const outs: string[] = [];
  for (let i = 0; i < preToks.length; i++) {
    const t = preToks[i];
    if (t.k === 'w' && t.v.toLowerCase() === 'as' && wordOrStr(preToks[i + 1])) outs.push(preToks[++i].v);
    else if (t.k === 'w' && preToks[i + 1]?.k === '(') {
      const close = closeParen(preToks, i + 1);
      for (const u of preToks.slice(i + 2, close)) if (u.k === 'w') add(u.v);
      i = close;
    }
  }
  const byIdx = split.search(/\bby\b/i);
  const whereIdx = split.search(/\bwhere\b/i);
  const wherePart = whereIdx < 0 ? '' : split.slice(whereIdx + 5, byIdx > whereIdx ? byIdx : undefined);
  const byPart = byIdx < 0 ? '' : split.slice(byIdx + 2, whereIdx > byIdx ? whereIdx : undefined);
  const wt = tokenize(wherePart);
  for (let i = 0; i < wt.length; i++) {
    const t = wt[i];
    if (t.k !== 'w') continue;
    const low = t.v.toLowerCase();
    if (wt[i + 1]?.k === 'op' && !METADATA.has(low)) add(t.v);
    else if (wt[i + 1]?.k === 'w' && wt[i + 1].v.toUpperCase() === 'IN') add(t.v);
  }
  const bt = tokenize(byPart);
  for (let i = 0; i < bt.length; i++) {
    const t = bt[i];
    if (t.k === 'w' && bt[i + 1]?.k === 'op') {
      i += optionSpan(bt, i);
      continue;
    }
    if (t.k === 'w' && !/^(prestats|span)$/i.test(t.v)) add(t.v);
  }
  outs.forEach(o => acc.local.add(o));
  if (dmm) acc.dm(dmm[1], [...names]);
}

function readDatamodel(rest: string, acc: Acc): void {
  const m = /^\s*"?([A-Za-z0-9_]+)/.exec(rest);
  if (m) acc.dm(m[1], cimModelFields(m[1]).map(f => f.name));
}

function readSegment(seg: string, first: boolean, acc: Acc): void {
  const text = seg.trim();
  if (!text) return;
  const m = /^(\S+)\s*([\s\S]*)$/.exec(text);
  if (!m) return;
  const word = m[1];
  const cmd = word.toLowerCase();
  const rest = m[2];
  if (cmd === 'search') return readSearch(tokenize(rest), acc);
  if (first) return readSearch(tokenize(text), acc);
  if (cmd === 'where') {
    expressionFields(rest).forEach(f => acc.field(f));
    return;
  }
  if (cmd === 'eval') return readEval(rest, acc);
  if (cmd === 'rename') return readRename(tokenize(rest), acc);
  if (cmd === 'lookup') return readLookup(tokenize(rest), acc);
  if (cmd === 'rex') return readRex(rest, acc);
  if (cmd === 'regex') return readRegexCmd(rest, acc);
  if (cmd === 'tstats') return readTstats(rest, acc);
  if (cmd === 'datamodel') return readDatamodel(rest, acc);
  if (cmd === 'from') {
    const dm = /^datamodel\s*[:=]\s*"?([A-Za-z0-9_]+)/i.exec(rest.trim());
    if (dm) return readDatamodel(dm[1], acc);
  }
  if (STATS_COMMANDS.has(cmd)) return readStats(cmd, tokenize(rest), acc);
  if (FIELD_LIST_COMMANDS.has(cmd)) return readFieldList(cmd, tokenize(rest), acc);
  if (NO_FIELD_COMMANDS.has(cmd)) return;
  readUnknown(word, tokenize(rest), acc);
}

/* ── CQL (CrowdStrike NG-SIEM) ── */

const CQL_AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max', 'stdDev', 'percentile', 'selectLast', 'collect']);
const CQL_LIST_FUNCTIONS = new Set(['table', 'select', 'top', 'sort', 'groupBy', 'dedup', 'unique']);
const CQL_FIELD_ARG_FUNCTIONS = new Set(['parseJson', 'kvParse', 'parseCsv', 'parseTimestamp', 'findTimestamp', 'drop', 'default', 'lower', 'upper', 'replace', 'format', 'concat', 'parseXml']);
const CQL_NO_FIELD_FUNCTIONS = new Set(['head', 'tail', 'tail', 'limit', 'parseHexString', 'readFile']);
const CQL_KEYWORDS = new Set(['and', 'or', 'not', 'true', 'false', 'null', 'like', 'in']);
const CQL_IDENT = /[#@]?[A-Za-z_][\w.[\]:-]*/g;

function cqlField(acc: Acc, name: string): void {
  const n = cqlUnquote(name).trim();
  if (!n || n === '@rawstring' || n.startsWith('[')) return;
  if (!/^[#@]?[A-Za-z_*][\w.*[\]:-]*$/.test(n) && n !== '*') return;
  if (CQL_KEYWORDS.has(n)) return;
  acc.field(n);
}

/** Replace string literals with `""` so identifier scans never see their text. */
function maskCqlStrings(s: string): string {
  return s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
}

function cqlExprFields(rhs: string, acc: Acc): void {
  const masked = maskCqlStrings(rhs).replace(/\/(?:\\.|[^/\\])*\/[a-z]*/g, '//');
  for (const m of masked.matchAll(CQL_IDENT)) {
    const after = masked.slice((m.index ?? 0) + m[0].length).trimStart();
    if (after.startsWith('(') || /^=(?!=)/.test(after)) continue;
    if (/^\d/.test(m[0])) continue;
    cqlField(acc, m[0]);
  }
}

/** Read a function-call text (`sum(bytes, as=t)`, `[count(), avg(x)]`) for aggregate field args. */
function cqlAggregates(text: string, acc: Acc): void {
  const masked = maskCqlStrings(text);
  for (const m of masked.matchAll(/([A-Za-z_]\w*)\s*\(/g)) {
    if (!CQL_AGGREGATES.has(m[1])) continue;
    const open = (m.index ?? 0) + m[0].length - 1;
    let depth = 0;
    let end = open;
    for (; end < masked.length; end++) {
      if (masked[end] === '(') depth++;
      else if (masked[end] === ')' && --depth === 0) break;
    }
    const args = parseCqlArgs(text.slice(open + 1, end));
    const as = args.find(a => a.key === 'as');
    for (const a of args) {
      if (a.key === 'field' || (a.key === null && a === args[0])) cqlListFields(a.value, acc);
    }
    if (as) acc.local.add(cqlUnquote(as.value));
  }
}

function cqlListFields(value: string, acc: Acc): void {
  for (const f of parseCqlList(value)) cqlField(acc, f);
}

function cqlFilter(raw: string, acc: Acc): void {
  const t = raw.trim();
  if (/^(["']).*\1$/s.test(t)) return acc.term('term', cqlUnquote(t));
  if (/^\/[\s\S]*\/[a-z]*$/.test(t)) return acc.term('regex', t.slice(1, t.lastIndexOf('/')));
  // Regex comparisons: `field=/re/` — on @rawstring it is raw text, elsewhere it reads the field.
  let rest = t.replace(/([#@]?[A-Za-z_][\w.[\]:-]*)\s*!?=\s*(\/(?:\\.|[^/\\])*\/[a-z]*)/g, (_m, name: string, re: string) => {
    if (name === '@rawstring') acc.term('regex', re.slice(1, re.lastIndexOf('/')));
    else cqlField(acc, name);
    return ' ';
  });
  rest = maskCqlStrings(rest);
  for (const m of rest.matchAll(/([#@]?[A-Za-z_][\w.[\]:-]*)\s*(?:!=|<=|>=|=|<|>)/g)) cqlField(acc, m[1]);
  // A left side `@rawstring="x"` is raw text.
  for (const m of t.matchAll(/@rawstring\s*=\s*("(?:\\.|[^"\\])*")/g)) acc.term('term', cqlUnquote(m[1]));
  // Nested function calls such as `in(field=x, values=[..])` inside a filter.
  const call = /^([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/.exec(t);
  if (call) readCqlStage(call[1], call[2], t, acc);
}

function splitCaseBranches(body: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = '';
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (q) {
      cur += c;
      if (c === '\\') cur += body[++i] ?? '';
      else if (c === q) q = '';
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ';' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim()).filter(Boolean);
}

function readCqlStage(fn: string, args: string, raw: string, acc: Acc): void {
  if (fn === 'filter') return cqlFilter(args, acc);
  if (fn === 'assign') {
    const m = /^([#@]?[\w.[\]:-]+)\s*:=/.exec(raw);
    cqlExprFields(args, acc);
    cqlAggregates(args, acc);
    if (m) acc.local.add(m[1]);
    return;
  }
  if (fn === 'regexAssign') {
    const t = raw.trim();
    const named = /^([#@]?[\w.[\]:-]+)\s*=\s*(\/[\s\S]*\/[a-z]*)$/.exec(t);
    const lit = named ? named[2] : t;
    if (!named || named[1] === '@rawstring') acc.term('regex', lit.slice(1, lit.lastIndexOf('/')));
    else cqlField(acc, named[1]);
    for (const g of regexGroupNames(lit)) acc.local.add(g);
    return;
  }
  if (fn === 'case') {
    for (const branch of splitCaseBranches(args)) {
      for (const st of tokenizeCql(branch)) readCqlStage(st.fn, st.args, st.raw, acc);
    }
    return;
  }
  const a = parseCqlArgs(args);
  const keyed = (k: string) => a.find(x => x.key === k)?.value;
  const first = a.find(x => x.key === null)?.value;
  if (fn === 'in') {
    const f = keyed('field') ?? first;
    if (f !== undefined) cqlField(acc, f);
    return;
  }
  if (fn === 'rename') {
    const f = keyed('field') ?? first;
    if (f !== undefined) cqlField(acc, f);
    const as = keyed('as');
    if (as !== undefined) acc.local.add(cqlUnquote(as));
    return;
  }
  if (CQL_AGGREGATES.has(fn)) return cqlAggregates(raw, acc);
  if (CQL_LIST_FUNCTIONS.has(fn)) {
    const list = keyed('field') ?? keyed('fields') ?? first;
    if (list !== undefined) cqlListFields(list, acc);
    const f = keyed('function');
    if (f !== undefined) cqlAggregates(f, acc);
    const as = keyed('as');
    if (as !== undefined) acc.local.add(cqlUnquote(as));
    return;
  }
  if (fn === 'regex') {
    const f = keyed('field');
    const pat = first !== undefined ? cqlUnquote(first) : '';
    if (f === undefined || cqlUnquote(f) === '@rawstring') acc.term('regex', pat);
    else cqlField(acc, f);
    for (const g of regexGroupNames(pat)) acc.local.add(g);
    return;
  }
  if (CQL_FIELD_ARG_FUNCTIONS.has(fn)) {
    const f = keyed('field');
    if (f !== undefined) cqlField(acc, f);
    return;
  }
  if (CQL_NO_FIELD_FUNCTIONS.has(fn)) return;
  acc.unknown.add(fn);
}

/** The event fields and raw text a CrowdStrike Query Language query reads. */
export function cqlReferences(cql: string): UsageRefs {
  const acc = new Acc();
  for (const st of tokenizeCql(String(cql ?? ''))) readCqlStage(st.fn, st.args, st.raw, acc);
  return acc.result();
}

/** The event fields, raw text, tags, eventtypes and data models an SPL query reads. */
export function splReferences(spl: string, macros?: UsageMacro[]): UsageRefs {
  const acc = new Acc();
  const expanded = expandMacros(String(spl ?? ''), macros ?? [], acc);
  const { outer, subs } = extractSubsearches(expanded);
  // Each subsearch is its own query: recurse (its macros are already expanded) and merge.
  for (const sub of subs) acc.merge(splReferences(sub, macros));
  // A query that starts with `|` begins with a generating command (empty first segment), not a base search.
  splitPipes(outer).forEach((seg, k) => readSegment(seg, k === 0, acc));
  return acc.result();
}
