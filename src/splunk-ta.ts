// Splunk TA reader: a pure, browser-safe .conf parser and app inventory.
// No AI, network, node:* or bundled-data imports — TA content must never leave the browser.

import { contractAgreement, type DestinationContract } from './destination-contract';

export type TaFile = { path: string; text: string };

export type ConfStanza = { name: string; keys: Record<string, string>; line: number };
export type ConfDoc = {
  stanzas: ConfStanza[];
  warnings: { line: number; text: string }[];
};

export type TaLayer = 'default' | 'local';
export type TaConfName = 'props' | 'transforms' | 'eventtypes' | 'tags' | 'app';
export type TaFileRole = TaConfName | 'lookup';

export type TaInventoryFile = {
  path: string;
  role: TaFileRole;
  layer: TaLayer | null;
  overriddenBy?: string;
};

export type TaMergedStanza = {
  name: string;
  keys: Record<string, string>;
  layers: Record<string, TaLayer>;
};

export type TaInventory = {
  app: { id: string | null; label: string | null; version: string | null } | null;
  sourcetypes: string[];
  files: TaInventoryFile[];
  ignored: string[];
  lookups: string[];
  missingLookups: string[];
  /** Literal `[source::…]` values, sorted. */
  sources: string[];
  warnings: { path?: string; line?: number; text: string }[];
  /** Merged (default then local) stanzas per conf file, key by key, with each key's layer. */
  conf: Record<TaConfName, TaMergedStanza[]>;
};

const CONF_NAMES: TaConfName[] = ['props', 'transforms', 'eventtypes', 'tags', 'app'];

export function parseConf(text: string): ConfDoc {
  const doc: ConfDoc = { stanzas: [], warnings: [] };
  try {
    const byName = new Map<string, ConfStanza>();
    let cur: ConfStanza | null = null;
    const enter = (name: string, line: number): ConfStanza => {
      let s = byName.get(name);
      if (!s) {
        s = { name, keys: {}, line };
        byName.set(name, s);
        doc.stanzas.push(s);
      }
      return s;
    };
    const lines = String(text ?? '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const raw = lines[i].replace(/\r$/, '');
      const t = raw.trim();
      if (!t || t.startsWith('#')) continue;
      const sm = /^\[([^\]]*)\]$/.exec(t);
      if (sm) {
        cur = enter(sm[1].trim(), lineNo);
        continue;
      }
      const eq = raw.indexOf('=');
      if (eq <= 0 || !raw.slice(0, eq).trim()) {
        doc.warnings.push({ line: lineNo, text: `Unreadable line: ${t.slice(0, 80)}` });
        continue;
      }
      const key = raw.slice(0, eq).trim();
      let value = raw.slice(eq + 1).replace(/\s+$/, '');
      while (value.endsWith('\\') && i + 1 < lines.length) {
        i++;
        value = value.slice(0, -1) + '\n' + lines[i].replace(/\r$/, '').replace(/\s+$/, '');
      }
      if (value.endsWith('\\')) value = value.slice(0, -1);
      if (!cur) cur = enter('default', lineNo);
      cur.keys[key] = value.trim();
    }
  } catch (e) {
    doc.warnings.push({ line: 0, text: `Unreadable file: ${String((e as Error)?.message || e)}` });
  }
  return doc;
}

/** Split a TRANSFORMS-* / REPORT-* value into trimmed transform names. */
export function splitTransformList(value: string): string[] {
  return String(value ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function normPath(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

const IGNORED_RE = /(^|\/)(bin|appserver|static)\//i;
const IGNORED_EXT_RE = /\.(py|js|xml|html|spec)$/i;

function isIgnoredPath(p: string): boolean {
  if (IGNORED_RE.test(p)) return true;
  if (/^(default|local)\/data\//i.test(p)) return true;
  if (/(^|\/)README[^/]*$/i.test(p)) return true;
  return IGNORED_EXT_RE.test(p);
}

function confOf(p: string): { name: TaConfName; layer: TaLayer } | null {
  const m = /^(default|local)\/(props|transforms|eventtypes|tags|app)\.conf$/i.exec(p);
  return m ? { name: m[2].toLowerCase() as TaConfName, layer: m[1].toLowerCase() as TaLayer } : null;
}

/** True when readTa reads this path (a known .conf in default/ or local/, or a lookups/*.csv). */
export function isTaPathRead(path: string): boolean {
  const p = normPath(path);
  if (isIgnoredPath(p)) return false;
  if (confOf(p)) return true;
  return /^lookups\/[^/]+\.csv$/i.test(p);
}

export function readTa(files: TaFile[]): TaInventory {
  const inv: TaInventory = {
    app: null,
    sourcetypes: [],
    files: [],
    ignored: [],
    lookups: [],
    missingLookups: [],
    sources: [],
    warnings: [],
    conf: { props: [], transforms: [], eventtypes: [], tags: [], app: [] },
  };
  const docs = new Map<string, ConfDoc>(); // `${layer}/${name}`
  const paths = new Set<string>();

  for (const f of files || []) {
    const p = normPath(f?.path);
    if (!p) continue;
    if (!isTaPathRead(p)) {
      inv.ignored.push(p);
      continue;
    }
    const c = confOf(p);
    if (c) {
      const doc = parseConf(f.text);
      docs.set(`${c.layer}/${c.name}`, doc);
      for (const w of doc.warnings) inv.warnings.push({ path: p, line: w.line, text: w.text });
      inv.files.push({ path: p, role: c.name, layer: c.layer });
    } else {
      paths.add(p);
      inv.lookups.push(p);
      inv.files.push({ path: p, role: 'lookup', layer: null });
    }
  }
  inv.ignored.sort();
  inv.lookups.sort();

  for (const name of CONF_NAMES) {
    const merged = new Map<string, TaMergedStanza>();
    for (const layer of ['default', 'local'] as TaLayer[]) {
      const doc = docs.get(`${layer}/${name}`);
      if (!doc) continue;
      for (const s of doc.stanzas) {
        let m = merged.get(s.name);
        if (!m) {
          m = { name: s.name, keys: {}, layers: {} };
          merged.set(s.name, m);
        }
        for (const [k, v] of Object.entries(s.keys)) {
          if (layer === 'local' && k in m.keys && m.layers[k] === 'default') {
            const d = inv.files.find(x => x.role === name && x.layer === 'default');
            const l = inv.files.find(x => x.role === name && x.layer === 'local');
            if (d && l) d.overriddenBy = l.path;
          }
          m.keys[k] = v;
          m.layers[k] = layer;
        }
      }
    }
    inv.conf[name] = [...merged.values()];
  }

  // app.conf
  const appStanza = (n: string) => inv.conf.app.find(s => s.name === n);
  if (inv.conf.app.length) {
    inv.app = {
      version: appStanza('launcher')?.keys.version ?? null,
      label: appStanza('ui')?.keys.label ?? null,
      id: appStanza('package')?.keys.id ?? null,
    };
  }

  // sourcetypes
  const sts = new Set<string>();
  for (const s of inv.conf.props) {
    if (s.name && s.name !== 'default' && !s.name.includes('::')) sts.add(s.name);
  }
  const transforms = new Map(inv.conf.transforms.map(s => [s.name, s]));
  for (const t of inv.conf.transforms) {
    if (/^MetaData:Sourcetype$/i.test(t.keys.DEST_KEY || '')) {
      const m = /^sourcetype::(.+)$/.exec((t.keys.FORMAT || '').trim());
      if (m && m[1].trim()) sts.add(m[1].trim());
    }
  }
  // A source/host stanza can assign the sourcetype (`sourcetype = x`); literal source values are listed.
  const srcs = new Set<string>();
  for (const s of inv.conf.props) {
    if (/^(source|host)::/.test(s.name) && String(s.keys.sourcetype ?? '').trim()) sts.add(String(s.keys.sourcetype).trim());
    if (s.name.startsWith('source::')) {
      const v = s.name.slice('source::'.length);
      if (v && isLiteralPattern(v)) srcs.add(v);
    }
  }
  inv.sources = [...srcs].sort();
  inv.sourcetypes = [...sts].sort();

  // transform names named by props but not defined
  const warned = new Set<string>();
  for (const s of inv.conf.props) {
    for (const [k, v] of Object.entries(s.keys)) {
      if (!/^(TRANSFORMS|REPORT)-/i.test(k)) continue;
      for (const n of splitTransformList(v)) {
        if (!transforms.has(n) && !warned.has(n)) {
          warned.add(n);
          inv.warnings.push({ text: `Transform "${n}" is named by props.conf stanza [${s.name}] (${k}) but transforms.conf does not define it` });
        }
      }
    }
  }

  // lookups
  const missing = new Set<string>();
  for (const t of inv.conf.transforms) {
    const fn = t.keys.filename;
    if (fn && !paths.has(normPath(`lookups/${fn}`))) missing.add(fn);
  }
  inv.missingLookups = [...missing].sort();

  return inv;
}

/* ── Per-sourcetype definition ── */

/** `stanza`: the props stanza the winning value came from (spec 104). */
export type TaKey = { key: string; prefix: string; cls: string | null; value: string; layer: TaLayer; stanza?: string };
export type TaTransformRole =
  | 'sourcetype_rewrite'
  | 'index_route'
  | 'host_rewrite'
  | 'null_queue'
  | 'raw_rewrite'
  | 'indexed_field'
  | 'extract'
  | 'lookup'
  | 'unsupported';
/** usedBy = the props key that names the transform. */
export type TaTransform = { name: string; role: TaTransformRole; keys: Record<string, string>; usedBy: string };
export type TaSourcetypeDefinition = {
  sourcetype: string;
  indexTime: TaKey[];
  searchTime: TaKey[];
  meta: TaKey[];
  other: TaKey[];
  /** Every transform the stanza names, in props-key then list order. */
  transforms: TaTransform[];
  eventtypes: { name: string; search: string; tags: string[] }[];
};

export const TA_INDEX_TIME_KEYS = [
  'LINE_BREAKER', 'LINE_BREAKER_LOOKBEHIND', 'SHOULD_LINEMERGE', 'BREAK_ONLY_BEFORE',
  'BREAK_ONLY_BEFORE_DATE', 'MUST_BREAK_AFTER', 'MUST_NOT_BREAK_AFTER', 'MUST_NOT_BREAK_BEFORE',
  'MAX_EVENTS', 'TRUNCATE', 'TIME_PREFIX', 'TIME_FORMAT', 'MAX_TIMESTAMP_LOOKAHEAD', 'TZ',
  'DATETIME_CONFIG', 'INGEST_EVAL', 'INDEXED_EXTRACTIONS', 'FIELD_DELIMITER', 'FIELD_QUOTE',
  'FIELD_NAMES', 'HEADER_FIELD_LINE_NUMBER', 'TIMESTAMP_FIELDS', 'CHARSET',
];
export const TA_INDEX_TIME_PREFIXES = ['TRANSFORMS', 'SEDCMD'];
export const TA_SEARCH_TIME_KEYS = ['KV_MODE', 'AUTO_KV_JSON'];
export const TA_SEARCH_TIME_PREFIXES = ['EXTRACT', 'REPORT', 'FIELDALIAS', 'EVAL', 'LOOKUP'];
export const TA_META_KEYS = ['category', 'description', 'pulldown_type', 'NO_BINARY_CHECK', 'ANNOTATE_PUNCT'];

function splitTaKey(key: string): { prefix: string; cls: string | null } {
  const i = key.indexOf('-');
  if (i <= 0) return { prefix: key, cls: null };
  return { prefix: key.slice(0, i), cls: key.slice(i + 1) };
}

function bucketOf(k: TaKey): 'indexTime' | 'searchTime' | 'meta' | 'other' {
  if (k.cls === null) {
    if (TA_INDEX_TIME_KEYS.includes(k.key)) return 'indexTime';
    if (TA_SEARCH_TIME_KEYS.includes(k.key)) return 'searchTime';
    if (TA_META_KEYS.includes(k.key)) return 'meta';
    return 'other';
  }
  const p = k.prefix.toUpperCase();
  if (TA_INDEX_TIME_PREFIXES.includes(p)) return 'indexTime';
  if (TA_SEARCH_TIME_PREFIXES.includes(p)) return 'searchTime';
  return 'other';
}

function transformRole(keys: Record<string, string>, usedByPrefix: string): TaTransformRole {
  if (['collection', 'external_cmd', 'external_type'].some(k => String(keys[k] ?? '').trim() !== '')) return 'unsupported';
  const dest = String(keys.DEST_KEY ?? '').trim();
  if (/^MetaData:Sourcetype$/i.test(dest)) return 'sourcetype_rewrite';
  if (/^_MetaData:Index$/i.test(dest)) return 'index_route';
  if (/^MetaData:Host$/i.test(dest)) return 'host_rewrite';
  if (/^queue$/i.test(dest)) return 'null_queue';
  if (/^_raw$/i.test(dest)) return 'raw_rewrite';
  if (/^true$/i.test(String(keys.WRITE_META ?? '').trim())) return 'indexed_field';
  if (String(keys.filename ?? '').trim() || usedByPrefix === 'LOOKUP') return 'lookup';
  if (!dest && (keys.REGEX !== undefined || keys.DELIMS !== undefined)) return 'extract';
  return 'unsupported';
}

/** Transform names a props key refers to: a comma list for TRANSFORMS/REPORT, the first word for LOOKUP. */
function transformNamesOf(prefix: string, value: string): string[] {
  if (prefix === 'LOOKUP') {
    const first = String(value ?? '').trim().split(/\s+/)[0];
    return first ? [first] : [];
  }
  return splitTransformList(value);
}

function globMatches(pattern: string, st: string): boolean {
  const re = pattern
    .split('*')
    .map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${re}$`, 'i').test(st);
}

/** True when an eventtype search names this sourcetype (`sourcetype=x` / `sourcetype="x"`, * wildcards). */
export function eventtypeSearchMentions(search: string, st: string): boolean {
  const re = /\bsourcetype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s()"']+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(search ?? '')))) {
    const v = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (v && globMatches(v, st)) return true;
  }
  return false;
}

/** A stanza pattern with none of `...`, `*`, `(`, `|` matches only itself. */
function isLiteralPattern(p: string): boolean {
  return !/\.\.\.|\*|\(|\|/.test(p);
}

/**
 * Splunk props.conf stanza pattern (`source::`, `host::`, `(::){0}`): `...` = anything incl. path
 * separators, `*` = anything but `/` and `\`, `(a|b)` = alternation, `\\` = a literal backslash, every
 * other character literal. Anchored. An unbalanced `(` is literal text. Never throws.
 */
export function taStanzaPatternMatches(pattern: string, value: string): boolean {
  try {
    const p = String(pattern ?? '');
    const balanced = (p.match(/\(/g) || []).length === (p.match(/\)/g) || []).length;
    let re = '';
    let depth = 0;
    for (let i = 0; i < p.length; i++) {
      if (p.startsWith('...', i)) { re += '.*'; i += 2; continue; }
      const c = p[i];
      if (c === '\\' && p[i + 1] === '\\') { re += '\\\\'; i++; continue; }
      if (c === '*') { re += '[^/\\\\]*'; continue; }
      if (balanced && c === '(') { re += '(?:'; depth++; continue; }
      if (balanced && c === ')' && depth > 0) { re += ')'; depth--; continue; }
      if (balanced && c === '|' && depth > 0) { re += '|'; continue; }
      re += c.replace(/[.+?^${}()|[\]\\*]/g, '\\$&');
    }
    return new RegExp(`^${re}$`).test(String(value ?? ''));
  } catch {
    return false;
  }
}

export type TaStanzaSelection = { sourcetype: string; source?: string | null; host?: string | null };
export type TaAppliedStanza = { name: string; kind: 'default' | 'sourcetype' | 'host' | 'source'; literal: boolean; priority: number };

const STANZA_KIND_RANK = { default: 0, sourcetype: 1, host: 2, source: 3 } as const;

/**
 * The sourcetype's definition with every stanza Splunk would apply for this sourcetype/source/host,
 * merged key by key: default < sourcetype (pattern < literal) < host (pattern < literal) < source
 * (pattern < literal); within one kind and class a higher `priority` wins. `applied` lists the stanzas
 * lowest → highest.
 */
export function taEffectiveDefinition(inv: TaInventory, sel: TaStanzaSelection): TaSourcetypeDefinition & { applied: TaAppliedStanza[] } {
  const st = sel?.sourcetype ?? '';
  const props = inv?.conf?.props || [];
  const cands: { a: TaAppliedStanza; s: TaMergedStanza; order: number }[] = [];
  props.forEach((s, order) => {
    const priority = Number(s.keys.priority ?? 0) || 0;
    const push = (kind: TaAppliedStanza['kind'], literal: boolean) => cands.push({ a: { name: s.name, kind, literal, priority }, s, order });
    if (s.name === 'default') { if (st !== 'default') push('default', true); return; }
    if (s.name.startsWith('(::){0}')) { if (taStanzaPatternMatches(s.name.slice(7), st)) push('sourcetype', false); return; }
    if (s.name.startsWith('host::')) {
      const pat = s.name.slice(6);
      if (sel?.host && taStanzaPatternMatches(pat, sel.host)) push('host', isLiteralPattern(pat));
      return;
    }
    if (s.name.startsWith('source::')) {
      const pat = s.name.slice(8);
      if (sel?.source && taStanzaPatternMatches(pat, sel.source)) push('source', isLiteralPattern(pat));
      return;
    }
    if (!s.name.includes('::') && s.name === st) push('sourcetype', true);
  });
  cands.sort((x, y) => STANZA_KIND_RANK[x.a.kind] - STANZA_KIND_RANK[y.a.kind]
    || Number(x.a.literal) - Number(y.a.literal) || x.a.priority - y.a.priority || x.order - y.order);
  const win = new Map<string, TaKey>();
  for (const { a, s } of cands) {
    for (const [key, value] of Object.entries(s.keys)) {
      win.delete(key); // keep the winner's position last-set, like the old own-then-default order below
      win.set(key, { key, ...splitTaKey(key), value, layer: s.layers[key] ?? 'default', stanza: a.name });
    }
  }
  // Keep 297's key order: the most specific stanza's keys first, then inherited ones.
  const ordered: TaKey[] = [];
  for (const { a } of [...cands].reverse()) for (const k of win.values()) if (k.stanza === a.name && !ordered.includes(k)) ordered.push(k);
  const def = buildDefinition(inv, st, ordered);
  return { ...def, applied: cands.map(c => c.a) };
}

export function taSourcetypeDefinition(inv: TaInventory, st: string): TaSourcetypeDefinition {
  const { applied: _applied, ...def } = taEffectiveDefinition(inv, { sourcetype: st });
  return def;
}

function buildDefinition(inv: TaInventory, st: string, merged: TaKey[]): TaSourcetypeDefinition {
  const def: TaSourcetypeDefinition = {
    sourcetype: st,
    indexTime: [],
    searchTime: [],
    meta: [],
    other: [],
    transforms: [],
    eventtypes: [],
  };
  for (const k of merged) def[bucketOf(k)].push(k);

  const transforms = new Map((inv?.conf?.transforms || []).map(s => [s.name, s]));
  for (const k of merged) {
    const p = k.prefix.toUpperCase();
    if (k.cls === null || !['TRANSFORMS', 'REPORT', 'LOOKUP'].includes(p)) continue;
    for (const name of transformNamesOf(p, k.value)) {
      const t = transforms.get(name);
      if (!t) continue; // readTa already warns about a transform that does not exist
      def.transforms.push({ name, role: transformRole(t.keys, p), keys: { ...t.keys }, usedBy: k.key });
    }
  }

  const tags = new Map((inv?.conf?.tags || []).map(s => [s.name, s]));
  for (const et of inv?.conf?.eventtypes || []) {
    const search = et.keys.search ?? '';
    if (!eventtypeSearchMentions(search, st)) continue;
    const t = tags.get(`eventtype=${et.name}`);
    const enabled = t
      ? Object.entries(t.keys).filter(([, v]) => /^enabled$/i.test(String(v).trim())).map(([k]) => k)
      : [];
    def.eventtypes.push({ name: et.name, search, tags: enabled });
  }
  return def;
}

export function definitionCounts(def: TaSourcetypeDefinition): {
  breakingAndTime: number;
  extractions: number;
  aliases: number;
  evals: number;
  lookups: number;
  eventtypes: number;
  indexTimeTransforms: number;
} {
  const cls = (k: TaKey, ...ps: string[]) => k.cls !== null && ps.includes(k.prefix.toUpperCase());
  const isIdxTransform = (k: TaKey) => cls(k, 'TRANSFORMS', 'SEDCMD') || (k.cls === null && k.key === 'INGEST_EVAL');
  const st = def?.searchTime || [];
  const it = def?.indexTime || [];
  return {
    breakingAndTime: it.filter(k => !isIdxTransform(k)).length,
    extractions: st.filter(k => cls(k, 'EXTRACT', 'REPORT')).length,
    aliases: st.filter(k => cls(k, 'FIELDALIAS')).length,
    evals: st.filter(k => cls(k, 'EVAL')).length,
    lookups: st.filter(k => cls(k, 'LOOKUP')).length,
    eventtypes: (def?.eventtypes || []).length,
    indexTimeTransforms: it.filter(isIdxTransform).length,
  };
}

// ---------- PCRE → JS regex dialect ----------

export type PcreResult = { source: string; flags: string } | { unsupported: string };

export function pcreToJs(re: string): PcreResult {
  let s = re;
  let fl = '';
  const lead = /^\(\?([imsx]+)\)/.exec(s);
  if (lead) { fl = lead[1]; s = s.slice(lead[0].length); }
  const ext = fl.includes('x');
  let out = '';
  let inClass = false;
  let lastQuant = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined) { out += c; break; }
      i++;
      lastQuant = false;
      if (!inClass) {
        if (n === 'G') return { unsupported: '\\G' };
        if (n === 'K') return { unsupported: '\\K' };
        if (n === 'A') { out += '^'; continue; }
        if (n === 'z' || n === 'Z') { out += '$'; continue; }
      }
      out += c + n;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      out += c;
      continue;
    }
    if (c === '[') {
      inClass = true; lastQuant = false; out += c;
      if (s[i + 1] === '^') { out += '^'; i++; }
      if (s[i + 1] === ']') { out += '\\]'; i++; }
      continue;
    }
    if (ext) {
      if (/\s/.test(c)) continue;
      if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    }
    if (c === '(' && s[i + 1] === '?') {
      lastQuant = false;
      const rest = s.slice(i);
      if (rest.startsWith('(?>')) return { unsupported: 'atomic group (?>' };
      if (rest.startsWith('(?(')) return { unsupported: 'conditional (?(' };
      if (/^\(\?R\)/.test(rest) || /^\(\?[+-]?\d+\)/.test(rest) || rest.startsWith('(?&') || rest.startsWith('(?P>')) {
        return { unsupported: 'recursion (?R)' };
      }
      const named = /^\(\?P<([A-Za-z_][\w-]*)>/.exec(rest);
      if (named) { out += `(?<${named[1]}>`; i += named[0].length - 1; continue; }
      const back = /^\(\?P=([\w-]+)\)/.exec(rest);
      if (back) { out += `\\k<${back[1]}>`; i += back[0].length - 1; continue; }
      out += '(?'; i++;
      continue;
    }
    if (c === '*' || c === '+' || c === '?') {
      if (lastQuant) {
        if (c === '+') return { unsupported: 'possessive quantifier' };
        lastQuant = false; // lazy marker
        out += c;
        continue;
      }
      lastQuant = true; out += c;
      continue;
    }
    if (c === '{') {
      const m = /^\{\d+(,\d*)?\}/.exec(s.slice(i));
      if (m) { out += m[0]; i += m[0].length - 1; lastQuant = true; continue; }
    }
    lastQuant = false;
    out += c;
  }
  return { source: out, flags: ['i', 'm', 's'].filter(f => fl.includes(f)).join('') };
}

// ---------- Splunk FORMAT application ----------

export type TaApplyOptions = {
  regex: string;
  format?: string;
  global?: boolean; // REPORT-style: every match over the whole source
  mvAdd?: boolean;
  cleanKeys?: boolean; // default true
  keepEmptyVals?: boolean; // default false
};
export type TaApplyResult = { fields: Record<string, string | string[]> } | { unsupported: string };

export function cleanTaKey(k: string): string {
  return k.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
}

export function applyTaExtraction(
  source: string,
  opts: TaApplyOptions,
  into: Record<string, string | string[]> = {},
): TaApplyResult {
  const conv = pcreToJs(opts.regex);
  if ('unsupported' in conv) return { unsupported: conv.unsupported };
  let rx: RegExp;
  try { rx = new RegExp(conv.source, conv.flags + 'g'); } catch (e) { return { unsupported: `invalid regex: ${(e as Error).message}` }; }
  const clean = opts.cleanKeys !== false;
  const keepEmpty = opts.keepEmptyVals === true;
  const own = new Set<string>();
  const set = (name: string, value: string) => {
    if (!name || (!keepEmpty && value === '')) return;
    if (own.has(name)) {
      if (!opts.mvAdd) return;
      const cur = into[name];
      into[name] = Array.isArray(cur) ? [...cur, value] : [cur as string, value];
    } else if (name in into) {
      return;
    } else {
      into[name] = value;
      own.add(name);
    }
  };
  const fmt = (opts.format || '').trim();
  const handle = (m: RegExpExecArray) => {
    const g = m.groups || {};
    const sub = (t: string) => t.replace(/\$(\d+)/g, (_, d) => m[Number(d)] ?? '');
    if (fmt) {
      for (const tok of fmt.split(/\s+/)) {
        const at = tok.indexOf('::');
        if (at < 0) continue;
        const l = tok.slice(0, at);
        const dynamic = l.includes('$');
        let name = sub(l);
        if (dynamic && clean) name = cleanTaKey(name);
        set(name, sub(tok.slice(at + 2)));
      }
      return;
    }
    for (const kn of Object.keys(g).filter(n => /^_KEY_/.test(n))) {
      const v = g['_VAL_' + kn.slice(5)];
      if (g[kn] === undefined || v === undefined) continue;
      set(clean ? cleanTaKey(g[kn]) : g[kn], v);
    }
    for (const n of Object.keys(g)) {
      if (/^_(KEY|VAL)_/.test(n) || g[n] === undefined) continue;
      set(n, g[n]);
    }
  };
  let m: RegExpExecArray | null;
  while ((m = rx.exec(source))) {
    handle(m);
    if (!opts.global) break;
    if (m[0] === '') rx.lastIndex++;
  }
  return { fields: into };
}

// ---------- Search-time extraction emulator ----------

type TaFields = Record<string, string | string[]>;

function splitQuotedList(v: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^,\s][^,]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(v))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2].trim());
  return out;
}

function unescDelim(s: string): string {
  return s.replace(/\\(n|t|r|\\|")/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c));
}

function splitOnChars(s: string, chars: string): string[] {
  const set = new Set(chars.split(''));
  const out: string[] = [];
  let cur = '';
  for (const ch of s) {
    if (set.has(ch)) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

function putFirst(into: TaFields, name: string, value: string, mvAdd = false): void {
  if (!name || value === '') return;
  if (name in into) {
    if (!mvAdd) return;
    const cur = into[name];
    into[name] = Array.isArray(cur) ? [...cur, value] : [cur as string, value];
    return;
  }
  into[name] = value;
}

function flattenJson(v: unknown, path: string, out: Record<string, string[]>): void {
  if (v === null || v === undefined) return;
  if (Array.isArray(v)) {
    for (const x of v) flattenJson(x, path + '{}', out);
  } else if (typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) flattenJson(x, path ? `${path}.${k}` : k, out);
  } else if (path) {
    (out[path] ||= []).push(String(v));
  }
}

export function emulateTaExtraction(
  def: TaSourcetypeDefinition,
  raw: string,
): { fields: Record<string, string | string[]>; unsupported: string[]; origin: Record<string, string> } {
  const fields: TaFields = {};
  // origin: the TA key that first set each field (spec 104: ranking tells TA-specific fields from automatic KV).
  const origin: Record<string, string> = {};
  const mark = (by: string) => { for (const f of Object.keys(fields)) if (!(f in origin)) origin[f] = by; };
  const unsupported: string[] = [];
  try {
    type Job = { cls: string; key: string; run: () => void };
    const jobs: Job[] = [];
    const note = (s: string) => { if (!unsupported.includes(s)) unsupported.push(s); };
    const srcOf = (f: string | null): string | null => {
      if (!f || f === '_raw') return raw;
      const v = fields[f];
      return v === undefined ? null : Array.isArray(v) ? v[0] : v;
    };
    for (const k of def.searchTime) {
      const cls = k.cls ?? '';
      if (k.prefix === 'EXTRACT') {
        jobs.push({
          cls,
          key: k.key,
          run: () => {
            let re = String(k.value ?? '').trim();
            let from: string | null = null;
            const m = /^([\s\S]*)\s+in\s+([A-Za-z_][\w.]*)$/.exec(re);
            if (m) { re = m[1]; from = m[2]; }
            const src = srcOf(from);
            if (src === null) return;
            const r = applyTaExtraction(src, { regex: re }, fields);
            if ('unsupported' in r) note(`${k.key}: ${r.unsupported}`);
          },
        });
      } else if (k.prefix === 'REPORT') {
        for (const name of splitTransformList(k.value)) {
          const t = def.transforms.find(x => x.name === name);
          if (!t || t.role !== 'extract') continue;
          jobs.push({
            cls,
            key: k.key,
            run: () => {
              const tk = t.keys;
              const src = srcOf(tk.SOURCE_KEY && tk.SOURCE_KEY.trim() ? tk.SOURCE_KEY.trim() : null);
              if (src === null) return;
              const mvAdd = /^(true|1)$/i.test(String(tk.MV_ADD ?? '').trim());
              if (tk.DELIMS !== undefined && String(tk.DELIMS).trim() !== '') {
                const delims = splitQuotedList(String(tk.DELIMS)).map(unescDelim);
                const names = tk.FIELDS !== undefined ? splitQuotedList(String(tk.FIELDS)) : [];
                if (names.length) {
                  const parts = splitOnChars(src, delims[0] ?? '');
                  names.forEach((n, i) => { if (i < parts.length) putFirst(fields, n, parts[i], mvAdd); });
                } else if (delims.length >= 2) {
                  const kvChars = new Set(delims[1].split(''));
                  for (const pair of splitOnChars(src, delims[0])) {
                    const at = pair.split('').findIndex(c => kvChars.has(c));
                    if (at > 0) putFirst(fields, cleanTaKey(pair.slice(0, at)), pair.slice(at + 1), mvAdd);
                  }
                }
                return;
              }
              const rx = String(tk.REGEX ?? '');
              if (!rx) return;
              const r = applyTaExtraction(src, {
                // Spec: a REPORT-* REGEX is applied repeatedly over the whole source, FORMAT or not
                // (the `_KEY_n`/`_VAL_n` convention has no FORMAT and must yield every pair).
                regex: rx, format: tk.FORMAT, global: true, mvAdd,
                keepEmptyVals: /^(true|1)$/i.test(String(tk.KEEP_EMPTY_VALS ?? '').trim()),
              }, fields);
              if ('unsupported' in r) note(`${t.name}: ${r.unsupported}`);
            },
          });
        }
      }
    }
    jobs
      .map((j, i) => ({ j, i }))
      .sort((a, b) => (a.j.cls < b.j.cls ? -1 : a.j.cls > b.j.cls ? 1 : a.i - b.i))
      .forEach(({ j }) => { try { j.run(); } catch (e) { note(`error: ${(e as Error).message}`); } mark(j.key); });

    const kvRaw = def.searchTime.find(k => k.key === 'KV_MODE')?.value;
    const mode = (kvRaw ?? 'auto').trim().toLowerCase() || 'auto';
    if (mode === 'xml' || mode === 'multi') {
      note(`KV_MODE=${mode}`);
    } else if (mode === 'json' || mode === 'auto') {
      let handled = false;
      const t = raw.trim();
      if (mode === 'json' || t.startsWith('{') || t.startsWith('[')) {
        try {
          const out: Record<string, string[]> = {};
          flattenJson(JSON.parse(t), '', out);
          for (const [n, vals] of Object.entries(out)) {
            if (n in fields) continue;
            fields[n] = n.endsWith('{}') || vals.length > 1 ? vals : vals[0];
          }
          handled = true;
        } catch { /* not JSON */ }
      }
      if (!handled && mode === 'auto') {
        const re = /([A-Za-z_][\w.-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,;"][^\s,;]*))/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(raw))) putFirst(fields, cleanTaKey(m[1]), m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3]);
      }
    }
    mark('KV_MODE');
  } catch (e) {
    unsupported.push(`error: ${(e as Error).message}`);
  }
  return { fields, unsupported, origin };
}

export function taContract(inv: TaInventory, st: string, sel?: { source?: string | null; host?: string | null; sourceFromEvent?: boolean }): DestinationContract {
  const def = taEffectiveDefinition(inv, { sourcetype: st, source: sel?.source, host: sel?.host });
  // sourceFromEvent: each event's own source (Windows channel) picks its [source::…] stanzas.
  const perEvent = new Map<string, TaSourcetypeDefinition>();
  const defFor = (raw: string): TaSourcetypeDefinition => {
    if (!sel?.sourceFromEvent) return def;
    const src = taSourceForEvent(st, raw) ?? sel?.source ?? null;
    const k = src ?? '';
    let d = perEvent.get(k);
    if (!d) { d = taEffectiveDefinition(inv, { sourcetype: st, source: src, host: sel?.host }); perEvent.set(k, d); }
    return d;
  };
  const app = inv.app?.label || inv.app?.id || 'Splunk TA';
  const label = `${app}${inv.app?.version ? ' ' + inv.app.version : ''} · ${st}`;
  const kv = (def.searchTime.find(k => k.key === 'KV_MODE')?.value ?? '').trim().toLowerCase();
  return {
    kind: 'splunk_ta',
    label,
    inputShape: kv === 'json' ? 'json' : 'raw_line',
    extract: (raw: string) => emulateTaExtraction(defFor(raw), raw),
  };
}

/** `specific`: mean TA-specific fields per matched event; `generic`: the sourcetype only has automatic KV. */
export type TaRank = { sourcetype: string; matched: number; total: number; fieldsPerEvent: number; specific?: number; generic?: boolean; rewritesTo?: string[] };

function rankCmp(a: TaRank, b: TaRank): number {
  return b.matched - a.matched || (b.specific ?? 0) - (a.specific ?? 0) || b.fieldsPerEvent - a.fieldsPerEvent || (a.sourcetype < b.sourcetype ? -1 : a.sourcetype > b.sourcetype ? 1 : 0);
}

export function rankTaSourcetypes(inv: TaInventory, sampleLinesIn: string[]): TaRank[] {
  const sampleLines = taSampleRaw(sampleLinesIn);
  const rows: TaRank[] = [];
  const rewrites = new Map<string, string[]>();
  for (const st of inv.sourcetypes) {
    const def = taSourcetypeDefinition(inv, st);
    const hasLayer = def.searchTime.some(k => k.prefix === 'EXTRACT' || k.prefix === 'REPORT');
    const rw = def.transforms.filter(t => t.role === 'sourcetype_rewrite');
    if (!hasLayer && rw.length) {
      const targets: string[] = [];
      for (const t of rw) {
        const m = /sourcetype::(\S+)/.exec(t.keys.FORMAT ?? '');
        if (m && m[1] !== st && !targets.includes(m[1])) targets.push(m[1]);
      }
      rewrites.set(st, targets);
      rows.push({ sourcetype: st, matched: 0, total: sampleLines.length, fieldsPerEvent: 0, specific: 0, generic: false, rewritesTo: targets });
      continue;
    }
    const kv = (def.searchTime.find(k => k.key === 'KV_MODE')?.value ?? 'auto').trim().toLowerCase() || 'auto';
    const structured = kv === 'json' || kv === 'xml';
    const generic = !hasLayer && !structured;
    let matched = 0;
    let sum = 0;
    let spec = 0;
    for (const line of sampleLines) {
      const em = emulateTaExtraction(def, line);
      const names = Object.keys(em.fields).filter(n => !isEnvelopeField(n));
      const specific = names.filter(n => {
        const by = em.origin[n] ?? '';
        return by === 'KV_MODE' ? structured : by !== 'AUTO_KV_JSON';
      }).length;
      if (names.length >= 3 && (generic || specific >= 1)) { matched++; sum += names.length; spec += specific; }
    }
    rows.push({ sourcetype: st, matched, total: sampleLines.length, fieldsPerEvent: matched ? sum / matched : 0, specific: matched ? spec / matched : 0, generic });
  }
  const direct = rows.filter(r => !rewrites.has(r.sourcetype)).sort(rankCmp);
  for (const r of rows) {
    if (!rewrites.has(r.sourcetype)) continue;
    const best = direct.find(d => r.rewritesTo!.includes(d.sourcetype));
    if (best) { r.matched = best.matched; r.fieldsPerEvent = best.fieldsPerEvent; r.specific = best.specific; r.generic = best.generic; }
  }
  return rows.sort(rankCmp);
}

/* ── "Splunk parses" (splunk_ta dest format) ── */

/** The dest format key of the "Splunk parses (TA installed)" mode. */
export const SPLUNK_TA_FORMAT = 'splunk_ta';

/**
 * The one index the sourcetype's eventtypes name (`index=<x>` in their
 * searches), or undefined when they name none, several, or a wildcard — the
 * pipeline only sets `index` when the TA is unambiguous about it.
 */
export function eventtypeIndex(def: Pick<TaSourcetypeDefinition, 'eventtypes'> | null | undefined): string | undefined {
  const found = new Set<string>();
  const re = /\bindex\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s()"']+))/gi;
  for (const et of def?.eventtypes || []) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(String(et?.search ?? '')))) {
      const v = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (!v) continue;
      if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(v)) return undefined; // wildcard / odd value → ambiguous
      found.add(v);
    }
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** Every index-time key of the definition (TIME_*, TRANSFORMS-*, SEDCMD-*, LINE_BREAKER, …), deduped, in stanza order. */
export function taIndexTimeKeyNames(def: Pick<TaSourcetypeDefinition, 'indexTime'> | null | undefined): string[] {
  return [...new Set((def?.indexTime || []).map(k => k.key))];
}

/** What a splunk_ta destination needs from the chosen TA: the sourcetype, the (editable) index and the README's key list. */
export type SplunkTaDestConfig = {
  sourcetype: string;
  /** Pre-filled from `eventtypeIndex`, editable in the destination step; empty/undefined = leave `index` unset. */
  index?: string;
  indexTimeKeys: string[];
};

export function splunkTaDestConfig(def: TaSourcetypeDefinition): SplunkTaDestConfig {
  const index = eventtypeIndex(def);
  return { sourcetype: def.sourcetype, ...(index ? { index } : {}), indexTimeKeys: taIndexTimeKeyNames(def) };
}

/** A user-edited index is used only when it is a plain Splunk index name. */
export function cleanSplunkIndex(index: string | null | undefined): string | undefined {
  const v = String(index ?? '').trim();
  return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(v) ? v : undefined;
}

/** The pack README section naming the TA's index-time keys. They stay with Splunk's TA in this mode. */
export function taReadmeSection(keys: string[]): string {
  const lines = [
    "## Done by Splunk's TA in this mode",
    '',
    'This pack copies `_raw` unchanged and sets `sourcetype` (and `index` when the TA names one), so the Splunk TA installed on your Splunk side reads the events as it always has.',
    'These index-time settings of the TA stay with Splunk. This pack does not run them:',
    '',
    ...(keys.length ? keys.map(k => `- \`${k}\``) : ['- (none found in the TA for this sourcetype)']),
  ];
  return lines.join('\n');
}

/* ── Persisting the TA: wizard draft and the generated pack ── */

/** Where the pack keeps the TA files: `data/destination-formats/splunk-ta/<app-id>/…`. */
export const TA_PACK_DIR = 'data/destination-formats/splunk-ta';
export const TA_FALLBACK_APP_ID = 'custom_ta';

/** An app id that is safe as ONE path segment: no slashes, no `..`, no odd characters. */
export function safeTaAppId(...candidates: Array<string | null | undefined>): string {
  for (const c of candidates) {
    const v = String(c ?? '').trim().replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/\.{2,}/g, '_').replace(/^[._-]+|[._-]+$/g, '');
    if (v) return v.slice(0, 80);
  }
  return TA_FALLBACK_APP_ID;
}

/** The TA's app id: archive folder, else app.conf id, else the sanitized label, else `custom_ta`. */
export function taAppIdOf(files: TaFile[], archiveAppId?: string | null): string {
  let app: TaInventory['app'] = null;
  try { app = readTa(files).app; } catch { /* fall back */ }
  return safeTaAppId(archiveAppId, app?.id, app?.label);
}

/** Only the files readTa reads (ignored ones such as bin/ never persist), skipping unsafe paths. */
export function taFilesToPersist(files: TaFile[] | null | undefined): TaFile[] {
  return (files || []).filter(f => f && typeof f.path === 'string' && typeof f.text === 'string'
    && !f.path.split(/[\\/]/).includes('..') && isTaPathRead(f.path))
    .map(f => ({ path: f.path.replace(/\\/g, '/').replace(/^\.?\/+/, ''), text: f.text }));
}

/** Pack entries for the TA: `data/destination-formats/splunk-ta/<app-id>/<path>`. */
export function taPackEntries(files: TaFile[] | null | undefined, appId?: string | null): TaFile[] {
  const id = safeTaAppId(appId);
  return taFilesToPersist(files).map(f => ({ path: `${TA_PACK_DIR}/${id}/${f.path}`, text: f.text }));
}

/** Reads the TA back out of a pack's files (or tar entry list). Null when the pack holds none. */
export function taFromPackEntries(entries: TaFile[] | null | undefined): { appId: string; files: TaFile[] } | null {
  const prefix = `${TA_PACK_DIR}/`;
  let appId = '';
  const files: TaFile[] = [];
  // Archive order is the packer's (bsdtar on macOS, GNU tar on Linux list a folder differently).
  // Sort by path so the restored TA, and the app id picked when a pack holds two, never depend on it.
  const sorted = [...(entries || [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const e of sorted) {
    if (!e.path.startsWith(prefix)) continue;
    const rest = e.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const id = rest.slice(0, slash);
    if (appId && id !== appId) continue;
    appId = id;
    files.push({ path: rest.slice(slash + 1), text: e.text });
  }
  const kept = taFilesToPersist(files);
  return appId && kept.length ? { appId, files: kept } : null;
}

/** What the wizard draft keeps of the TA (inside `WizardState.splunkTa`). */
/**
 * The two "Cribl pre-parses" modes (spec 301) are off for now: the pack does the TA's
 * index-time half and the TA on the Splunk side keeps the search-time half, so nothing is
 * extracted twice and neither the licence nor the indexer disk grows. The builder still
 * supports them; a maintainer turns them on in this browser with
 * localStorage['pack-generator-ta-preparse'] = 'on'.
 */
export const TA_PREPARSE_STORAGE_KEY = 'pack-generator-ta-preparse';
export function taPreparseEnabled(): boolean {
  try { return globalThis.localStorage?.getItem(TA_PREPARSE_STORAGE_KEY) === 'on'; } catch { return false; }
}
/** The mode the wizard offers for a stored one: a pre-parse mode falls back to 'splunk' while those are off. */
export function offeredTaMode(mode?: string | null): 'splunk' | 'extract' | 'full' {
  return (mode === 'extract' || mode === 'full') && taPreparseEnabled() ? mode : 'splunk';
}

export type SplunkTaDraft = SplunkTaDestConfig & { files?: TaFile[]; appId?: string; mode?: string; output?: string; filesOmitted?: boolean; source?: string; sourceFromEvent?: boolean; indexTimeOff?: string[] };

/** The TA as the scorer sees it (spec 104 adds the source choice, so the contract applies [source::…]). */
export type TaScoreContext = { sourcetype: string; files: TaFile[]; source?: string; sourceFromEvent?: boolean; indexTimeOff?: string[]; mode?: string; output?: string };

/** Destination state restored from a draft or pack with no prompt step. Null when no TA is held. */
export function restoreSplunkTaDest(
  src: { splunkTa?: SplunkTaDraft | null } | { packEntries: TaFile[]; sourcetype?: string; index?: string; mode?: string; source?: string; sourceFromEvent?: boolean; indexTimeOff?: string[] },
): { destFormat: 'splunk_ta'; splunkTa: SplunkTaDraft } | null {
  if ('packEntries' in src) {
    const ta = taFromPackEntries(src.packEntries);
    if (!ta) return null;
    let keys: string[] = [];
    let st = src.sourcetype || '';
    try {
      const inv = readTa(ta.files);
      st = st || inv.sourcetypes[0] || '';
      if (st) keys = taIndexTimeKeyNames(taSourcetypeDefinition(inv, st));
    } catch { /* keys stay empty */ }
    return {
      destFormat: 'splunk_ta',
      splunkTa: {
        sourcetype: st, ...(src.index ? { index: src.index } : {}), indexTimeKeys: keys, files: ta.files, appId: ta.appId, mode: offeredTaMode(src.mode),
        ...(src.sourceFromEvent ? { sourceFromEvent: true } : src.source ? { source: src.source } : {}),
        ...(src.indexTimeOff?.length ? { indexTimeOff: src.indexTimeOff } : {}),
      },
    };
  }
  const t = src.splunkTa;
  if (!t || !t.files?.length) return null;
  return { destFormat: 'splunk_ta', splunkTa: { ...t, mode: offeredTaMode(t.mode), files: taFilesToPersist(t.files) } };
}

/**
 * Rebuild / upgrade of an existing pack: the TA to put back into the wizard, read from the
 * pack's `data/destination-formats/splunk-ta/<app-id>/` entries, or null when there is
 * nothing to do. A TA the wizard already holds (files and all) wins, so the user's own
 * choice is never replaced; a held TA whose files were dropped (`filesOmitted`, a draft
 * too big for KV) gets them back, keeping its sourcetype, index and mode.
 */
export function packTaToReuse(
  held: SplunkTaDraft | null | undefined,
  packEntries: TaFile[] | null | undefined,
  mode?: string,
): { destFormat: 'splunk_ta'; splunkTa: SplunkTaDraft } | null {
  if (held?.files?.length) return null;
  if (!packEntries?.length) return null;
  const r = restoreSplunkTaDest({ packEntries, sourcetype: held?.sourcetype, index: held?.index, mode: held?.mode || mode, source: held?.source, sourceFromEvent: held?.sourceFromEvent, indexTimeOff: held?.indexTimeOff });
  if (!r) return null;
  return { destFormat: r.destFormat, splunkTa: { ...r.splunkTa, ...(held?.indexTimeKeys?.length && !r.splunkTa.indexTimeKeys?.length ? { indexTimeKeys: held.indexTimeKeys } : {}) } };
}

// ---------- Scoring: how much of what the TA extracts survives in our output ----------

export function auditSplunkTa(input: {
  inv: TaInventory;
  sourcetype: string;
  rawEvents: string[];
  outputEvents: unknown[];
  source?: string | null;
  sourceFromEvent?: boolean;
  /**
   * Spec 300: what the TA's own index-time work does to each sample event (pass
   * splunk-ta-index-time's taIndexTimeEffect). An event the TA sends to the nullQueue is a
   * legitimate drop: it leaves both sides of the comparison and is counted. The TA contract runs
   * against the REWRITTEN sourcetype's extraction layer, on the _raw the TA itself would index.
   */
  prepare?: (raw: string) => { dropped: boolean; sourcetype: string; raw: string };
}): { applicable: boolean; compared: number; agreeing: number; cap: number | null; note?: string; nullQueued?: number } {
  const { inv, sourcetype, outputEvents } = input;
  const prepared = input.prepare ? input.rawEvents.map((r) => input.prepare!(r)) : input.rawEvents.map((raw) => ({ dropped: false, sourcetype, raw }));
  const kept = prepared.filter((p) => !p.dropped);
  const nullQueued = prepared.length - kept.length;
  const extra = input.prepare ? { nullQueued } : {};
  if (kept.length !== outputEvents.length) {
    return { applicable: false, compared: 0, agreeing: 0, cap: null, note: 'TA cap not applied: output events do not line up with the sample', ...extra };
  }
  const outputRaws = outputEvents.map(e => String((e as { _raw?: unknown } | null)?._raw ?? ''));
  // One contract per (rewritten) sourcetype, compared group by group.
  const groups = new Map<string, number[]>();
  kept.forEach((p, i) => { const g = groups.get(p.sourcetype) ?? []; g.push(i); groups.set(p.sourcetype, g); });
  let compared = 0;
  let agreeing = 0;
  for (const [st, idx] of groups) {
    const c = taContract(inv, st, { source: input.source, sourceFromEvent: input.sourceFromEvent });
    const r = contractAgreement(c, idx.map((i) => kept[i].raw), idx.map((i) => outputRaws[i]));
    compared += r.compared;
    agreeing += r.agreeing;
  }
  const dropNote = nullQueued ? `${nullQueued} sample event${nullQueued === 1 ? '' : 's'} dropped by the TA's nullQueue rules, left out of the comparison` : undefined;
  if (compared === 0) {
    return { applicable: true, compared, agreeing, cap: null, note: ['TA extracts nothing from this sample', dropNote].filter(Boolean).join('; '), ...extra };
  }
  return { applicable: true, compared, agreeing, cap: agreeing < compared ? Math.round((100 * agreeing) / compared) : null, ...(dropNote ? { note: dropNote } : {}), ...extra };
}

// Counts only: never conf text, regexes, lookup rows or transform names.
export function splunkTaScoreFields(
  inv: TaInventory,
  sourcetype: string,
  known: (st: string) => boolean,
): Record<string, string | number> {
  const out: Record<string, string | number> = { dest_contract: 'splunk_ta' };
  const counts = definitionCounts(taSourcetypeDefinition(inv, sourcetype));
  for (const [k, v] of Object.entries(counts)) out[`ta_${k}`] = v;
  if (known(sourcetype)) out.ta_sourcetype = sourcetype;
  return out;
}


/* ── Spec 104: sample lines, verdict, source, delivery ── */

const ENVELOPE_FIELDS = new Set(['_raw', '_time', 'host', 'source', 'sourcetype', 'index', 'punct']);
function isEnvelopeField(n: string): boolean {
  return ENVELOPE_FIELDS.has(n) || n.startsWith('__') || n.startsWith('cribl_');
}

/** One `_raw` string per sample line: a Cribl capture line (`{"_raw":"…",…}`) becomes its `_raw`. */
export function taSampleRaw(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines || []) {
    const line = String(l ?? '');
    if (!line.trim()) continue;
    if (line.trimStart().startsWith('{')) {
      try {
        const o = JSON.parse(line) as unknown;
        if (o && typeof o === 'object' && !Array.isArray(o) && typeof (o as { _raw?: unknown })._raw === 'string') {
          out.push((o as { _raw: string })._raw);
          continue;
        }
      } catch { /* not JSON: keep the line */ }
    }
    out.push(line);
  }
  return out;
}

export type TaRankVerdict = { verdict: 'clear' | 'tied' | 'none' | 'empty'; best?: string; tied?: string[] };

export function taRankVerdict(ranks: TaRank[]): TaRankVerdict {
  const top = ranks?.[0];
  if (!top || !top.total) return { verdict: 'empty' };
  if (top.matched < top.total / 2) return { verdict: 'none' };
  const near = (a: number, b: number) => Math.abs(a - b) <= 0.1 * Math.max(a, b);
  const tied = ranks.filter(r => r.matched === top.matched && near(r.specific ?? 0, top.specific ?? 0) && near(r.fieldsPerEvent, top.fieldsPerEvent));
  if (tied.length >= 2) return { verdict: 'tied', tied: tied.map(r => r.sourcetype).sort() };
  return { verdict: 'clear', best: top.sourcetype };
}

/** Literal source:: values that belong to this sourcetype: `sourcetype = st` in the stanza, or `st:` prefix. */
export function taSourceCandidates(inv: TaInventory, st: string): string[] {
  const props = new Map((inv?.conf?.props || []).map(s => [s.name, s]));
  return (inv?.sources || []).filter(v => v.startsWith(st + ':') || String(props.get(`source::${v}`)?.keys.sourcetype ?? '').trim() === st).sort();
}

const XML_CHANNEL_RE = /<Channel>([^<]+)<\/Channel>/;
const CLASSIC_LOGNAME_RE = /^LogName=(.+)$/m;

/** The Splunk source of one event when the event itself names it (Windows channel), else null. */
export function taSourceForEvent(st: string, raw: string): string | null {
  const r = String(raw ?? '');
  if (/^XmlWinEventLog/.test(st)) {
    const m = XML_CHANNEL_RE.exec(r);
    return m ? `XmlWinEventLog:${m[1].trim()}` : null;
  }
  if (/^WinEventLog/.test(st)) {
    const m = CLASSIC_LOGNAME_RE.exec(r);
    return m ? `WinEventLog:${m[1].trim()}` : null;
  }
  return null;
}

/** A Cribl eval expression setting `source` per event (Windows families), else null. No `?.`. */
export function taSourceExpression(st: string): string | null {
  if (/^XmlWinEventLog/.test(st)) {
    return "/<Channel>([^<]+)<\\/Channel>/.test(_raw) ? 'XmlWinEventLog:' + _raw.match(/<Channel>([^<]+)<\\/Channel>/)[1].trim() : source";
  }
  if (/^WinEventLog/.test(st)) {
    return "/^LogName=(.+)$/m.test(_raw) ? 'WinEventLog:' + _raw.match(/^LogName=(.+)$/m)[1].trim() : source";
  }
  return null;
}

/** "Send it to Splunk" README section. Facts: lab test 2026-12-09, Cribl 4.20.2 (destination-constraints.md). */
export function taDeliveryReadmeSection(opts: { source?: string | null; sourceFromEvent?: boolean; indexTimeInPack?: string[]; timeInPack?: boolean } = {}): string {
  const src = opts.sourceFromEvent
    ? 'set per event from the Windows channel (for example `XmlWinEventLog:Security`)'
    : opts.source
      ? `set to \`${opts.source}\``
      : 'left to your input (the pack does not change it)';
  return [
    '## Send it to Splunk',
    '',
    'The TA on your Splunk side only works when it receives `_raw` exactly as the device sent it:',
    '',
    '- Use a **Splunk HEC** destination whose URL ends in `/services/collector/event?auto_extract_timestamp=true`.',
    '- Set **System fields** to none, so Cribl adds no indexed fields of its own.',
    '- Do not use `/services/collector/raw`: Cribl sends the same JSON envelope there, and Splunk would index that envelope as the event text, so the TA would extract nothing.',
    '- Cribl must deliver one Splunk event per Cribl event: the event breaker on the Cribl Source does the breaking.',
    `- \`source\`: ${src}. Splunk applies the TA's \`[source::…]\` settings by this value.`,
    ...(opts.indexTimeInPack ? runOnceSection(opts.indexTimeInPack, !!opts.timeInPack) : []),
  ].join('\n');
}

/**
 * A Splunk HEC token puts events on parsingQueue by default, so a TA installed on the indexers or a
 * heavy forwarder runs its index-time settings again on what the pack already did (Cribl docs
 * "Switch Cribl Stream Destinations from S2S to Splunk HEC"; Cribl KB on HEC and typingQueue).
 * Splunk's order is parsing → merging (timestamp) → typing (TRANSFORMS, SEDCMD) → ruleset → index:
 * line breaking is not repeated for /event events, and reading the timestamp again gives the same
 * time, so only typing work runs twice in a way that matters. Moving the token to indexQueue or
 * rulesetQueue skips timestamp recognition too, so it is advised only when the pack sets _time.
 */
const RERUN_KEY = /^(TRANSFORMS|SEDCMD)-/;
function runOnceSection(keys: string[], timeInPack: boolean): string[] {
  const twice = keys.filter((k) => RERUN_KEY.test(k));
  const code = (ks: string[]) => ks.map((k) => `\`${k}\``).join(', ');
  if (!twice.length) {
    return ['', '### Index-time work', '', keys.length
      ? `Nothing this pack does (${code(keys)}) is harmed by Splunk running the TA again: Splunk does not break \`/event\` events again, and reading the timestamp again gives the same time. Keep the HEC token's default queue.`
      : "The pack does none of the TA's index-time work for this sourcetype, so the HEC token's default queue is fine: the TA on your indexers or heavy forwarders keeps doing it, as before."];
  }
  const lines = [
    '', '### Run the index-time work once', '',
    `This pack already does ${code(twice)}. A Splunk HEC token sends events to \`parsingQueue\` by default, so a TA installed on your indexers or heavy forwarders runs those settings a second time on the same events.`,
    '',
  ];
  if (timeInPack) {
    lines.push('Pick one:', '',
      "- On the HEC token this destination uses, set `queue = indexQueue` (inputs.conf, the token's `[http://…]` stanza; Splunk Enterprise 9.1.4+ or 9.3+, not 9.1.2, where it does not take effect). Splunk then indexes the events as the pack sends them, with the `_time` the pack set.",
      "- Or set `queue = rulesetQueue` on that token: the TA's props/transforms index-time settings are skipped, Splunk Ingest Actions still run.",
      `- Or remove ${code(twice)} from the TA copy on the indexers and heavy forwarders. Keep the TA on the search head: it still does the search-time half.`);
  } else {
    lines.push(`The pack does not set the timestamp for this sourcetype, so keep the token's default queue (\`indexQueue\` or \`rulesetQueue\` would also skip Splunk's timestamp recognition). Instead, remove ${code(twice)} from the TA copy on the indexers and heavy forwarders. Keep the TA on the search head: it still does the search-time half.`);
  }
  lines.push('', "On Splunk Cloud, the token's queue is set by Splunk, so check with Splunk support before relying on it. Test with one event before moving production data.");
  return lines;
}

/** A warning when the TA expects Splunk to break or merge lines, else null. */
export function taBreakingWarning(def: TaSourcetypeDefinition): string | null {
  const v = (k: string) => def?.indexTime?.find(x => x.key === k)?.value?.trim();
  if (/^true$/i.test(v('SHOULD_LINEMERGE') ?? '')) {
    return "This TA sets SHOULD_LINEMERGE = true: it expects Splunk to merge lines into events. Splunk does not do that for HEC events, so Cribl's event breaker must produce the same events.";
  }
  const lb = v('LINE_BREAKER');
  if (lb && lb !== '([\\r\\n]+)' && lb !== '([\\n]+)') {
    return `This TA sets LINE_BREAKER = ${lb}: it expects Splunk to break the stream into events. Cribl's event breaker must produce the same events.`;
  }
  return null;
}
