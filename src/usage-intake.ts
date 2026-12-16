// Consumer intake: pure text -> query strings. No AI, network or node: imports.
import { parse as parseYaml } from 'yaml';
import { parseConf } from './splunk-ta';
import { cqlReferences, splReferences, type UsageMacro, type UsageRefs } from './usage-references';

const stripTokens = (q: string): string => q.replace(/\$[^$\s]+\$/g, '*');

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlQueries(text: string): string[] {
  const out: string[] = [];
  const re = /<query(?:\s[^>]*)?>([\s\S]*?)<\/query\s*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let body = m[1];
    const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(body);
    body = cdata ? cdata[1] : decodeEntities(body);
    body = body.trim();
    if (body) out.push(body);
  }
  return out;
}

function studioQueries(text: string): string[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const ds = (doc as { dataSources?: unknown } | null)?.dataSources;
  if (!ds || typeof ds !== 'object') return null;
  const out: string[] = [];
  for (const v of Object.values(ds as Record<string, unknown>)) {
    const q = (v as { options?: { query?: unknown } } | null)?.options?.query;
    if (typeof q === 'string' && q.trim()) out.push(q.trim());
  }
  return out;
}

export function dashboardQueries(text: string): string[] {
  const t = (text || '').trim();
  let qs: string[] = [];
  if (t.startsWith('{')) qs = studioQueries(t) ?? [];
  else qs = xmlQueries(t);
  return qs.map(stripTokens);
}

export function savedSearchQueries(confText: string): string[] {
  const out: string[] = [];
  for (const s of parseConf(confText || '').stanzas) {
    const q = s.keys.search;
    if (typeof q === 'string' && q.trim()) out.push(q.trim());
  }
  return out;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let f = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          f += '"';
          i++;
        } else q = false;
      } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(f);
      f = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f);
      rows.push(row);
      row = [];
      f = '';
    } else f += c;
  }
  if (f !== '' || row.length) {
    row.push(f);
    rows.push(row);
  }
  return rows;
}

export function splitQueryBlocks(text: string): string[] {
  const src = (text || '').replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  if (firstLine.includes(',') || /^\s*"?search"?\s*$/i.test(firstLine)) {
    const rows = parseCsv(src);
    const idx = rows.length ? rows[0].findIndex((h) => h.trim().toLowerCase() === 'search') : -1;
    if (idx >= 0) {
      return rows
        .slice(1)
        .map((r) => (r[idx] ?? '').trim())
        .filter(Boolean);
    }
  }
  return src
    .split(/\r?\n(?:[ \t]*\r?\n)+/)
    .map((b) => b.trim())
    .filter(Boolean);
}

/** A dashboard's own title: Simple XML `<label>`, Dashboard Studio `title`, or a YAML/JSON `name`. */
export function dashboardTitle(text: string): string | undefined {
  const t = (text || '').trim();
  if (t.startsWith('{')) {
    try {
      const doc = JSON.parse(t) as { title?: unknown; name?: unknown };
      const v = typeof doc?.title === 'string' ? doc.title : typeof doc?.name === 'string' ? doc.name : '';
      return v.trim() || undefined;
    } catch {
      return undefined;
    }
  }
  const m = /<label(?:\s[^>]*)?>([\s\S]*?)<\/label\s*>/.exec(t);
  if (m) return decodeEntities(m[1]).trim() || undefined;
  const y = /^name:\s*["']?(.+?)["']?\s*$/m.exec(t);
  return y ? y[1].trim() || undefined : undefined;
}

/** savedsearches.conf → one entry per stanza: its name (the saved search's title) and its search. */
export function savedSearchEntries(confText: string): { title: string; query: string }[] {
  const out: { title: string; query: string }[] = [];
  for (const s of parseConf(confText || '').stanzas) {
    const q = s.keys.search;
    if (typeof q === 'string' && q.trim()) out.push({ title: s.name, query: q.trim() });
  }
  return out;
}

/**
 * Where consumer references are read: one `UsageRefs` per query, carrying its consumer's title
 * (dashboard label / saved-search stanza name) when there is one. The title is customer content:
 * it stays in browser state and the wizard draft, and only the README shows it, on opt-in.
 */
export function consumerReferences(
  entries: { title?: string; query: string }[],
  lang: 'spl' | 'cql',
  macros?: UsageMacro[],
): UsageRefs[] {
  return entries.filter(e => e && typeof e.query === 'string' && e.query.trim()).map(e => {
    const refs = lang === 'cql' ? cqlReferences(e.query) : splReferences(e.query, macros);
    const title = typeof e.title === 'string' ? e.title.trim() : '';
    return title ? { ...refs, title } : refs;
  });
}

/** A dashboard export → its queries, each titled with the dashboard's title. */
export function dashboardEntries(text: string): { title?: string; query: string }[] {
  const title = dashboardTitle(text);
  return dashboardQueries(text).map(query => (title ? { title, query } : { query }));
}

/** A CrowdStrike (LogScale / NG SIEM) dashboard export, YAML or JSON → every `queryString` in it. */
export function crowdstrikeDashboardQueries(text: string): string[] {
  const t = (text || '').trim();
  if (!t) return [];
  let doc: unknown;
  try {
    doc = t.startsWith('{') || t.startsWith('[') ? JSON.parse(t) : parseYaml(t);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'queryString' && typeof x === 'string') { if (x.trim()) out.push(x.trim()); }
      else walk(x);
    }
  };
  walk(doc);
  return out;
}

/** A CrowdStrike dashboard export → its queries, each titled with the dashboard's name. */
export function crowdstrikeDashboardEntries(text: string): { title?: string; query: string }[] {
  const title = dashboardTitle(text);
  return crowdstrikeDashboardQueries(text).map(query => (title ? { title, query } : { query }));
}

export function recommendedSplunkQueries(sourcetype: string): string[] {
  const st = sourcetype;
  return [
    `| rest /servicesNS/-/-/saved/searches splunk_server=local | search search="*${st}*" | table title search`,
    `| rest /servicesNS/-/-/data/ui/views splunk_server=local | search eai:data="*${st}*" | table title eai:data`,
    `index=_audit action=search info=granted search="*${st}*" earliest=-30d | stats count by search | sort - count | head 1000`,
  ];
}
