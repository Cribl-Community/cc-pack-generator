// "What reads this data?" — the extra wizard step of "Optimize, but stay parser-safe" (spec 299).
// Pure state logic (no React); the UI is src/UsageReadsStep.tsx.
// Privacy: everything here is customer content (dashboards, searches, macros). It lives only in
// browser state and the wizard draft (`state.usageOptimization.inputs` + the parsed `refs`); it is
// parsed here, in the browser, and never goes to AI, the pools, score events or logs.
import {
  consumerReferences, crowdstrikeDashboardEntries, dashboardEntries, savedSearchEntries, splitQueryBlocks,
} from './usage-intake';
import { readMacros, type UsageRefs } from './usage-references';
import type { WizardState } from './types';

export const USAGE_MODE_LABEL = 'Optimize, but stay parser-safe';
export const USAGE_STEP_TITLE = 'What reads this data?';
export const USAGE_ES_NOTE = 'Enterprise Security reads through data models. Add the correlation searches too, even the ones that never mention the sourcetype.';
export const USAGE_NOTHING_TO_ADD = 'Nothing to add';
export const USAGE_NAME_CONSUMERS = 'name consumers in the README';

export type UsageVariant = 'splunk' | 'crowdstrike';
export type UsageBox = 'dashboards' | 'savedsearches' | 'macros' | 'searches' | 'cs_dashboards' | 'cs_queries';
export type UsageInputFile = { box: UsageBox; name: string; text: string };
/** The step's raw inputs: dropped files are kept one by one (never joined), pastes per box. */
export type UsageInputs = { files: UsageInputFile[]; paste: Partial<Record<UsageBox, string>> };
export type UsageOptimizationState = NonNullable<WizardState['usageOptimization']>;

export type UsageBoxSpec = { box: UsageBox; label: string; accept: string | null; drop: string | null; paste: string };
export const USAGE_BOXES: Record<UsageVariant, UsageBoxSpec[]> = {
  splunk: [
    { box: 'dashboards', label: 'Dashboards', accept: '.xml,.json', drop: 'Drop dashboards (.xml Simple XML, .json Dashboard Studio)', paste: 'Or paste one dashboard' },
    { box: 'savedsearches', label: 'savedsearches.conf', accept: '.conf', drop: 'Drop savedsearches.conf', paste: 'Or paste savedsearches.conf' },
    { box: 'macros', label: 'macros.conf', accept: '.conf', drop: 'Drop macros.conf', paste: 'Or paste macros.conf' },
    { box: 'searches', label: 'Searches', accept: null, drop: null, paste: 'Searches (blocks separated by a blank line, or a CSV export with a "search" column)' },
  ],
  crowdstrike: [
    { box: 'cs_dashboards', label: 'Dashboard exports', accept: '.yaml,.yml,.json', drop: 'Drop CrowdStrike dashboard exports (YAML/JSON; every queryString is read)', paste: 'Or paste one dashboard export' },
    { box: 'cs_queries', label: 'Queries', accept: null, drop: null, paste: 'Queries (blocks separated by a blank line)' },
  ],
};

const ACCEPT_RE: Partial<Record<UsageBox, RegExp>> = {
  dashboards: /\.(xml|json)$/i,
  savedsearches: /\.conf$/i,
  macros: /\.conf$/i,
  cs_dashboards: /\.(ya?ml|json)$/i,
};

/** The variants a destination list asks for: Splunk for splunk_ta, CrowdStrike for nextgen_parser. */
export function usageVariants(destFormats: readonly string[]): UsageVariant[] {
  const out: UsageVariant[] = [];
  if (destFormats.includes('splunk_ta')) out.push('splunk');
  if (destFormats.includes('nextgen_parser')) out.push('crowdstrike');
  return out;
}

/** The card offers the mode (enabled) only on splunk_ta and nextgen_parser cards. */
export function usageModeAvailable(fmt: string): boolean {
  return fmt === 'splunk_ta' || fmt === 'nextgen_parser';
}

/** The extra step is in the flow: the mode is on and a splunk_ta / nextgen_parser card is there. */
export function usageStepApplies(state: Pick<WizardState, 'usageOptimization' | 'destFormats'>): boolean {
  return !!state.usageOptimization?.enabled && usageVariants(state.destFormats || []).length > 0;
}

export function emptyUsageInputs(): UsageInputs {
  return { files: [], paste: {} };
}

/** Choose / clear the mode. The route defaults to the original line; names stay off until ticked.
 *  Cleanup (drop empty / null / N/A / whitespace-only values) is half of the mode, so it starts ON;
 *  a user who unticks it keeps that choice when the mode is switched off and on again. */
export function setUsageMode(u: WizardState['usageOptimization'], on: boolean): UsageOptimizationState {
  if (!on) return { ...(u || {}), enabled: false };
  const cleanup = u?.cleanup ?? !u?.keepEmptyVals;
  return {
    ...(u || {}), enabled: true, select: u?.select || 'original', nameConsumers: !!u?.nameConsumers,
    cleanup, keepEmptyVals: !cleanup, cleanupOnly: !!u?.cleanupOnly,
  };
}

export const USAGE_DROP_EMPTY = 'Drop empty values (empty, null, N/A, whitespace-only)';
export const USAGE_CLEANUP_ONLY = 'Cleanup only: keep every field, drop only empty values';

/** Tick / untick "Drop empty values". Off = keep empty values (`keepEmptyVals`), and so no cleanup. */
export function setUsageCleanup(u: WizardState['usageOptimization'], on: boolean): UsageOptimizationState {
  return { ...(u || { enabled: true }), cleanup: on, keepEmptyVals: !on, ...(on ? {} : { cleanupOnly: false }) };
}

/** Tick / untick "Cleanup only": no field is dropped, only empty values (which turns cleanup on). */
export function setUsageCleanupOnly(u: WizardState['usageOptimization'], on: boolean): UsageOptimizationState {
  return { ...(u || { enabled: true }), cleanupOnly: on, ...(on ? { cleanup: true, keepEmptyVals: false } : {}) };
}

export function usageFileAccepted(box: UsageBox, name: string): boolean {
  const re = ACCEPT_RE[box];
  return !re || re.test(name || '');
}

/** Add several files to a box at once (all of them, in order). Wrong-type files are reported, not added. */
export function addUsageFiles(
  inputs: UsageInputs | undefined, box: UsageBox, files: { name: string; text: string }[],
): { inputs: UsageInputs; rejected: string[] } {
  const base = inputs || emptyUsageInputs();
  const ok = files.filter(f => usageFileAccepted(box, f.name));
  const rejected = files.filter(f => !usageFileAccepted(box, f.name)).map(f => f.name);
  return { inputs: { ...base, files: [...base.files, ...ok.map(f => ({ box, name: f.name, text: f.text }))] }, rejected };
}

export function removeUsageFile(inputs: UsageInputs | undefined, index: number): UsageInputs {
  const base = inputs || emptyUsageInputs();
  return { ...base, files: base.files.filter((_, i) => i !== index) };
}

export function setUsagePaste(inputs: UsageInputs | undefined, box: UsageBox, text: string): UsageInputs {
  const base = inputs || emptyUsageInputs();
  return { ...base, paste: { ...base.paste, [box]: text } };
}

const texts = (inputs: UsageInputs, box: UsageBox): string[] => {
  const out = (inputs.files || []).filter(f => f.box === box).map(f => f.text);
  const p = inputs.paste?.[box];
  if (p && p.trim()) out.push(p);
  return out;
};

/** Parse every input in the browser into one UsageRefs per consumer query. */
export function usageRefsFromInputs(inputs: UsageInputs | undefined): UsageRefs[] {
  if (!inputs) return [];
  const macros = texts(inputs, 'macros').flatMap(t => readMacros(t));
  const spl = [
    ...texts(inputs, 'dashboards').flatMap(t => dashboardEntries(t)),
    ...texts(inputs, 'savedsearches').flatMap(t => savedSearchEntries(t)),
    ...texts(inputs, 'searches').flatMap(t => splitQueryBlocks(t).map(query => ({ query }))),
  ];
  const cql = [
    ...texts(inputs, 'cs_dashboards').flatMap(t => crowdstrikeDashboardEntries(t)),
    ...texts(inputs, 'cs_queries').flatMap(t => splitQueryBlocks(t).map(query => ({ query }))),
  ];
  return [...consumerReferences(spl, 'spl', macros), ...consumerReferences(cql, 'cql')];
}

/** New inputs → the stored state: inputs kept as they are, refs re-derived from ALL of them. */
export function withUsageInputs(u: WizardState['usageOptimization'], inputs: UsageInputs): UsageOptimizationState {
  const refs = usageRefsFromInputs(inputs);
  return { ...(u || { enabled: true }), inputs, refs, nothingToAdd: refs.length ? false : !!u?.nothingToAdd };
}

/** Tick / untick "Nothing to add" (only meaningful while no consumer query was added). */
export function setUsageNothingToAdd(u: WizardState['usageOptimization'], on: boolean): UsageOptimizationState {
  return { ...(u || { enabled: true }), nothingToAdd: on };
}

export function usageNothingNote(variants: UsageVariant[]): string {
  const who = variants.length === 2 ? 'the TA and the parser read' : variants[0] === 'crowdstrike' ? 'the parser reads' : 'the TA reads';
  return `Nothing to add: the optimized pipeline keeps everything ${who} itself, and the README says so.`;
}

export type UsageStepSummary = { queries: number; files: number; canProceed: boolean; note: string | null };

/** Next needs at least one consumer query, or "Nothing to add" ticked. */
export function usageStepSummary(u: WizardState['usageOptimization'], destFormats: readonly string[]): UsageStepSummary {
  const queries = (u?.refs || []).length;
  const files = (u?.inputs?.files || []).length;
  const nothing = !!u?.nothingToAdd && queries === 0;
  return {
    queries, files,
    canProceed: queries > 0 || nothing,
    note: nothing ? usageNothingNote(usageVariants(destFormats)) : null,
  };
}
