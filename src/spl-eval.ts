// Spec 301: Splunk SPL `eval` expressions — one AST, two backends.
//   parseSplEval      SPL text → AST (or { manual } with the reason)
//   translateSplEval  AST → a Cribl jsExpression (safe: no assignment, =>, ?., ??, function, isNaN)
//   evaluateSplEval   AST → value, an interpreter (no new Function / eval: the app iframe's CSP)
// Both backends implement the same semantics, and the tests run both on the same vectors.
//
// SPL null is JavaScript `undefined` here (an absent field). A missing field is null; `.` and every
// string function return null for a null argument; `if`/`case` treat a null condition as false.
// Pure: imports the TA core's PCRE→JS regex conversion only.
import { pcreToJs } from './splunk-ta';

export type SplValue = string | number | boolean | SplValue[] | undefined;
export type SplAst =
  | { t: 'str'; v: string }
  | { t: 'num'; v: number }
  | { t: 'field'; name: string }
  | { t: 'call'; name: string; args: SplAst[] }
  | { t: 'bin'; op: string; l: SplAst; r: SplAst }
  | { t: 'not'; x: SplAst }
  | { t: 'neg'; x: SplAst };
export type SplManual = { manual: string };

/** Longest translated expression we emit; anything longer is left to finish by hand. */
export const SPL_MAX_JS = 8000;

/* ── tokenizer ── */

type Tok = { k: 'str' | 'num' | 'id' | 'qid' | 'op' | 'eof'; v: string };
const OPS = ['==', '!=', '<=', '>=', '(', ')', ',', '.', '+', '-', '*', '/', '%', '=', '<', '>'];

function tokenize(src: string): Tok[] | SplManual {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"') {
      let v = '';
      i++;
      for (;;) {
        if (i >= src.length) return { manual: 'unterminated string' };
        const ch = src[i];
        if (ch === '\\' && (src[i + 1] === '"' || src[i + 1] === '\\')) { v += src[i + 1]; i += 2; continue; }
        if (ch === '"') { i++; break; }
        v += ch;
        i++;
      }
      out.push({ k: 'str', v });
      continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) return { manual: 'unterminated quoted field name' };
      out.push({ k: 'qid', v: src.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    const num = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(src.slice(i));
    if (num && !/[A-Za-z_]/.test(src[i + num[0].length] ?? '')) { out.push({ k: 'num', v: num[0] }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][\w]*/.exec(src.slice(i));
    if (id) { out.push({ k: 'id', v: id[0] }); i += id[0].length; continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) { out.push({ k: 'op', v: op }); i += op.length; continue; }
    return { manual: `unexpected character ${c}` };
  }
  out.push({ k: 'eof', v: '' });
  return out;
}

/* ── parser (precedence climbing) ── */

const KW = (t: Tok, w: string) => t.k === 'id' && t.v.toUpperCase() === w;

class Parser {
  private i = 0;
  private toks: Tok[];
  constructor(toks: Tok[]) { this.toks = toks; }
  private peek() { return this.toks[this.i]; }
  private next() { return this.toks[this.i++]; }
  private isOp(v: string) { const t = this.peek(); return t.k === 'op' && t.v === v; }
  private expect(v: string) { const t = this.next(); if (t.k !== 'op' || t.v !== v) throw new Error(`expected ${v}`); }
  parse(): SplAst {
    const e = this.or();
    if (this.peek().k !== 'eof') throw new Error(`unexpected ${this.peek().v}`);
    return e;
  }
  private or(): SplAst { let l = this.xor(); while (KW(this.peek(), 'OR')) { this.next(); l = { t: 'bin', op: 'OR', l, r: this.xor() }; } return l; }
  private xor(): SplAst { let l = this.and(); while (KW(this.peek(), 'XOR')) { this.next(); l = { t: 'bin', op: 'XOR', l, r: this.and() }; } return l; }
  private and(): SplAst { let l = this.not(); while (KW(this.peek(), 'AND')) { this.next(); l = { t: 'bin', op: 'AND', l, r: this.not() }; } return l; }
  private not(): SplAst { if (KW(this.peek(), 'NOT')) { this.next(); return { t: 'not', x: this.not() }; } return this.cmp(); }
  private cmp(): SplAst {
    const l = this.add();
    const t = this.peek();
    if (t.k === 'op' && ['=', '==', '!=', '<', '>', '<=', '>='].includes(t.v)) { this.next(); return { t: 'bin', op: t.v === '=' ? '==' : t.v, l, r: this.add() }; }
    if (KW(t, 'LIKE')) { this.next(); return { t: 'call', name: 'like', args: [l, this.add()] }; }
    // Infix `field IN (v1, v2, …)`: the same as in(field, v1, v2, …).
    if (KW(t, 'IN')) {
      this.next();
      this.expect('(');
      const vals: SplAst[] = [];
      if (!this.isOp(')')) { for (;;) { vals.push(this.add()); if (this.isOp(',')) { this.next(); continue; } break; } }
      this.expect(')');
      return { t: 'call', name: 'in', args: [l, ...vals] };
    }
    return l;
  }
  private add(): SplAst {
    let l = this.mul();
    for (;;) {
      const t = this.peek();
      if (t.k === 'op' && ['+', '-', '.'].includes(t.v)) { this.next(); l = { t: 'bin', op: t.v, l, r: this.mul() }; } else return l;
    }
  }
  private mul(): SplAst {
    let l = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.k === 'op' && ['*', '/', '%'].includes(t.v)) { this.next(); l = { t: 'bin', op: t.v, l, r: this.unary() }; } else return l;
    }
  }
  private unary(): SplAst {
    if (this.isOp('-')) {
      this.next();
      const x = this.unary();
      return x.t === 'num' ? { t: 'num', v: -x.v } : { t: 'neg', x };
    }
    return this.primary();
  }
  private primary(): SplAst {
    const t = this.next();
    if (t.k === 'str') return { t: 'str', v: t.v };
    if (t.k === 'num') return { t: 'num', v: Number(t.v) };
    if (t.k === 'qid') return { t: 'field', name: t.v };
    if (t.k === 'op' && t.v === '(') { const e = this.or(); this.expect(')'); return e; }
    if (t.k === 'id') {
      if (this.isOp('(')) {
        this.next();
        const args: SplAst[] = [];
        if (!this.isOp(')')) { for (;;) { args.push(this.or()); if (this.isOp(',')) { this.next(); continue; } break; } }
        this.expect(')');
        return { t: 'call', name: t.v.toLowerCase(), args };
      }
      return { t: 'field', name: t.v };
    }
    throw new Error(t.k === 'eof' ? 'unexpected end' : `unexpected ${t.v}`);
  }
}

/* ── validation: which functions, with which literal arguments ── */

const lit = (a: SplAst | undefined): a is { t: 'str'; v: string } | { t: 'num'; v: number } => !!a && (a.t === 'str' || a.t === 'num');
const isInt = (a: SplAst | undefined) => !!a && a.t === 'num' && Number.isInteger(a.v);
const ARITY: Record<string, [number, number]> = {
  if: [3, 3], case: [2, 64], coalesce: [1, 64], isnull: [1, 1], isnotnull: [1, 1], null: [0, 0], true: [0, 0], false: [0, 0],
  lower: [1, 1], upper: [1, 1], len: [1, 1], substr: [2, 3], replace: [3, 3], trim: [1, 2], ltrim: [1, 2], rtrim: [1, 2],
  split: [2, 2], mvindex: [2, 3], mvcount: [1, 1], mvjoin: [2, 2], mvappend: [1, 64], tonumber: [1, 2], tostring: [1, 1],
  round: [1, 2], abs: [1, 1], floor: [1, 1], ceiling: [1, 1], ceil: [1, 1], pow: [2, 2], match: [2, 2], in: [2, 64], like: [2, 2], cidrmatch: [2, 2],
};
const IPV4_CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

function validate(a: SplAst): string | null {
  if (a.t === 'bin') return validate(a.l) ?? validate(a.r);
  if (a.t === 'not' || a.t === 'neg') return validate(a.x);
  if (a.t !== 'call') return null;
  const ar = ARITY[a.name];
  if (!ar) return `function ${a.name}() is not translated`;
  if (a.args.length < ar[0] || a.args.length > ar[1]) return `${a.name}() with ${a.args.length} arguments is not translated`;
  if (a.name === 'case' && a.args.length % 2) return 'case() needs condition/value pairs';
  const s = (i: number) => a.args[i]?.t === 'str';
  switch (a.name) {
    case 'replace': if (!s(1) || !s(2)) return 'replace() needs a literal regex and replacement'; if (!rx(a.args[1] as { v: string })) return 'replace() regex is not JavaScript-compatible'; break;
    case 'match': if (!s(1)) return 'match() needs a literal regex'; if (!rx(a.args[1] as { v: string })) return 'match() regex is not JavaScript-compatible'; break;
    case 'like': if (!s(1)) return 'like() needs a literal pattern'; break;
    case 'trim': case 'ltrim': case 'rtrim': if (a.args.length === 2 && !s(1)) return `${a.name}() needs a literal character list`; break;
    case 'substr': if (!isInt(a.args[1]) || (a.args.length === 3 && !isInt(a.args[2]))) return 'substr() needs literal integer positions'; break;
    case 'mvindex': if (!isInt(a.args[1]) || (a.args.length === 3 && !isInt(a.args[2]))) return 'mvindex() needs literal integer positions'; break;
    case 'round': if (a.args.length === 2 && !(isInt(a.args[1]) && (a.args[1] as { v: number }).v >= 0)) return 'round() needs a literal, non-negative number of digits'; break;
    case 'tonumber': if (a.args.length === 2 && !(isInt(a.args[1]) && (a.args[1] as { v: number }).v >= 2 && (a.args[1] as { v: number }).v <= 36)) return 'tonumber() needs a literal base 2..36'; break;
    case 'in': if (!a.args.slice(1).every(lit)) return 'in() needs literal values'; break;
    case 'cidrmatch': {
      const c = a.args[0];
      if (c.t !== 'str') return 'cidrmatch() with a field CIDR is not translated';
      const m = IPV4_CIDR.exec(c.v);
      if (!m || m.slice(1, 5).some((o) => Number(o) > 255) || Number(m[5]) > 32) return 'cidrmatch() only translates a literal IPv4 CIDR';
      break;
    }
    default: break;
  }
  for (const x of a.args) { const e = validate(x); if (e) return e; }
  return null;
}
const rx = (a: { v: string }) => { const r = pcreToJs(a.v); return 'unsupported' in r ? null : r; };

/** SPL text → AST, or { manual } with the reason (the caller keeps the SPL text). */
export function parseSplEval(expr: string): SplAst | SplManual {
  const toks = tokenize(String(expr ?? ''));
  if (!Array.isArray(toks)) return toks;
  let ast: SplAst;
  try { ast = new Parser(toks).parse(); } catch (e) { return { manual: `could not parse: ${(e as Error).message}` }; }
  const why = validate(ast);
  return why ? { manual: why } : ast;
}

/* ── shared helpers ── */

const isNumV = (v: SplValue) => typeof v === 'number' ? Number.isFinite(v) : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
const likeRe = (p: string) => `^${p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.')}$`;
const trimClass = (chars: string | undefined) => (chars === undefined ? '\\s' : chars.replace(/[\]\\^-]/g, '\\$&').replace(/\//g, '\\/'));
const splRep = (rep: string) => rep.replace(/\$/g, '$$$$').replace(/\\(\d)/g, '$$$1');
function cidrParts(cidr: string) {
  const m = IPV4_CIDR.exec(cidr)!;
  const bits = Number(m[5]);
  const base = ((Number(m[1]) * 256 + Number(m[2])) * 256 + Number(m[3])) * 256 + Number(m[4]);
  const div = Math.pow(2, 32 - bits);
  return { div, want: Math.floor(base / div) };
}
const RESERVED = new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'enum', 'await', 'implements', 'package', 'protected', 'interface', 'private', 'public',
  'undefined', 'NaN', 'Infinity', 'Number', 'String', 'Math', 'Boolean', 'Array', 'Object', 'JSON', 'Date', 'RegExp', 'C', '__e']);
/** A field reference in a Cribl jsExpression: bare when it is a plain, non-reserved identifier. */
export function splFieldRef(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) && !RESERVED.has(name) ? name : `__e['${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`;
}

/* ── backend 1: Cribl jsExpression ── */

const q = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;
// `@` is written \x40: the app's expression check refuses a bare @ anywhere outside a string.
const reLit = (src: string, flags: string) => `/${src.replace(/(^|[^\\])\//g, '$1\\/').replace(/@/g, '\\x40')}/${flags}`;
const NUM = (x: string) => `(String(${x}).trim() !== '' && Number.isFinite(Number(${x})))`;
const isLitNode = (a: SplAst) => a.t === 'str' || a.t === 'num';
/** `X === undefined` unless X is a literal (never null). */
const nullOf = (a: SplAst, x: string) => (isLitNode(a) ? 'false' : `${x} === undefined`);

function js(a: SplAst): string {
  switch (a.t) {
    case 'str': return q(a.v);
    case 'num': return String(a.v);
    case 'field': return splFieldRef(a.name);
    case 'not': return `!(${js(a.x)})`;
    case 'neg': { const x = js(a.x); return `(${NUM(x)} ? -Number(${x}) : undefined)`; }
    case 'bin': {
      const L = js(a.l), R = js(a.r);
      const anyNull = [nullOf(a.l, L), nullOf(a.r, R)].filter((s) => s !== 'false').join(' || ') || 'false';
      const guard = (body: string) => (anyNull === 'false' ? body : `(${anyNull} ? undefined : ${body})`);
      switch (a.op) {
        case 'AND': return `(!!(${L}) && !!(${R}))`;
        case 'OR': return `(!!(${L}) || !!(${R}))`;
        case 'XOR': return `(!!(${L}) !== !!(${R}))`;
        case '.': return guard(`String(${L}) + String(${R})`);
        case '+': return guard(`(${NUM(L)} && ${NUM(R)} ? Number(${L}) + Number(${R}) : String(${L}) + String(${R}))`);
        case '-': case '*': return `(${NUM(L)} && ${NUM(R)} ? Number(${L}) ${a.op} Number(${R}) : undefined)`;
        // Division as a * b^-1: two `/` in one expression read as a regex literal to the app's check.
        case '/': return `(${NUM(L)} && ${NUM(R)} && Number(${R}) !== 0 ? Number(${L}) * Math.pow(Number(${R}), -1) : undefined)`;
        case '%': return `(${NUM(L)} && ${NUM(R)} && Number(${R}) !== 0 ? Number(${L}) % Number(${R}) : undefined)`;
        default: {
          const op = a.op === '==' ? '===' : a.op === '!=' ? '!==' : a.op;
          return guard(`(${NUM(L)} && ${NUM(R)} ? Number(${L}) ${op} Number(${R}) : String(${L}) ${op} String(${R}))`);
        }
      }
    }
    case 'call': return jsCall(a.name, a.args);
  }
}

function jsCall(name: string, args: SplAst[]): string {
  const A = args.map(js);
  const x = A[0];
  const n0 = args[0] ? nullOf(args[0], x) : 'false';
  const g = (body: string) => (n0 === 'false' ? body : `(${n0} ? undefined : ${body})`);
  const s = (i: number) => (args[i] as { v: string }).v;
  const nv = (i: number) => (args[i] as { v: number }).v;
  switch (name) {
    case 'if': return `((${A[0]}) ? ${A[1]} : ${A[2]})`;
    case 'case': {
      let out = 'undefined';
      for (let i = args.length - 2; i >= 0; i -= 2) out = `((${A[i]}) ? ${A[i + 1]} : ${out})`;
      return out;
    }
    case 'coalesce': {
      let out = A[A.length - 1];
      for (let i = A.length - 2; i >= 0; i--) out = `(${A[i]} !== undefined ? ${A[i]} : ${out})`;
      return out;
    }
    case 'isnull': return `(${x} === undefined)`;
    case 'isnotnull': return `(${x} !== undefined)`;
    case 'null': return 'undefined';
    case 'true': return 'true';
    case 'false': return 'false';
    case 'lower': return g(`String(${x}).toLowerCase()`);
    case 'upper': return g(`String(${x}).toUpperCase()`);
    case 'len': return g(`String(${x}).length`);
    case 'substr': {
      const st = nv(1);
      const len = args.length === 3 ? nv(2) : null;
      const from = st > 0 ? `.slice(${st - 1}${len !== null ? `, ${st - 1 + len}` : ''})` : st < 0 ? `.slice(${st})${len !== null ? `.slice(0, ${len})` : ''}` : `.slice(0${len !== null ? `, ${len}` : ''})`;
      return g(`String(${x})${from}`);
    }
    case 'replace': { const r = rx({ v: s(1) })!; return g(`String(${x}).replace(${reLit(r.source, `g${r.flags}`)}, ${q(splRep(s(2)))})`); }
    case 'trim': case 'ltrim': case 'rtrim': {
      const c = trimClass(args.length === 2 ? s(1) : undefined);
      const re = name === 'trim' ? `/^[${c}]+|[${c}]+$/g` : name === 'ltrim' ? `/^[${c}]+/` : `/[${c}]+$/`;
      return g(`String(${x}).replace(${re}, '')`);
    }
    case 'split': return g(`String(${x}).split(${args[1].t === 'str' ? q(s(1)) : `String(${A[1]})`})`);
    case 'mvindex': {
      const st = nv(1);
      const arr = `[].concat(${x})`;
      if (args.length === 2) return g(st >= 0 ? `${arr}[${st}]` : `${arr}.slice(${st})[0]`);
      const en = nv(2);
      const end = en === -1 ? '' : `, ${en < 0 ? en + 1 : en + 1}`;
      return g(`(${arr}.slice(${st}${end}).length ? ${arr}.slice(${st}${end}) : undefined)`);
    }
    case 'mvcount': return g(`[].concat(${x}).length`);
    case 'mvjoin': return g(`[].concat(${x}).join(${args[1].t === 'str' ? q(s(1)) : `String(${A[1]})`})`);
    case 'mvappend': {
      const nulls = args.map((a, i) => nullOf(a, A[i]));
      const parts = args.map((_a, i) => (nulls[i] === 'false' ? A[i] : `(${A[i]} === undefined ? [] : ${A[i]})`));
      const allNull = nulls.every((nn) => nn !== 'false') ? nulls.join(' && ') : 'false';
      return allNull === 'false' ? `[].concat(${parts.join(', ')})` : `(${allNull} ? undefined : [].concat(${parts.join(', ')}))`;
    }
    case 'tonumber': {
      if (args.length === 1 || nv(1) === 10) return `(${NUM(x)} ? Number(${x}) : undefined)`;
      const b = nv(1);
      const digits = '0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, b);
      const cls = b <= 10 ? `0-${digits[b - 1]}` : `0-9a-${digits[b - 1]}`;
      return g(`(/^[${cls}]+$/i.test(String(${x})) ? Number.parseInt(String(${x}), ${b}) : undefined)`);
    }
    case 'tostring': return g(`String(${x})`);
    case 'round': {
      const d = args.length === 2 ? nv(1) : 0;
      return d === 0 ? `(${NUM(x)} ? Math.round(Number(${x})) : undefined)` : `(${NUM(x)} ? Number(Math.round(Number(${x}) * ${Math.pow(10, d)}) + 'e-${d}') : undefined)`;
    }
    case 'abs': return `(${NUM(x)} ? Math.abs(Number(${x})) : undefined)`;
    case 'floor': return `(${NUM(x)} ? Math.floor(Number(${x})) : undefined)`;
    case 'ceiling': case 'ceil': return `(${NUM(x)} ? Math.ceil(Number(${x})) : undefined)`;
    case 'pow': return `(${NUM(x)} && ${NUM(A[1])} ? Math.pow(Number(${x}), Number(${A[1]})) : undefined)`;
    case 'match': { const r = rx({ v: s(1) })!; return g(`${reLit(r.source, r.flags)}.test(String(${x}))`); }
    case 'like': return g(`${reLit(likeRe(s(1)), 's')}.test(String(${x}))`);
    case 'in': return g(`[${args.slice(1).map((a) => q(String((a as { v: string | number }).v))).join(', ')}].indexOf(String(${x})) >= 0`);
    case 'cidrmatch': {
      const { div, want } = cidrParts(s(0));
      const ip = A[1];
      const o = (i: number) => `Number(String(${ip}).split('.')[${i}])`;
      return `(/^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$/.test(String(${ip})) ? Math.floor((((${o(0)} * 256 + ${o(1)}) * 256 + ${o(2)}) * 256 + ${o(3)}) / ${div}) === ${want} : false)`;
    }
    default: throw new Error(`unhandled ${name}`);
  }
}

/** SPL → Cribl jsExpression, or { manual } with the reason. */
export function translateSplEval(expr: string): { js: string } | SplManual {
  const ast = parseSplEval(expr);
  if ('manual' in ast) return ast;
  let out: string;
  try { out = js(ast); } catch (e) { return { manual: (e as Error).message }; }
  if (out.length > SPL_MAX_JS) return { manual: 'too complex to translate safely' };
  return { js: out };
}

/* ── backend 2: interpreter ── */

const str = (v: SplValue) => (Array.isArray(v) ? v.map((x) => String(x)).join(',') : String(v));
const num = (v: SplValue) => Number(Array.isArray(v) ? v.join(',') : v);
const truthy = (v: SplValue) => !!v;

function ev(a: SplAst, e: Record<string, unknown>): SplValue {
  switch (a.t) {
    case 'str': return a.v;
    case 'num': return a.v;
    case 'field': { const v = e[a.name]; return v === undefined || v === null ? undefined : (v as SplValue); }
    case 'not': return !truthy(ev(a.x, e));
    case 'neg': { const x = ev(a.x, e); return isNumV(x) ? -num(x) : undefined; }
    case 'bin': {
      if (a.op === 'AND') return truthy(ev(a.l, e)) && truthy(ev(a.r, e));
      if (a.op === 'OR') return truthy(ev(a.l, e)) || truthy(ev(a.r, e));
      if (a.op === 'XOR') return truthy(ev(a.l, e)) !== truthy(ev(a.r, e));
      const L = ev(a.l, e), R = ev(a.r, e);
      const both = isNumV(L) && isNumV(R);
      switch (a.op) {
        case '.': return L === undefined || R === undefined ? undefined : str(L) + str(R);
        case '+': return L === undefined || R === undefined ? undefined : both ? num(L) + num(R) : str(L) + str(R);
        case '-': return both ? num(L) - num(R) : undefined;
        case '*': return both ? num(L) * num(R) : undefined;
        case '/': return both && num(R) !== 0 ? num(L) * Math.pow(num(R), -1) : undefined;
        case '%': return both && num(R) !== 0 ? num(L) % num(R) : undefined;
        default: {
          if (L === undefined || R === undefined) return undefined;
          const [x, y]: [number | string, number | string] = both ? [num(L), num(R)] : [str(L), str(R)];
          switch (a.op) {
            case '==': return x === y;
            case '!=': return x !== y;
            case '<': return x < y;
            case '>': return x > y;
            case '<=': return x <= y;
            default: return x >= y;
          }
        }
      }
    }
    case 'call': return evCall(a.name, a.args, e);
  }
}

function evCall(name: string, args: SplAst[], e: Record<string, unknown>): SplValue {
  const v = (i: number) => ev(args[i], e);
  const s = (i: number) => (args[i] as { v: string }).v;
  const nv = (i: number) => (args[i] as { v: number }).v;
  const x = () => v(0);
  const g = (f: (x: SplValue) => SplValue) => { const a = x(); return a === undefined ? undefined : f(a); };
  switch (name) {
    case 'if': return truthy(v(0)) ? v(1) : v(2);
    case 'case': for (let i = 0; i < args.length; i += 2) if (truthy(v(i))) return v(i + 1); return undefined;
    case 'coalesce': for (let i = 0; i < args.length; i++) { const a = v(i); if (a !== undefined) return a; } return undefined;
    case 'isnull': return x() === undefined;
    case 'isnotnull': return x() !== undefined;
    case 'null': return undefined;
    case 'true': return true;
    case 'false': return false;
    case 'lower': return g((a) => str(a).toLowerCase());
    case 'upper': return g((a) => str(a).toUpperCase());
    case 'len': return g((a) => str(a).length);
    case 'substr': return g((a) => {
      const t = str(a), st = nv(1), len = args.length === 3 ? nv(2) : null;
      if (st > 0) return len !== null ? t.slice(st - 1, st - 1 + len) : t.slice(st - 1);
      if (st < 0) return len !== null ? t.slice(st).slice(0, len) : t.slice(st);
      return len !== null ? t.slice(0, len) : t.slice(0);
    });
    case 'replace': { const r = rx({ v: s(1) })!; return g((a) => str(a).replace(new RegExp(r.source, `g${r.flags}`), splRep(s(2)))); }
    case 'trim': case 'ltrim': case 'rtrim': {
      const c = trimClass(args.length === 2 ? s(1) : undefined).replace(/\\\//g, '/');
      const re = name === 'trim' ? new RegExp(`^[${c}]+|[${c}]+$`, 'g') : name === 'ltrim' ? new RegExp(`^[${c}]+`) : new RegExp(`[${c}]+$`);
      return g((a) => str(a).replace(re, ''));
    }
    case 'split': return g((a) => str(a).split(args[1].t === 'str' ? s(1) : str(v(1))));
    case 'mvindex': return g((a) => {
      const arr = ([] as SplValue[]).concat(a);
      const st = nv(1);
      if (args.length === 2) return st >= 0 ? arr[st] : arr.slice(st)[0];
      const en = nv(2);
      const out = en === -1 ? arr.slice(st) : arr.slice(st, en + 1);
      return out.length ? out : undefined;
    });
    case 'mvcount': return g((a) => ([] as SplValue[]).concat(a).length);
    case 'mvjoin': return g((a) => ([] as SplValue[]).concat(a).map((y) => String(y)).join(args[1].t === 'str' ? s(1) : str(v(1))));
    case 'mvappend': {
      const vals = args.map((_a, i) => v(i));
      if (vals.every((y) => y === undefined)) return undefined;
      return ([] as SplValue[]).concat(...vals.map((y) => (y === undefined ? [] : y)));
    }
    case 'tonumber': {
      const a = x();
      if (args.length === 1 || nv(1) === 10) return isNumV(a) ? num(a) : undefined;
      if (a === undefined) return undefined;
      const b = nv(1);
      const digits = '0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, b);
      const cls = b <= 10 ? `0-${digits[b - 1]}` : `0-9a-${digits[b - 1]}`;
      return new RegExp(`^[${cls}]+$`, 'i').test(str(a)) ? Number.parseInt(str(a), b) : undefined;
    }
    case 'tostring': return g((a) => str(a));
    case 'round': {
      const a = x();
      const d = args.length === 2 ? nv(1) : 0;
      if (!isNumV(a)) return undefined;
      return d === 0 ? Math.round(num(a)) : Number(`${Math.round(num(a) * Math.pow(10, d))}e-${d}`);
    }
    case 'abs': { const a = x(); return isNumV(a) ? Math.abs(num(a)) : undefined; }
    case 'floor': { const a = x(); return isNumV(a) ? Math.floor(num(a)) : undefined; }
    case 'ceiling': case 'ceil': { const a = x(); return isNumV(a) ? Math.ceil(num(a)) : undefined; }
    case 'pow': { const a = x(), b = v(1); return isNumV(a) && isNumV(b) ? Math.pow(num(a), num(b)) : undefined; }
    case 'match': { const r = rx({ v: s(1) })!; return g((a) => new RegExp(r.source, r.flags).test(str(a))); }
    case 'like': return g((a) => new RegExp(likeRe(s(1)), 's').test(str(a)));
    case 'in': return g((a) => args.slice(1).map((y) => String((y as { v: string | number }).v)).indexOf(str(a)) >= 0);
    case 'cidrmatch': {
      const { div, want } = cidrParts(s(0));
      const ip = str(v(1));
      if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return false;
      const o = ip.split('.').map(Number);
      return Math.floor((((o[0] * 256 + o[1]) * 256 + o[2]) * 256 + o[3]) / div) === want;
    }
    default: throw new Error(`unhandled ${name}`);
  }
}

/** Evaluate an SPL expression against one event (field → value). Unsupported SPL → undefined. */
export function evaluateSplEval(expr: string, event: Record<string, unknown>): SplValue {
  const ast = parseSplEval(expr);
  if ('manual' in ast) return undefined;
  return evaluateSplAst(ast, event);
}

/** Evaluate an already-parsed AST (taContractFull parses each EVAL once). */
export function evaluateSplAst(ast: SplAst, event: Record<string, unknown>): SplValue {
  try { return ev(ast, event); } catch { return undefined; }
}
