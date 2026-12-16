// Splunk TA modal, step 1 logic (testable, no React). The UI is src/SplunkTaModal.tsx.
import { readTa, type TaFile } from './splunk-ta';

export const TA_ZIP_MESSAGE = 'A .zip cannot be read here: unzip it and drop the folder, or paste the files.';

export type TaSlotState = { props: boolean; transforms: boolean; eventtypesTags: boolean; lookups: boolean };

/** Which of the four slots hold something (props, transforms, eventtypes+tags, lookups). */
export function taSlotState(files: TaFile[]): TaSlotState {
  const inv = readTa(files || []);
  const has = (role: string) => inv.files.some(f => f.role === role);
  return {
    props: has('props'),
    transforms: has('transforms'),
    eventtypesTags: has('eventtypes') || has('tags'),
    lookups: inv.lookups.length > 0,
  };
}

/** Props stanzas that name a sourcetype: not [default], not [source::...] / [host::...]. */
export function taPropsSourcetypes(files: TaFile[]): string[] {
  return readTa(files || []).conf.props
    .filter(s => s.name && s.name !== 'default' && !s.name.includes('::'))
    .map(s => s.name);
}

/** Next is enabled only when props.conf holds at least one sourcetype stanza. */
export function taNextEnabled(files: TaFile[]): boolean {
  return taPropsSourcetypes(files).length > 0;
}

export function isZipName(name: string): boolean {
  return /\.zip$/i.test(name);
}

export function isTaArchiveName(name: string): boolean {
  return /\.(spl|tgz|tar\.gz)$/i.test(name);
}

/** "47/50 events · 1 lookup missing"; the lookup part is omitted when none are missing. */
export function taCoverageString(matched: number, total: number, missingLookups: number): string {
  const base = `${matched}/${total} events`;
  return missingLookups > 0 ? `${base} · ${missingLookups} lookup${missingLookups === 1 ? '' : 's'} missing` : base;
}

/** Picker row: the sourcetype, its sample match, and "(transforms to X)" for a rewrite-only stanza. */
export function taPickerLabel(r: { sourcetype: string; matched: number; total: number; specific?: number; generic?: boolean; rewritesTo?: string[] }): string {
  const rewrite = r.rewritesTo && r.rewritesTo.length ? ` (transforms to ${r.rewritesTo.join(', ')})` : '';
  const spec = r.matched && r.specific !== undefined && !r.generic ? `, ${Math.round(r.specific)} TA fields each` : '';
  return `${r.sourcetype}${rewrite} — ✓ ${r.matched} of ${r.total} sample events match${spec}${r.generic ? ' (automatic key=value only)' : ''}`;
}

export const TA_MODE_SPLUNK = 'Splunk parses (TA installed)';
export const TA_MODE_CRIBL = 'Cribl pre-parses (no TA needed)';
/** Kept for older drafts' wording; both Cribl pre-parse modes are built since spec 301. */
export const TA_MODE_CRIBL_NOTE = 'coming in a later build';
/** Spec 301: how the pack uses the TA. Stored as these keys; older drafts stored TA_MODE_SPLUNK. */
export type TaMode = 'splunk' | 'extract' | 'full';
export const TA_MODE_EXTRACT = 'Cribl pre-parses: Extract only — the TA enriches in Splunk';
export const TA_MODE_FULL = 'Cribl pre-parses: Everything — no TA needed';
export function taModeOf(mode?: string | null): TaMode {
  return mode === 'extract' || mode === 'full' ? mode : 'splunk';
}
export function taModeLabel(mode?: string | null): string {
  const m = taModeOf(mode);
  return m === 'extract' ? TA_MODE_EXTRACT : m === 'full' ? TA_MODE_FULL : TA_MODE_SPLUNK;
}

/**
 * The sourcetype the TA screen starts on: one already picked there wins; then the source's own
 * sourcetype when the TA defines it (that is what the user's inputs set, even when the sample does
 * not trigger its extractions; generic key=value stanzas otherwise tie and win, e.g.
 * Linux:SELinuxConfig over auditd in the Unix TA); then the best match. The match count stays on screen.
 */
export function initialTaSourcetype(ranks: { sourcetype: string; matched: number }[], initial?: string | null, preferred?: string | null): string {
  if (initial && ranks.some(r => r.sourcetype === initial)) return initial;
  if (preferred && ranks.some(r => r.sourcetype === preferred)) return preferred;
  return ranks[0]?.sourcetype || '';
}

/** Card lines under the FROM YOUR TA badge. */
export function taCardLines(a: { name?: string | null; version?: string | null; sourcetype: string; matched: number; total: number; missingLookups: number; mode?: string | null }) {
  return {
    badge: 'FROM YOUR TA',
    ta: `${a.name || 'Splunk TA'}${a.version ? ` v${a.version}` : ''}`,
    sourcetype: a.sourcetype,
    mode: taModeLabel(a.mode),
    coverage: taCoverageString(a.matched, a.total, a.missingLookups),
  };
}

/** What finishing the modal hands back: the TA files plus the chosen sourcetype, index and card facts. */
export type TaSelection = {
  files: TaFile[];
  sourcetype: string;
  index?: string;
  indexTimeKeys: string[];
  name: string | null;
  version: string | null;
  matched: number;
  total: number;
  missingLookups: number;
  /** Spec 104: a literal Splunk source for every event, or the Windows channel per event. */
  source?: string;
  sourceFromEvent?: boolean;
  /** Spec 300: index-time keys switched off in View mapping. */
  indexTimeOff?: string[];
  /** Spec 301: how the pack uses the TA. */
  mode?: TaMode;
  /** Pre-parse modes: TA fields as indexed fields beside the original _raw (default), or JSON in _raw. */
  output?: 'indexed' | 'json';
};

/** A paste would overwrite a file the modal already holds, so ask first. */
export function taPasteNeedsConfirm(existing: TaFile[], incoming: TaFile): boolean {
  return (existing || []).some(f => f.path === incoming.path && f.text.trim() !== '');
}

export const TA_RANK_TIED_TEXT = 'These sourcetypes fit the sample equally well. Pick the one your inputs.conf or forwarder sets:';
export const TA_RANK_NONE_TEXT = 'No sourcetype in this TA fits the sample. Check that the sample and the TA are for the same product and format.';
export const TA_SOURCE_FROM_EVENT_LABEL = 'From each event (Windows channel)';
export const TA_SOURCE_LEAVE_LABEL = 'Set by my input (leave as is)';
export const TA_DELIVERY_NOTE = 'Send to a Splunk HEC destination on /services/collector/event?auto_extract_timestamp=true with System fields set to none.';
