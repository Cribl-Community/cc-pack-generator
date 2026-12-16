// Lineage and blockers for usage-driven optimization (spec 299). Pure.
import type { UsageRefs } from './usage-references';
import { expressionFields, splReferences } from './usage-references';
import { analyseNgsiemParser, type NgsiemParser } from './ngsiem-parser';
import { pcreToJs,taSourcetypeDefinition, type TaInventory, type TaKey } from './splunk-ta';

export type UsedKeys = { keys: string[]; columns: number[]; reasons: Record<string, string> };

/**
 * Raw keys / csv columns an NG SIEM custom parser needs (spec 299, Lineage). Always required: every field the
 * script reads (`fieldsRead`) and the fields its tests expect. A used field the script never writes is a
 * pass-through input key and is required as is. For a csv parser the keys become column indexes.
 */
export function parserUsedSourceKeys(p: NgsiemParser, refs: UsageRefs[]): UsedKeys {
  const a = analyseNgsiemParser(p);
  const written = new Set(a.fieldsWritten);
  const need = new Map<string, string>();
  for (const f of a.fieldsRead) need.set(f, 'read by the parser script');
  const passThrough = (n: string, why: string) => {
    if (!n || /^[#@_]/.test(n) || n.includes('*') || written.has(n) || need.has(n)) return;
    need.set(n, why);
  };
  for (const t of p.tests ?? []) for (const k of Object.keys(t.expect ?? {})) passThrough(k, 'named in a parser test expectation');
  for (const r of refs) {
    for (const f of r.fields) passThrough(f, 'read by a consumer; the parser passes it through');
    for (const dm of r.datamodels) for (const f of dm.fields) passThrough(f, `field of data model ${dm.model}; the parser passes it through`);
  }
  const reasons: Record<string, string> = {};
  if (a.inputShape === 'csv') {
    const cols = new Map<number, string>();
    for (const [name, why] of need) {
      const i = a.csvColumns.indexOf(name);
      if (i >= 0) cols.set(i, `${why} (column ${name})`);
    }
    const columns = [...cols.keys()].sort((x, y) => x - y);
    for (const c of columns) reasons[`#${c}`] = cols.get(c)!;
    return { keys: [], columns, reasons };
  }
  const keys = [...need.keys()].sort();
  for (const k of keys) reasons[k] = need.get(k)!;
  return { keys, columns: [], reasons };
}

const META_FIELDS = new Set(['sourcetype', 'source', 'host', 'index', 'splunk_server', 'linecount', 'punct', 'timestartpos', 'timeendpos']);
const isMeta = (n: string) => !n || n.startsWith('_') || META_FIELDS.has(n);

function quotedList(v: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^,\s][^,]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(v))) out.push(m[1] !== undefined ? m[1] : m[2].trim());
  return out;
}

/** Raw keys of a sample line whose `key=` text lies inside [start, end) (an empty match touches nothing). */
function keysInside(raw: string, start: number, end: number): string[] {
  const out: string[] = [];
  const re = /([A-Za-z_][\w.-]*)\s*=/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    if (m.index >= start && m.index + m[0].length <= end) out.push(m[1]);
  }
  return out;
}

function matchRanges(regex: string, raws: string[]): { raw: string; start: number; end: number }[] {
  const conv = pcreToJs(regex);
  if ('unsupported' in conv) return [];
  let rx: RegExp;
  try { rx = new RegExp(conv.source, conv.flags.replace('g', '') + 'g'); } catch { return []; }
  const out: { raw: string; start: number; end: number }[] = [];
  for (const raw of raws) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(raw))) {
      out.push({ raw, start: m.index, end: m.index + m[0].length });
      if (m[0] === '') rx.lastIndex++;
    }
  }
  return out;
}

function producedNames(regex: string, format: string): { names: string[]; dynamic: boolean } {
  const names = new Set<string>();
  let dynamic = false;
  for (const m of regex.matchAll(/\(\?P?<([A-Za-z_]\w*)>/g)) {
    if (/^_(KEY|VAL)_/.test(m[1])) dynamic = true;
    else names.add(m[1]);
  }
  for (const tok of format.split(/\s+/)) {
    const at = tok.indexOf('::');
    if (at <= 0) continue;
    const l = tok.slice(0, at);
    if (l.includes('$')) dynamic = true;
    else names.add(l);
  }
  return { names: [...names], dynamic };
}

/**
 * Why a set of consumer queries cannot prove which fields are unused: one line per wildcard,
 * per unknown command or macro, and per raw-text regex. A bare raw-text term blocks nothing.
 */
export function usageBlockers(refs: UsageRefs[]): string[] {
  const out: string[] = [];
  const add = (line: string) => {
    if (!out.includes(line)) out.push(line);
  };
  for (const r of refs) {
    for (const w of r.wildcards) add(`\`table ${w}\``);
    for (const u of r.unknown) add(`unknown command \`${u}\``);
    if (r.rawText.some(t => t.kind === 'regex')) add('`rex` on `_raw`');
  }
  return out;
}

type Extraction = { key: string; src: string | null; regex: string; format: string; names: string[]; dynamic: boolean; delims: string[]; fields: string[] };

/**
 * Raw keys / column indexes a Splunk TA needs to produce the fields consumers read (spec 299, Lineage).
 * Resolves used fields back through LOOKUP, EVAL, FIELDALIAS and eventtypes to a fixpoint, then through
 * the extraction layer to raw keys or columns.
 */
export function taUsedSourceKeys(inv: TaInventory, st: string, refs: UsageRefs[], sampleRaws: string[]): UsedKeys {
  const def = taSourcetypeDefinition(inv, st);
  const used = new Map<string, string>();
  const want = (n: string, why: string): boolean => {
    if (isMeta(n) || used.has(n)) return false;
    used.set(n, why);
    return true;
  };

  for (const r of refs) {
    for (const f of r.fields) want(f, 'read by a consumer');
    for (const dm of r.datamodels) for (const f of dm.fields) want(f, `field of data model ${dm.model}`);
  }
  for (const et of def.eventtypes) {
    let f: string[] = [];
    try { f = splReferences(et.search).fields; } catch { /* unreadable search */ }
    for (const n of f) want(n, `read by eventtype ${et.name}`);
  }

  const aliases: { from: string; to: string; key: string }[] = [];
  const evals: { target: string; reads: string[]; key: string }[] = [];
  const lookups: { ins: string[]; outs: string[]; key: string }[] = [];
  const extractions: Extraction[] = [];
  for (const k of def.searchTime as TaKey[]) {
    if (k.cls === null) continue;
    const p = k.prefix.toUpperCase();
    const v = String(k.value ?? '');
    if (p === 'FIELDALIAS') {
      for (const m of v.matchAll(/(\S+)\s+AS(?:NEW)?\s+(\S+)/gi)) aliases.push({ from: m[1], to: m[2], key: k.key });
    } else if (p === 'EVAL') {
      let reads: string[] = [];
      try { reads = expressionFields(v); } catch { /* ignore */ }
      evals.push({ target: k.cls, reads, key: k.key });
    } else if (p === 'LOOKUP') {
      const toks = v.trim().split(/\s+/).slice(1);
      const oi = toks.findIndex(t => /^OUTPUT(NEW)?$/i.test(t));
      const pairs = (ts: string[]) => {
        const res: string[] = [];
        for (let i = 0; i < ts.length; i++) {
          if (/^AS$/i.test(ts[i + 1] ?? '') && ts[i + 2] !== undefined) { res.push(ts[i + 2]); i += 2; } else res.push(ts[i]);
        }
        return res;
      };
      lookups.push({ ins: pairs(oi < 0 ? toks : toks.slice(0, oi)), outs: oi < 0 ? [] : pairs(toks.slice(oi + 1)), key: k.key });
    } else if (p === 'EXTRACT') {
      let re = v.trim();
      let src: string | null = null;
      const m = /^([\s\S]*)\s+in\s+([A-Za-z_][\w.]*)$/.exec(re);
      if (m) { re = m[1]; src = m[2]; }
      const pn = producedNames(re, '');
      extractions.push({ key: k.key, src, regex: re, format: '', names: pn.names, dynamic: pn.dynamic, delims: [], fields: [] });
    }
  }
  for (const t of def.transforms) {
    if (t.role !== 'extract' || t.usedBy.split('-')[0].toUpperCase() !== 'REPORT') continue;
    const tk = t.keys;
    const src = tk.SOURCE_KEY && tk.SOURCE_KEY.trim() && tk.SOURCE_KEY.trim() !== '_raw' ? tk.SOURCE_KEY.trim() : null;
    if (tk.DELIMS !== undefined && String(tk.DELIMS).trim() !== '') {
      extractions.push({ key: t.name, src, regex: '', format: '', names: [], dynamic: false, delims: quotedList(String(tk.DELIMS)),
        fields: tk.FIELDS !== undefined ? quotedList(String(tk.FIELDS)) : [] });
    } else if (tk.REGEX) {
      const pn = producedNames(String(tk.REGEX), String(tk.FORMAT ?? ''));
      extractions.push({ key: t.name, src, regex: String(tk.REGEX), format: String(tk.FORMAT ?? ''), names: pn.names, dynamic: pn.dynamic, delims: [], fields: [] });
    }
  }

  // Fixpoint over the search-time layers.
  for (let changed = true; changed; ) {
    changed = false;
    for (const a of aliases) if (used.has(a.to) && want(a.from, `FIELDALIAS ${a.key}: ${a.to}`)) changed = true;
    for (const e of evals) {
      if (!used.has(e.target)) continue;
      for (const r of e.reads) if (r !== e.target && want(r, `${e.key} reads ${r}`)) changed = true;
    }
    for (const l of lookups) {
      if (!l.outs.some(o => used.has(o))) continue;
      for (const i of l.ins) if (want(i, `${l.key} input`)) changed = true;
    }
    for (const x of extractions) {
      if (x.src && (x.names.some(n => used.has(n)) || x.fields.some(n => used.has(n))) && want(x.src, `${x.key} source`)) changed = true;
    }
  }

  const keys = new Map<string, string>();
  const cols = new Map<number, string>();
  const addKey = (k: string, why: string) => { if (k && !keys.has(k)) keys.set(k, why); };
  const sampleKeys = new Set<string>();
  for (const raw of sampleRaws) for (const k of keysInside(raw, 0, raw.length)) sampleKeys.add(k);

  const handled = new Set<string>();
  for (const x of extractions) {
    if (x.delims.length && x.fields.length) {
      x.fields.forEach((n, i) => {
        if (!used.has(n)) return;
        handled.add(n);
        if (!cols.has(i)) cols.set(i, `${x.key}: ${n}`);
      });
    } else if (x.regex && (x.dynamic || x.names.some(n => used.has(n))) && !x.src) {
      for (const n of x.names) if (used.has(n)) handled.add(n);
      for (const r of matchRanges(x.regex, sampleRaws)) {
        for (const k of keysInside(r.raw, r.start, r.end)) {
          if (x.dynamic && !x.names.some(n => used.has(n)) && !used.has(k)) continue;
          addKey(k, `${x.key} extracts it`);
        }
      }
    }
  }

  const kvRaw = def.searchTime.find(k => k.key === 'KV_MODE')?.value;
  const mode = (kvRaw ?? 'auto').trim().toLowerCase() || 'auto';
  if (mode === 'auto' || mode === 'json') {
    const derived = new Set([...aliases.map(a => a.to), ...evals.map(e => e.target), ...lookups.flatMap(l => l.outs)]);
    for (const [n, why] of used) {
      if (handled.has(n)) continue;
      if (derived.has(n) && !sampleKeys.has(n)) continue;
      addKey(n, why);
    }
  }

  // Always required: the raw key(s) under the TIME_PREFIX match.
  const tp = def.indexTime.find(k => k.key === 'TIME_PREFIX')?.value;
  if (tp && String(tp).trim()) {
    for (const r of matchRanges(String(tp).trim(), sampleRaws)) {
      for (const k of keysInside(r.raw, r.start, r.end)) addKey(k, 'under the TIME_PREFIX match');
    }
  }

  const reasons: Record<string, string> = {};
  const sortedKeys = [...keys.keys()].sort();
  for (const k of sortedKeys) reasons[k] = keys.get(k)!;
  const columns = [...cols.keys()].sort((a, b) => a - b);
  for (const c of columns) reasons[`#${c}`] = cols.get(c)!;
  return { keys: sortedKeys, columns, reasons };
}
