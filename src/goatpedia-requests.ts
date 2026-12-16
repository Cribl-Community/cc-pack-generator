/**
 * Goatpedia "Request a device" and "Request a change" — the Goatpedia site's own flow
 * (site/app.js in wvdlinde-cribl/goatpedia). The popup only builds a link to GitHub's
 * pre-filled issue form (.github/ISSUE_TEMPLATE/device-request.yml / change-request.yml),
 * opened in a new tab. The requester signs in to GitHub there and clicks Create, so GitHub
 * knows who asked and keeps robots out. No token, no proxy and nothing sent from the app:
 * the admin script (scripts/requests.mjs) and the process-*-requests skills read these
 * issues unchanged. Pure: no React, no network.
 */
import { REPO, type Entry } from './goatpedia';

/** GitHub refuses much longer issue links (the site uses the same limit). */
export const MAX_FORM_URL = 7800;

export const DEVICE_FIELDS = [
  ['device', 'Device or sourcetype', 'input', 'e.g. Palo Alto Networks NGFW, or pan:traffic', true],
  ['vendor', 'Vendor', 'input', 'e.g. Palo Alto Networks', false],
  ['category', 'Category', 'select', '', false],
  ['sourcetypes', 'Sourcetypes', 'textarea', 'One per line, if you know them', false],
  ['format', 'Log format and transport', 'input', 'e.g. CSV over syslog, JSON via HTTPS API, CEF', false],
  ['links', 'Vendor documentation', 'textarea', 'Links to the log or field reference, one per line', false],
  ['sample', 'Sample event', 'textarea', 'Synthetic or fully redacted only', false],
  ['notes', 'Anything else', 'textarea', 'Versions, use case, detections or savings you care about', false],
] as const;
export type DeviceField = (typeof DEVICE_FIELDS)[number][0];
export type DeviceValues = Partial<Record<DeviceField, string>>;

/** The device-request.yml form, pre-filled: one query parameter per field id. */
export function deviceFormUrl(v: DeviceValues): string {
  const p = new URLSearchParams({ template: 'device-request.yml', title: `[Device request] ${String(v.device || '').trim()}` });
  for (const [id] of DEVICE_FIELDS) if (v[id]?.trim()) p.set(id, v[id]!.trim());
  return `${REPO}/issues/new?${p}`;
}

export interface ChangeItem { part: string; wrong: string; right?: string }

/** The parts of one article a reader can flag, grouped as on the site. */
export function changeParts(e: Entry): { group: string; items: string[] }[] {
  const g = (group: string, items: string[]) => (items.length ? [{ group, items }] : []);
  return [
    ...g('Article', ['Summary', 'Name and aliases', 'Vendor', 'Category', 'Logo']),
    ...g('Overview', ['Sourcetypes', 'Key facts', 'How it works']),
    ...g('Network & traffic', e.placement ? ['Network placement', 'Traffic it handles', 'Packet flow'] : []),
    ...g('Logs', (e.logs || []).map((l) => `Logs › ${l.type}`)),
    ...g('Vulnerabilities', [...(e.cves || []).map((v) => `CVE › ${v.id}`), 'Vulnerabilities › a CVE is missing']),
    ...g('Detect', [...(e.detections || []).map((d) => `Detection › ${d.title}`), 'Detections › a detection is missing']),
    ...g('Optimize', (e.optimizations || []).map((o) => `Optimization › ${o.title}`)),
    ...g('Other', ['References', 'Something else']),
  ];
}

/** The Changes field, in the layout the goatpedia requests script parses. */
export function changesText(items: ChangeItem[]): string {
  return items.map((x) => `#### ${x.part}\nWhat is not correct: ${x.wrong.trim()}${x.right?.trim() ? `\nWhat it should be: ${x.right.trim()}` : ''}`).join('\n\n');
}

export function changeTitle(e: Entry, items: ChangeItem[]): string {
  const parts = items.map((x) => x.part);
  return `[Change request] ${e.name}: ${parts.slice(0, 3).join(', ')}${parts.length > 3 ? ` +${parts.length - 3}` : ''}`;
}

/** The change-request.yml form, pre-filled (fields article, parts, changes, sources). */
export function changeFormUrl(e: Entry, items: ChangeItem[], sources: string): string {
  const p = new URLSearchParams({ template: 'change-request.yml', title: changeTitle(e, items), article: e.id, parts: items.map((x) => x.part).join('\n'), changes: changesText(items) });
  if (sources.trim()) p.set('sources', sources.trim());
  return `${REPO}/issues/new?${p}`;
}
