// Goatpedia draft core: prompts, YAML serialisation and the "propose on GitHub" URL. Pure: no network, no AI client.
import { parse as parseYamlText, stringify as stringifyYaml } from 'yaml';
import { search } from './goatpedia';
import type { Entry, Library } from './goatpedia';
import { parseLog } from './goatpedia-parse';
import { mask, scan } from './goatpedia-privacy';

export interface DraftInput {
  name: string;
  vendor?: string;
  sourcetypes?: string[];
  format?: string;
  links?: string[];
  sample?: string;
  notes?: string;
}

/** A Goatpedia entry as drafted: same shape as Entry, but never reviewed yet and with contributors. */
export type DraftEntry = Omit<Entry, 'status'> & { status?: string; contributors?: string[] };

export const SECTIONS = [
  'identity',
  'logs',
  'howItWorks+placement+traffic+facts',
  'detections',
  'optimizations',
] as const;
export type DraftSection = typeof SECTIONS[number];

const SECTION_ASK: Record<DraftSection, string> = {
  identity: 'Produce the identity block as JSON: id (kebab-case), name, short, vendor, category, aka, tags, summary, sourcetypes ([{st, desc}]).',
  logs: 'Produce "logs" as JSON: an array of log samples {type, sourcetype, desc, format, sample, key, noise} with 2-4 realistic event types. key and noise are LISTS of field names the sample itself parses to. A csv/tsv log also needs fields (a list, one name per column); a text log needs a pattern that matches its sample.',
  'howItWorks+placement+traffic+facts': 'Produce "howItWorks" ([{title, body}]), "placement" ({items:[{slot,title,desc}]}), "traffic" ({handles, flow:[{step,desc}]}) and "facts" (string map) as one JSON object.',
  detections: 'Produce "detections" as JSON: an array of {title, severity, signals, why, kql, mitre}. Each kql uses dataset="<vendor>_logs".',
  optimizations: 'Produce "optimizations" as JSON: an array of {title, saving, fn, how, expr}. Each saving is a RANGE (e.g. "20-40%"), never a single number. expr is ONE Cribl expression as text. Leave stream out: if you do give one, it is a mapping {note, functions: [{id, filter, conf}]}, never text.',
};

const RULES = [
  'Hard rules:',
  '- Samples are synthetic: documentation IPs (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24), example.com hosts, fake users and fake serials. Never real data.',
  '- A user-supplied sample is a structure hint only: copy its shape and field names, and NEVER copy its values.',
  '- No invented URLs: references come only from the links the user gave. If none were given, leave references out.',
  '- No CVEs: do not list or invent CVE ids.',
  '- KQL always uses the generic dataset name dataset="<vendor>_logs" (replace <vendor> with the vendor slug).',
  '- Optimizations give saving ranges (low-high %), not exact figures.',
  '- Every Cribl expression in optimizations (expr, and any filter or expression inside stream.functions) follows Cribl ES5 rules: no arrow functions, no let/const, no template literals, no optional chaining or ??.',
  '- jsExpression is ONE expression: no =>, function, return, semicolons, ?. or ??, IIFEs, statements or any assignment operator (=, +=, ||=). Allowed: ternaries, || chains, .match(), new Date(), String/Number/Math. Field names must be valid accessors (no @, hyphens, spaces, leading digits).',
  '- Answer with JSON only.',
].join('\n');

/**
 * What the run already knows when it asks for a section: the valid category keys (so identity
 * picks a real one) and what identity produced (so later sections reuse its id, vendor and
 * sourcetypes instead of inventing their own). Without it the drafted logs name sourcetypes
 * identity never listed and the category is a guess.
 */
export interface DraftContext {
  categories?: string[];
  identity?: { id?: string; vendor?: string; sourcetypes?: string[] };
}

/** What a finished identity section hands the later sections (see DraftContext). */
export function identityContext(data: unknown): DraftContext['identity'] {
  if (!isObj(data)) return undefined;
  const sts = Array.isArray(data.sourcetypes)
    ? data.sourcetypes.map((s: unknown) => (isObj(s) ? s.st : s)).filter(isText)
    : [];
  const out: NonNullable<DraftContext['identity']> = {};
  if (isText(data.id)) out.id = data.id;
  if (isText(data.vendor)) out.vendor = data.vendor;
  if (sts.length) out.sourcetypes = sts;
  return Object.keys(out).length ? out : undefined;
}

export function draftPrompt(section: DraftSection | string, input: DraftInput, context: DraftContext = {}): { system: string; user: string } {
  const ask = (SECTION_ASK as Record<string, string>)[section] ?? `Produce the "${section}" section as JSON.`;
  const system = ['You draft entries for Goatpedia, a catalogue of log sources for Cribl Stream.', RULES].join('\n\n');
  const lines = [`Source name: ${input.name}`];
  if (input.vendor) lines.push(`Vendor: ${input.vendor}`);
  if (input.sourcetypes?.length) lines.push(`Sourcetypes: ${input.sourcetypes.join(', ')}`);
  if (input.format) lines.push(`Log format: ${input.format}`);
  if (input.links?.length) lines.push(`Links the user gave (the only allowed references):\n${input.links.map((l) => `- ${l}`).join('\n')}`);
  if (input.sample) lines.push(`Sample structure hint (shape only, do not copy values):\n${input.sample}`);
  if (input.notes) lines.push(`Notes: ${input.notes}`);
  const cats = (context.categories || []).filter((k) => k !== 'other');
  if (section === 'identity' && cats.length) lines.push(`category must be exactly one of these keys: ${cats.join(', ')}`);
  const id = context.identity;
  if (section !== 'identity' && id) {
    if (id.id) lines.push(`Entry id (already drafted): ${id.id}`);
    if (id.vendor) lines.push(`Vendor (already drafted): ${id.vendor}`);
    if (id.sourcetypes?.length) lines.push(`Sourcetypes already listed for this entry; every logs[].sourcetype must be one of: ${id.sourcetypes.join(', ')}`);
  }
  lines.push(`Section: ${section}`, ask);
  return { system, user: lines.join('\n') };
}

// Key order of Goatpedia's templates/entry.yaml (commented keys included in their place).
const TEMPLATE_ORDER = ['id', 'name', 'short', 'vendor', 'category', 'status', 'tags', 'summary', 'sourcetypes', 'cveIds', 'aka',
  'updated', 'contributors', 'facts', 'placement', 'howItWorks', 'traffic', 'logs', 'cves', 'detections', 'optimizations', 'references', 'related'];

// Plain when YAML can read it back as the same string (`status: unreviewed`), quoted only when needed.
// YAML 1.1 rules, because Goatpedia reads entries with js-yaml: a bare 2026-12-08 would become a Date
// (its template quotes `updated:`), a bare yes/on a boolean. Multi-line strings stay JSON-quoted.
const scalar = (v: unknown): string =>
  typeof v !== 'string' ? String(v) : v.includes('\n') ? JSON.stringify(v) : stringifyYaml(v, { lineWidth: 0, version: '1.1' }).trimEnd();
const isScalar = (v: unknown) => v === null || typeof v !== 'object';

function emit(v: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  if (Array.isArray(v)) {
    if (!v.length) return [`${pad}[]`];
    const out: string[] = [];
    for (const item of v) {
      if (isScalar(item)) out.push(`${pad}- ${scalar(item)}`);
      else {
        const sub = emit(item, indent + 2);
        sub[0] = `${pad}- ${sub[0].slice(indent + 2)}`;
        out.push(...sub);
      }
    }
    return out;
  }
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
  if (!keys.length) return [`${pad}{}`];
  const out: string[] = [];
  for (const k of keys) {
    const val = obj[k];
    if (isScalar(val)) out.push(`${pad}${k}: ${scalar(val)}`);
    else if (Array.isArray(val) && !val.length) out.push(`${pad}${k}: []`);
    else if (!Array.isArray(val) && !Object.keys(val as object).length) out.push(`${pad}${k}: {}`);
    else out.push(`${pad}${k}:`, ...emit(val, indent + 2));
  }
  return out;
}

export function toEntryYaml(entry: DraftEntry, today: string = new Date().toISOString().slice(0, 10)): string {
  const e: Record<string, unknown> = { ...entry, contributors: ['pack-generator-draft'], updated: today, status: 'unreviewed' };
  const keys = [...TEMPLATE_ORDER.filter((k) => k in e), ...Object.keys(e).filter((k) => !TEMPLATE_ORDER.includes(k))];
  const ordered: Record<string, unknown> = {};
  for (const k of keys) if (e[k] !== undefined) ordered[k] = e[k];
  return emit(ordered, 0).join('\n') + '\n';
}

export interface DraftProblem { field: string; reason: string; kind?: 'privacy' }
export interface DraftCheck { ok: boolean; problems: DraftProblem[]; shareable?: false }

// Keep in step with Goatpedia's entry id rule (scripts/validate.mjs: kebab-case ids).
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * The shape the screen renders: every field search(), Browse and the article view read with a
 * string or array method. A draft that fails this would throw during render for every user of
 * the instance, so checkDraft reports it (and saveDraft refuses it) and mergeDrafts never lists it.
 */
export function draftShapeProblems(entry: unknown): DraftProblem[] {
  const problems: DraftProblem[] = [];
  const add = (field: string, reason: string) => problems.push({ field, reason });
  if (!isObj(entry)) { add('entry', 'a draft must be a mapping of fields'); return problems; }
  const e = entry;
  const optStr = (v: unknown, at: string) => { if (v !== undefined && v !== null && typeof v !== 'string') add(at, `${at} must be text`); };
  const optStrList = (v: unknown, at: string) => {
    if (v === undefined || v === null) return;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) add(at, `${at} must be a list of text`);
  };
  const optList = (v: unknown, at: string, each: (item: Record<string, any>, at: string) => void) => {
    if (v === undefined || v === null) return;
    if (!Array.isArray(v)) { add(at, `${at} must be a list`); return; }
    v.forEach((item, i) => (isObj(item) ? each(item, `${at}[${i}]`) : add(`${at}[${i}]`, `${at}[${i}] must be a mapping`)));
  };
  for (const f of ['name', 'vendor', 'summary'] as const) if (!isText(e[f])) add(f, `${f} is required text`);
  optStr(e.short, 'short');
  if (!Array.isArray(e.sourcetypes) || !e.sourcetypes.length) add('sourcetypes', 'sourcetypes must list at least one sourcetype');
  else optList(e.sourcetypes, 'sourcetypes', (s, at) => { if (!isText(s.st)) add(`${at}.st`, 'st is required text'); optStr(s.desc, `${at}.desc`); });
  optStrList(e.aka, 'aka');
  optStrList(e.tags, 'tags');
  optStrList(e.related, 'related');
  optStrList(e.cveIds, 'cveIds');
  optStrList(e.contributors, 'contributors');
  optList(e.logs, 'logs', (l, at) => {
    for (const f of ['type', 'sourcetype', 'format', 'sample'] as const) if (typeof l[f] !== 'string') add(`${at}.${f}`, `${f} is required text`);
    for (const f of ['desc', 'share', 'avg', 'pattern'] as const) optStr(l[f], `${at}.${f}`);
    for (const f of ['key', 'noise', 'fields'] as const) optStrList(l[f], `${at}.${f}`);
  });
  optList(e.detections, 'detections', (d, at) => {
    if (!isText(d.title)) add(`${at}.title`, 'title is required text');
    if (!Array.isArray(d.signals) || d.signals.some((x: unknown) => typeof x !== 'string')) add(`${at}.signals`, 'signals must be a list of text');
    for (const f of ['severity', 'why', 'kql'] as const) optStr(d[f], `${at}.${f}`);
    optStrList(d.mitre, `${at}.mitre`);
  });
  optList(e.optimizations, 'optimizations', (o, at) => {
    if (!isText(o.title)) add(`${at}.title`, 'title is required text');
    for (const f of ['saving', 'fn', 'how', 'expr'] as const) optStr(o[f], `${at}.${f}`);
    if (o.stream !== undefined && o.stream !== null && !isObj(o.stream)) add(`${at}.stream`, 'stream must be a mapping');
  });
  optList(e.howItWorks, 'howItWorks', (h, at) => { optStr(h.title, `${at}.title`); optStr(h.body, `${at}.body`); });
  if (e.placement !== undefined && e.placement !== null) {
    if (!isObj(e.placement)) add('placement', 'placement must be a mapping');
    else optList(e.placement.items, 'placement.items', (p, at) => { for (const f of ['slot', 'title', 'desc'] as const) optStr(p[f], `${at}.${f}`); });
  }
  if (e.traffic !== undefined && e.traffic !== null) {
    if (!isObj(e.traffic)) add('traffic', 'traffic must be a mapping');
    else {
      optStrList(e.traffic.handles, 'traffic.handles');
      optList(e.traffic.flow, 'traffic.flow', (f, at) => { optStr(f.step, `${at}.step`); optStr(f.desc, `${at}.desc`); });
    }
  }
  if (e.facts !== undefined && e.facts !== null) {
    if (!isObj(e.facts) || Object.values(e.facts).some((v) => v !== null && typeof v === 'object')) add('facts', 'facts must map names to text');
  }
  optList(e.cves, 'cves', (c, at) => { if (!isText(c.id)) add(`${at}.id`, 'id is required text'); });
  optList(e.references, 'references', (r, at) => { optStr(r.title, `${at}.title`); optStr(r.url, `${at}.url`); });
  return problems;
}

// Which section of the run wrote each top-level field (SECTIONS), for reporting what was dropped.
const SECTION_OF: Record<string, DraftSection> = {
  logs: 'logs', detections: 'detections', optimizations: 'optimizations',
  howItWorks: 'howItWorks+placement+traffic+facts', placement: 'howItWorks+placement+traffic+facts',
  traffic: 'howItWorks+placement+traffic+facts', facts: 'howItWorks+placement+traffic+facts',
};
// Lists whose bad items are dropped one by one, and the item fields an item cannot live without.
const ITEM_REQUIRED: Record<string, string[]> = {
  logs: ['type', 'sourcetype', 'format', 'sample'], detections: ['title', 'signals'], optimizations: ['title'],
  sourcetypes: ['st'], howItWorks: [], cves: ['id'], references: [],
};
// Without these there is no article to show: a shape problem here cannot be repaired.
const REQUIRED_TOP = new Set(['entry', 'name', 'vendor', 'summary', 'sourcetypes']);

/**
 * "A failed section is dropped and reported. It never blocks the sections that passed" (SPEC),
 * applied to shape: a badly shaped part of the draft is removed, smallest unit first, so the rest
 * still opens in the article view. A wrong-shaped optional field (`optimizations[2].stream` given as
 * text, `mitre` as a string) is removed from its item; an item missing what it needs (a detection
 * without `signals`) is dropped from its list; a wrong-shaped `placement`/`traffic`/`facts` is removed
 * whole. What is left in `problems` (name, vendor, summary, sourcetypes) has no repair: identity failed.
 * Pure: the input is not changed.
 */
export function repairDraftShape(entry: unknown): { entry: DraftEntry; dropped: DroppedSection[]; problems: DraftProblem[] } {
  const dropped: DroppedSection[] = [];
  if (!isObj(entry)) return { entry: entry as DraftEntry, dropped, problems: draftShapeProblems(entry) };
  const e: Record<string, any> = JSON.parse(JSON.stringify(entry));
  for (let pass = 0; pass < 3; pass++) {
    const problems = draftShapeProblems(e);
    const drop: Record<string, Set<number>> = {};
    let changed = false;
    for (const p of problems) {
      const m = /^([A-Za-z]+)(?:\[(\d+)\])?(?:\.([A-Za-z]+))?/.exec(p.field);
      if (!m) continue;
      const [, top, idxText, sub] = m;
      const section = SECTION_OF[top] || 'identity';
      const list = ITEM_REQUIRED[top];
      if (list && idxText !== undefined && Array.isArray(e[top])) {
        const i = Number(idxText);
        const item = e[top][i];
        if (sub && isObj(item) && !list.includes(sub)) {
          if (sub in item) { delete item[sub]; changed = true; dropped.push({ section, reason: `${top}[${i}].${sub} removed: ${p.reason}` }); }
        } else if (!(drop[top] ||= new Set()).has(i)) {
          drop[top].add(i);
          const label = isObj(item) && isText(item.title) ? ` (${item.title})` : isObj(item) && isText(item.type) ? ` (${item.type})` : '';
          dropped.push({ section, reason: `${top}[${i}]${label} dropped: ${p.reason}` });
        }
      } else if (!REQUIRED_TOP.has(top) && top in e) {
        delete e[top]; changed = true;
        dropped.push({ section, reason: `${top} dropped: ${p.reason}` });
      }
    }
    for (const [top, idx] of Object.entries(drop)) {
      e[top] = (e[top] as unknown[]).filter((_, i) => !idx.has(i));
      changed = true;
      if (!e[top].length && !REQUIRED_TOP.has(top)) delete e[top];
    }
    if (!changed) break;
  }
  return { entry: e as DraftEntry, dropped, problems: draftShapeProblems(e) };
}

/**
 * Every piece of text in a draft, with the path it sits at (`logs[0].sample`, `detections[1].kql`,
 * `facts.Default port`). Mapping keys count too: in the entry file a `facts` key is text like any
 * value. Numbers are included (a card number can be written as one); cycles are skipped.
 */
export function draftTexts(entry: unknown): { field: string; text: string }[] {
  const out: { field: string; text: string }[] = [];
  const seen = new Set<object>();
  const walk = (v: unknown, at: string) => {
    if (typeof v === 'string') { if (v) out.push({ field: at || 'entry', text: v }); return; }
    if (typeof v === 'number' || typeof v === 'bigint') { out.push({ field: at || 'entry', text: String(v) }); return; }
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${at}[${i}]`)); return; }
    for (const [k, x] of Object.entries(v)) {
      const field = at ? `${at}.${k}` : k;
      out.push({ field: `${field} (name)`, text: k });
      walk(x, field);
    }
  };
  walk(entry, '');
  return out;
}

// ── "A user-provided sample is a hint about structure only: never copy its values" (SPEC hard rule),
// enforced in code, not only in the prompt. The values a customer line would leak through a draft:
// non-documentation IPs, MACs, emails and hostnames, serial/SID/GUID-like ids, and whatever sits under
// an identity key (user, host, device, serial, …) even when it has no telltale shape (`user=jsmith`,
// `devname=FW-HQ`). Field NAMES are structure and stay allowed, as do documentation values
// (192.0.2.x, example.com) and generic words a synthetic line would use anyway (admin, root, -).

const IDENTITY_KEY = /^(?:s|d|src_?|dst_?|dest_?|source_?|target_?|client_?|server_?|remote_?|local_?|origin_?)?(?:user(?:_?name)?|usr|account(?:_?name)?|acct|login|uid|host(?:_?name)?|computer(?:_?name)?|device(?:_?name)?|dev(?:_?name|_?id)|dvc(?:_?host)?|serial(?:_?(?:no|num|number))?|sn|mac|email|mail|domain|workstation(?:_?name)?|machine(?:_?name)?|subject_?user_?name)$/i;
const GENERIC_VALUES = new Set(['-', 'n/a', 'na', 'none', 'null', 'nil', 'unknown', 'admin', 'administrator', 'root', 'system', 'localhost',
  'true', 'false', 'yes', 'no', 'guest', 'anonymous', 'local', 'default', 'any', 'all', 'test', 'user']);
const DOC_IP = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$|^(?:0|127|255)\./;
const DOC_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i;
const FILE_EXT = /\.(?:log|txt|exe|dll|sys|json|xml|html?|js|py|sh|ps1|bat|conf|cfg|ini|yaml|yml|csv|gz|zip)$/i;
const TIMESTAMPISH = /^\d{4}-\d{2}-\d{2}|^\d{1,2}:\d{2}(?::\d{2})?|^1\d{9}(?:\.?\d{3,6})?$/;
const VERSIONISH = /^[A-Za-z]+\/?v?\d+(?:\.\d+)*$/;

/** Is this token, by its shape alone, a value that identifies something (and is not a documentation value)? */
function identifyingShape(tok: string): boolean {
  const ip = tok.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/);
  if (ip) return !DOC_IP.test(ip[1]);
  if (/^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(tok)) return true;
  const email = tok.match(/^[^@\s]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})$/);
  if (email) return !DOC_DOMAIN.test(email[1]);
  if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(tok) && /\.[A-Za-z][A-Za-z-]{1,23}$/.test(tok) && tok.length >= 6) {
    return !DOC_DOMAIN.test(tok) && !FILE_EXT.test(tok);
  }
  if (TIMESTAMPISH.test(tok) || VERSIONISH.test(tok)) return false;
  if (tok.length >= 8 && /^[A-Za-z0-9_-]+$/.test(tok)) {
    const digits = (tok.match(/\d/g) || []).length;
    return digits >= 4 && digits / tok.length >= 0.4;
  }
  return false;
}

const trimTok = (t: string) => t.replace(/^[.:/\\]+|[.:/\\]+$/g, '');

/**
 * The values in a user-pasted sample that a draft must never repeat, plus each whole line
 * (≥ 20 characters) so a verbatim echo is caught even when no single value looks identifying.
 */
export function userSampleValues(sample: string | undefined): string[] {
  const text = String(sample || '');
  if (!text.trim()) return [];
  const out = new Set<string>();
  const names = new Set<string>();
  const keep = (v: string) => {
    const t = trimTok(v.trim());
    if (t.length >= 3 && !GENERIC_VALUES.has(t.toLowerCase()) && !names.has(t)) out.add(t);
  };
  // key=value / key: value / "key":"value" — the value under an identity key, whatever its shape.
  const PAIR = /"?([A-Za-z_][\w.-]*)"?\s*[=:]\s*(?:"([^"]*)"|'([^']*)'|([^\s,;|"'}\]]+))/g;
  for (const m of text.matchAll(PAIR)) {
    names.add(m[1]);
    const key = m[1].split('.').pop() || m[1];
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    if (IDENTITY_KEY.test(key) && !DOC_DOMAIN.test(val) && !DOC_IP.test(val) && !/^[^@\s]+@(?:[\w-]+\.)*example\.(?:com|org|net)$/i.test(val)) keep(val);
  }
  // Any token that identifies by its shape: IPs, MACs, emails, hostnames, serials, SIDs, GUIDs.
  for (const raw of text.split(/[\s"'=,;|<>()[\]{}]+/)) {
    for (const tok of new Set([trimTok(raw), trimTok(raw.replace(/^[^:]*:/, ''))])) {
      if (tok && !names.has(tok) && identifyingShape(tok)) keep(tok);
    }
  }
  for (const line of text.split(/\r?\n/)) if (line.trim().length >= 20) out.add(line.trim());
  return [...out];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const valueRe = (v: string) => new RegExp(`(?<![A-Za-z0-9_])${escapeRe(v)}(?![A-Za-z0-9_])`, 'gi');

/** The user-sample values (from userSampleValues) that appear in a piece of drafted text. */
export function copiedValues(text: string, values: string[]): string[] {
  if (!text || !values.length) return [];
  return values.filter((v) => valueRe(v).test(text));
}

/** Every place in a draft that repeats a value of the user's sample, with the path it sits at. */
export function copiedFromSample(entry: unknown, sample: string | undefined): { field: string; value: string }[] {
  const values = userSampleValues(sample);
  if (!values.length) return [];
  const out: { field: string; value: string }[] = [];
  for (const { field, text } of draftTexts(entry)) for (const value of copiedValues(text, values)) out.push({ field, value });
  return out;
}

function redactCopies(v: unknown, values: string[]): unknown {
  if (typeof v === 'string') return values.reduce((s, x) => s.replace(valueRe(x), 'redacted'), v);
  if (Array.isArray(v)) return v.map((x) => redactCopies(x, values));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [redactCopies(k, values) as string, redactCopies(x, values)]));
  }
  return v;
}

/**
 * Validate a drafted entry the way Goatpedia's own validator would. With `input` (the SE's form),
 * any value of `input.sample` that the draft repeats is a privacy problem too: it blocks sharing.
 */
export function checkDraft(entry: DraftEntry, categories: Record<string, unknown>, input?: Pick<DraftInput, 'sample'>): DraftCheck {
  const problems: DraftProblem[] = [];
  const add = (field: string, reason: string, kind?: 'privacy') => problems.push(kind ? { field, reason, kind } : { field, reason });
  const e = (isObj(entry) ? entry : {}) as Record<string, any>;
  problems.push(...draftShapeProblems(entry));
  // Keep in step with Goatpedia scripts/validate.mjs: id is kebab-case.
  if (typeof e.id !== 'string' || !KEBAB.test(e.id)) add('id', 'id must be kebab-case (lowercase words joined by hyphens)');
  // Keep in step with Goatpedia scripts/validate.mjs: category is a key of categories.json; `other` is only a fallback.
  if (e.category === 'other') add('category', 'category "other" is a placeholder: pick a real category');
  else if (!categories || !Object.prototype.hasOwnProperty.call(categories, e.category)) add('category', `unknown category "${e.category}"`);
  // Keep in step with Goatpedia scripts/validate.mjs: new drafts are never reviewed.
  if (e.status !== 'unreviewed') add('status', 'status must be "unreviewed"');
  const listed = new Set((Array.isArray(e.sourcetypes) ? e.sourcetypes : []).filter(isObj).map((s) => s.st));
  let leaked = false;
  const logs: any[] = Array.isArray(e.logs) ? e.logs : [];
  logs.forEach((l, i) => {
    const at = `logs[${i}]`;
    if (!isObj(l)) return; // reported by draftShapeProblems
    // Keep in step with Goatpedia scripts/validate.mjs: a log's sourcetype is listed under sourcetypes.
    if (!listed.has(l.sourcetype)) add(`${at}.sourcetype`, `sourcetype "${l.sourcetype}" is not listed under sourcetypes`);
    // Keep in step with Goatpedia site/parse.js: csv/tsv columns, text pattern.
    if ((l.format === 'csv' || l.format === 'tsv') && (!Array.isArray(l.fields) || !l.fields.length)) add(`${at}.fields`, `${l.format} needs fields, one name per column`);
    let names: string[] | null = null;
    try {
      const parsed = parseLog(l as Parameters<typeof parseLog>[0]);
      if (!parsed.length) throw new Error('no fields parsed');
      if ((l.format === 'csv' || l.format === 'tsv') && Array.isArray(l.fields) && l.fields.length && l.fields.length !== parsed.length) {
        add(`${at}.fields`, `${l.fields.length} field names for ${parsed.length} columns`);
      }
      names = parsed.map((p) => p.name);
    } catch (err) {
      add(`${at}.sample`, `sample does not parse as ${l.format}: ${(err as Error).message}`);
    }
    // Keep in step with Goatpedia scripts/validate.mjs: key and noise name parsed fields only.
    if (names) for (const k of ['key', 'noise'] as const) {
      for (const n of Array.isArray(l[k]) ? (l[k] as string[]) : []) if (!names.includes(n)) add(`${at}.${k}`, `${k} "${n}" is not a field the sample parses to`);
    }
  });
  // Keep in step with Goatpedia site/privacy.js (via goatpedia-privacy.ts) and its CI gate
  // (`scripts/requests.mjs scan entries/<id>.yaml`), which scans the WHOLE entry file: every
  // text value (and every mapping key) anywhere in the draft — detections, howItWorks, facts,
  // placement, traffic, optimizations, aka, tags, sourcetypes, references, … — not a field list.
  for (const { field, text } of draftTexts(entry)) {
    for (const hit of scan(text)) { leaked = true; add(field, `privacy: ${hit.label} found (${mask(hit.match)})`, 'privacy'); }
  }
  // SPEC hard rule: the user's sample is a structure hint only; a draft never repeats its values.
  for (const { field, value } of copiedFromSample(entry, input?.sample)) {
    leaked = true;
    add(field, `privacy: copies a value from your sample (${mask(value)}); samples must be synthetic`, 'privacy');
  }
  const out: DraftCheck = { ok: problems.length === 0, problems };
  if (leaked) out.shareable = false;
  return out;
}

export interface SectionResult { section: string; data?: unknown; error?: string }
export interface DroppedSection { section: string; reason: string }

const URL_KEYS = new Set(['url', 'href', 'link', 'references', 'cves', 'cveIds']);
function stripUrls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripUrls);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (!URL_KEYS.has(k)) o[k] = stripUrls(x);
    return o;
  }
  return v;
}

/** Merge per-section AI results into one entry. AI-written URLs and CVEs are removed; failed sections are listed, not fatal. */
export function sanitizeAppDraft(
  sections: SectionResult[] | Record<string, unknown>,
  input: DraftInput,
): { entry: DraftEntry; dropped: DroppedSection[] } {
  const list: SectionResult[] = Array.isArray(sections)
    ? sections
    : Object.entries(sections).map(([section, v]) => {
        const err = v && typeof v === 'object' && typeof (v as any).error === 'string' ? (v as any).error : undefined;
        return err ? { section, error: err } : { section, data: v };
      });
  const merged: Record<string, any> = {};
  const dropped: DroppedSection[] = [];
  for (const s of list) {
    const d = s.data;
    if (s.error || d === undefined || d === null || typeof d !== 'object') {
      dropped.push({ section: s.section, reason: s.error || 'no usable result' });
      continue;
    }
    const clean = stripUrls(d);
    const single = ['logs', 'detections', 'optimizations'].includes(s.section);
    if (single && Array.isArray(clean)) merged[s.section] = clean;
    else Object.assign(merged, clean);
  }
  const entry: Record<string, any> = { ...merged, status: 'unreviewed' };
  delete entry.cves;
  delete entry.cveIds;
  delete entry.references;
  // SPEC hard rule, enforced in code: the user's sample is a structure hint only. A drafted log that
  // repeats any of its values (or a whole line of it) is dropped and reported; a copied value anywhere
  // else in the draft is replaced. Only the draft is saved, so the pasted values never reach App KV.
  const values = userSampleValues(input.sample);
  if (values.length) {
    if (Array.isArray(entry.logs)) {
      const kept: unknown[] = [];
      entry.logs.forEach((l: unknown, i: number) => {
        const copied = new Set(draftTexts(l).flatMap(({ text }) => copiedValues(text, values)));
        if (!copied.size) { kept.push(l); return; }
        const type = isObj(l) && typeof l.type === 'string' && l.type ? ` (${l.type})` : '';
        dropped.push({ section: 'logs', reason: `logs[${i}]${type} copied ${copied.size} value${copied.size === 1 ? '' : 's'} from your sample (${[...copied].map(mask).join(', ')}); samples must be synthetic` });
      });
      if (kept.length) entry.logs = kept;
      else delete entry.logs;
    }
    const rest = copiedFromSample(entry, input.sample);
    if (rest.length) {
      const redacted = redactCopies(entry, values) as Record<string, unknown>;
      for (const k of Object.keys(entry)) delete entry[k];
      Object.assign(entry, redacted);
      dropped.push({ section: 'sample values', reason: `removed ${rest.length} value${rest.length === 1 ? '' : 's'} copied from your sample (${[...new Set(rest.map((r) => r.field))].join(', ')})` });
    }
  }
  const links = (input.links || []).filter((l) => /^https?:\/\//i.test(l));
  if (links.length) entry.references = links.map((url) => ({ title: url, url }));
  return { entry: entry as DraftEntry, dropped };
}

export const MAX_URL = 7800;

export function publishUrl(entry: DraftEntry): { url: string; tooLong: boolean } {
  const base = `https://github.com/wvdlinde-cribl/goatpedia/new/main?filename=entries/${entry.id}.yaml`;
  const full = `${base}&value=${encodeURIComponent(toEntryYaml(entry))}`;
  return full.length > MAX_URL ? { url: base, tooLong: true } : { url: full, tooLong: false };
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** The "Draft this source" form, as typed: every field is free text. */
export interface DraftForm { name: string; vendor: string; sourcetypes: string; format: string; links: string; sample: string; notes: string }

/** The empty form, with the name taken from the search the SE typed. */
export function emptyDraftForm(query: string): DraftForm {
  return { name: String(query || '').trim(), vendor: '', sourcetypes: '', format: '', links: '', sample: '', notes: '' };
}

/** Form text → DraftInput: sourcetypes and links split on commas, spaces or new lines; empty fields left out. */
export function toDraftInput(f: DraftForm): DraftInput {
  const list = (s: string) => String(s || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  const out: DraftInput = { name: String(f.name || '').trim() };
  const vendor = String(f.vendor || '').trim();
  if (vendor) out.vendor = vendor;
  const sts = list(f.sourcetypes);
  if (sts.length) out.sourcetypes = sts;
  const format = String(f.format || '').trim();
  if (format) out.format = format;
  const links = list(f.links);
  if (links.length) out.links = links;
  if (String(f.sample || '').trim()) out.sample = f.sample;
  const notes = String(f.notes || '').trim();
  if (notes) out.notes = notes;
  return out;
}

export interface Candidate { entry: Entry; reason: string; score: number }

/** "Did you mean": up to 3 existing entries (drafts included when lib has them) that the input may already be. */
export function findCandidates(lib: Library, input: DraftInput): Candidate[] {
  const entries = lib?.entries || [];
  const cats = lib?.categories || {};
  const found = new Map<string, Candidate>();
  const add = (e: Entry, reason: string, score: number) => {
    const cur = found.get(e.id);
    if (!cur || cur.score < score) found.set(e.id, { entry: e, reason, score });
  };
  for (const st of input.sourcetypes || []) {
    const q = String(st || '').trim().toLowerCase();
    if (!q) continue;
    for (const h of search(entries, cats, q)) {
      const hit = h.e.sourcetypes.find((s) => s.st.toLowerCase() === q);
      if (hit) add(h.e, `sourcetype match: ${hit.st}`, 100);
      else if (h.e.sourcetypes.some((s) => s.st.toLowerCase().includes(q))) add(h.e, `sourcetype match: ${q}`, 60);
    }
  }
  const nameQ = String(input.name || '').trim();
  if (nameQ) {
    for (const h of search(entries, cats, nameQ)) {
      const exact = [h.e.name, h.e.id, ...(h.e.aka || [])].some((n) => n.toLowerCase() === nameQ.toLowerCase());
      add(h.e, `${exact ? 'same' : 'matching'} name: ${h.e.name}`, exact ? 90 : 40 + Math.min(h.score, 10));
    }
  }
  const vendorQ = String(input.vendor || '').trim();
  if (vendorQ) {
    for (const h of search(entries, cats, vendorQ)) {
      if (h.e.vendor.toLowerCase() === vendorQ.toLowerCase()) add(h.e, `vendor match: ${h.e.vendor}`, 20);
    }
  }
  // Near spelling: whole strings, then tokens.
  const qs = [nameQ, vendorQ].filter(Boolean).map((s) => s.toLowerCase());
  const tokQ = qs.flatMap((s) => s.split(/[\s\-_:.]+/).filter((t) => t.length >= 3));
  for (const e of entries) {
    const names = [e.name, e.id, ...(e.aka || [])].map((n) => String(n).toLowerCase());
    let bestD = Infinity;
    for (const q of qs) for (const n of names) {
      const d = editDistance(q, n);
      if (d <= 2) bestD = Math.min(bestD, d);
    }
    for (const q of tokQ) for (const n of names) {
      for (const t of n.split(/[\s\-_:.]+/).filter(Boolean)) {
        const d = editDistance(q, t);
        if (d > 0 && d <= Math.min(2, Math.floor(q.length / 3))) bestD = Math.min(bestD, d + 0.5);
      }
    }
    if (bestD < Infinity) add(e, `similar name: ${e.name}`, 80 - bestD * 10);
  }
  return [...found.values()].sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name)).slice(0, 3);
}

export type LoadedDraft = { ok: true; entry: DraftEntry; check: DraftCheck } | { ok: false; error: string };

/** Parse a draft .yaml file the skill wrote and check it. Never throws; the entry is always shown as unreviewed. */
export function loadDraftYaml(text: string, categories: Record<string, unknown>): LoadedDraft {
  let doc: unknown;
  try { doc = parseYamlText(text); } catch (err) {
    return { ok: false, error: `That file is not valid YAML: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, error: 'That file is not a Goatpedia entry (expected a YAML mapping).' };
  const entry = { ...(doc as Record<string, unknown>), status: 'unreviewed' } as unknown as DraftEntry;
  return { ok: true, entry, check: checkDraft(entry, categories) };
}
