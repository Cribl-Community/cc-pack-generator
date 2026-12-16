/**
 * Pack-build wizard draft: survives refresh and accidental navigation for
 * Build pack flow, Modify existing pack, Create new pack, and Post-processing.
 * Batch and Demo use their own checkpoint models.
 */
import type { WizardState } from './types';
import type { FlowPpState } from './flow-builder';
import { getRunMode } from './run-mode';
import { safeGetItem, safeRemoveItem, safeSetItemDurable } from './safe-storage';
import { getApiBase } from './sample-io';
import { isBusyStep } from './wizard-steps';

export const WIZARD_DRAFT_VERSION = 1;
export const WIZARD_DRAFT_KV_KEY = 'wizard-draft/active';
export const WIZARD_DRAFT_LS_KEY = 'wizard-draft';

export type PackModeDraft = 'flow' | 'add-pipeline' | 'experiment' | 'post-process';

export interface WizardDraftDocument {
  version: typeof WIZARD_DRAFT_VERSION;
  updatedAt: number;
  packMode: PackModeDraft;
  step: string;
  /** Set when the user refreshed or closed the tab during a busy build/deploy step. */
  interruptedOnBusy?: boolean;
  state: WizardState;
  sourcetype: string;
  customSourcetype: string;
  isCustomSourcetype: boolean;
  customConfirmed: boolean;
  confirmedFormat: string;
  selectedGroup: string;
  selectedPackId: string;
  addImproveAction: 'add' | 'optimize' | null;
  optimizePipelineId: string;
  optimizeGoals: { sample: boolean; extraction: boolean; mapping: boolean; optimization: boolean };
  optimizeGuidance: string;
  flowOptimize: Record<string, boolean>;
  flowSrcRules: Record<string, boolean>;
  flowOcsfKeepRaw: boolean;
  flowOverwrite: boolean;
  flowPpOverwrite: boolean;
  flowNameEdited: boolean;
  flowPp: FlowPpState;
  allowCodeFunctions: boolean;
  createDatagen: boolean;
  autoValidate: boolean;
  reductionToggles: Record<string, boolean>;
  ppSourceFormat: string;
  ppDestFormat: string;
  ppSchema: string;
}

const PERSIST_MODES = new Set<PackModeDraft>(['flow', 'add-pipeline', 'experiment', 'post-process']);

export function isPackBuildDraftMode(packMode: string): packMode is PackModeDraft {
  return PERSIST_MODES.has(packMode as PackModeDraft);
}

/** Form steps worth saving; busy/result screens are not written as the live step. */
export function shouldPersistWizardDraft(step: string, packMode: string): boolean {
  if (step === 'mode' || !isPackBuildDraftMode(packMode)) return false;
  if (isBusyStep(step)) return false;
  const done = new Set(['experiment-done', 'done', 'optimize-done']);
  return !done.has(step);
}

/** Where to land after Resume when the draft was captured mid-build. */
export function wizardResumeStepAfterInterrupt(mode: PackModeDraft, interruptedStep: string): string {
  switch (interruptedStep) {
    case 'experiment-running':
      return mode === 'flow' ? 'destination' : 'experiment-setup';
    case 'deploying':
      return mode === 'post-process' ? 'pp-formats' : 'review';
    case 'optimize-running':
      return 'optimize-goals';
    default:
      return mode === 'flow' ? 'destination' : 'source';
  }
}

/** The flow no longer asks for the group first: a flow draft saved on select-group resumes on source. */
export function wizardResumeStep(mode: PackModeDraft, step: string): string {
  return mode === 'flow' && step === 'select-group' ? 'source' : step;
}

export function wizardDraftLabel(packMode: PackModeDraft): string {
  switch (packMode) {
    case 'flow': return 'Build pack flow';
    case 'add-pipeline': return 'Modify existing pack';
    case 'experiment': return 'Create new pack';
    case 'post-process': return 'Post-processing pack';
  }
}

export interface SerializeWizardDraftInput {
  packMode: PackModeDraft;
  step: string;
  state: WizardState;
  sourcetype: string;
  customSourcetype: string;
  isCustomSourcetype: boolean;
  customConfirmed: boolean;
  confirmedFormat: string;
  selectedGroup: string;
  selectedPackId: string;
  addImproveAction: 'add' | 'optimize' | null;
  optimizePipelineId: string;
  optimizeGoals: WizardDraftDocument['optimizeGoals'];
  optimizeGuidance: string;
  flowOptimize: Record<string, boolean>;
  flowSrcRules: Record<string, boolean>;
  flowOcsfKeepRaw: boolean;
  flowOverwrite: boolean;
  flowPpOverwrite: boolean;
  flowNameEdited: boolean;
  flowPp: FlowPpState;
  allowCodeFunctions: boolean;
  createDatagen: boolean;
  autoValidate: boolean;
  reductionToggles: Record<string, boolean>;
  ppSourceFormat: string;
  ppDestFormat: string;
  ppSchema: string;
}

export function serializeWizardDraft(input: SerializeWizardDraftInput): WizardDraftDocument {
  return {
    version: WIZARD_DRAFT_VERSION,
    updatedAt: Date.now(),
    packMode: input.packMode,
    step: input.step,
    state: { ...input.state },
    sourcetype: input.sourcetype,
    customSourcetype: input.customSourcetype,
    isCustomSourcetype: input.isCustomSourcetype,
    customConfirmed: input.customConfirmed,
    confirmedFormat: input.confirmedFormat,
    selectedGroup: input.selectedGroup,
    selectedPackId: input.selectedPackId,
    addImproveAction: input.addImproveAction,
    optimizePipelineId: input.optimizePipelineId,
    optimizeGoals: { ...input.optimizeGoals },
    optimizeGuidance: input.optimizeGuidance,
    flowOptimize: { ...input.flowOptimize },
    flowSrcRules: { ...input.flowSrcRules },
    flowOcsfKeepRaw: input.flowOcsfKeepRaw,
    flowOverwrite: input.flowOverwrite,
    flowPpOverwrite: input.flowPpOverwrite,
    flowNameEdited: input.flowNameEdited,
    flowPp: { ...input.flowPp, outputs: input.flowPp.outputs.map(o => ({ ...o })) },
    allowCodeFunctions: input.allowCodeFunctions,
    createDatagen: input.createDatagen,
    autoValidate: input.autoValidate,
    reductionToggles: { ...input.reductionToggles },
    ppSourceFormat: input.ppSourceFormat,
    ppDestFormat: input.ppDestFormat,
    ppSchema: input.ppSchema,
  };
}

function parseWizardDraft(raw: string | null): WizardDraftDocument | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as WizardDraftDocument;
    if (!parsed || parsed.version !== WIZARD_DRAFT_VERSION) return null;
    if (!isPackBuildDraftMode(parsed.packMode)) return null;
    if (!parsed.state || typeof parsed.step !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** App KV limit is ~100 KiB; keep headroom for metadata. */
export const WIZARD_DRAFT_MAX_BYTES = 90_000;
/**
 * Budget for the browser copy (localStorage, ~5M chars per origin, shared with other keys).
 * Large enough for a typical TA beside the sample; a TA with multi-MB lookups still drops out.
 */
export const WIZARD_DRAFT_LS_MAX_BYTES = 1_000_000;

const utf8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
function byteLength(s: string): number {
  return utf8 ? utf8.encode(s).length : s.length;
}

export interface FittedWizardDraft {
  doc: WizardDraftDocument;
  /** The sample events were shortened (or emptied) to fit. */
  trimmedSample: boolean;
  /** The Splunk TA files were left out (card facts kept, `filesOmitted: true`) to fit. */
  droppedTaFiles: boolean;
  /** Serialized size in bytes of `doc`; can still exceed the budget when nothing more can go. */
  bytes: number;
}

/**
 * Fits a draft into a storage budget. The TA files go first, and whole: a half TA (props without
 * its transforms) would score against a different contract than the one the user gave. The TA must
 * never cost the user's sample, so the sample is trimmed only when it alone is over the budget.
 */
export function fitWizardDraft(doc: WizardDraftDocument, maxBytes = WIZARD_DRAFT_MAX_BYTES): FittedWizardDraft {
  let out = doc;
  let bytes = byteLength(JSON.stringify(out));
  if (bytes <= maxBytes) return { doc: out, trimmedSample: false, droppedTaFiles: false, bytes };

  let droppedTaFiles = false;
  const ta = out.state.splunkTa;
  if (ta?.files?.length) {
    const kept: NonNullable<WizardState['splunkTa']> = { ...ta, filesOmitted: true };
    delete kept.files;
    out = { ...out, state: { ...out.state, splunkTa: kept } };
    droppedTaFiles = true;
    bytes = byteLength(JSON.stringify(out));
    if (bytes <= maxBytes) return { doc: out, trimmedSample: false, droppedTaFiles, bytes };
  }

  const events = out.state.sampleEvents || '';
  if (!events) return { doc: out, trimmedSample: false, droppedTaFiles, bytes };
  const overhead = bytes - byteLength(events);
  let budget = Math.max(0, maxBytes - overhead - 64);
  let trimmed = events.length > budget ? events.slice(0, budget) : events;
  out = { ...out, state: { ...out.state, sampleEvents: trimmed } };
  bytes = byteLength(JSON.stringify(out));
  // Multi-byte characters (and JSON escapes) can still overshoot a char-count slice.
  while (bytes > maxBytes && trimmed.length > 0) {
    budget = Math.max(0, trimmed.length - Math.max(64, bytes - maxBytes));
    trimmed = trimmed.slice(0, budget);
    out = { ...out, state: { ...out.state, sampleEvents: trimmed } };
    bytes = byteLength(JSON.stringify(out));
  }
  return { doc: out, trimmedSample: trimmed !== events, droppedTaFiles, bytes };
}

export function fitWizardDraftSample(doc: WizardDraftDocument, maxBytes = WIZARD_DRAFT_MAX_BYTES): WizardDraftDocument {
  return fitWizardDraft(doc, maxBytes).doc;
}

export interface SaveWizardDraftResult {
  /** The draft landed where it must to be resumed: App KV in the iframe, this browser otherwise. */
  ok: boolean;
  /** Where a copy actually landed. Empty = the draft was not saved anywhere. */
  savedTo: ('app' | 'browser')[];
  /** The resumable copy holds a shortened sample. */
  trimmedSample: boolean;
  /** The resumable copy holds the TA card but not its files (re-add the TA after resuming). */
  droppedTaFiles: boolean;
}

export async function saveWizardDraft(doc: WizardDraftDocument): Promise<SaveWizardDraftResult> {
  const iframe = getRunMode() === 'iframe';
  const savedTo: SaveWizardDraftResult['savedTo'] = [];

  // Browser copy: the larger budget, so a refresh in this browser keeps a TA that App KV cannot.
  let local = fitWizardDraft(doc, WIZARD_DRAFT_LS_MAX_BYTES);
  let durable = local.bytes <= WIZARD_DRAFT_LS_MAX_BYTES && safeSetItemDurable(WIZARD_DRAFT_LS_KEY, JSON.stringify(local.doc));
  const kvFit = fitWizardDraft(doc, WIZARD_DRAFT_MAX_BYTES);
  if (!durable) {
    local = kvFit;
    durable = safeSetItemDurable(WIZARD_DRAFT_LS_KEY, JSON.stringify(local.doc));
  }
  if (durable) savedTo.push('browser');

  let kvOk = false;
  if (iframe && kvFit.bytes <= WIZARD_DRAFT_MAX_BYTES) {
    try {
      // fetch does not throw on a 4xx/5xx (e.g. a body over the KV limit): read the status.
      const resp = await fetch(`${getApiBase()}/kvstore/${WIZARD_DRAFT_KV_KEY}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(kvFit.doc),
      });
      kvOk = !!resp && resp.ok;
    } catch { /* browser copy above */ }
  }
  if (kvOk) savedTo.push('app');

  const primary = iframe ? kvFit : local;
  return {
    ok: iframe ? kvOk : durable,
    savedTo,
    trimmedSample: primary.trimmedSample,
    droppedTaFiles: primary.droppedTaFiles,
  };
}

export async function loadWizardDraft(): Promise<WizardDraftDocument | null> {
  const local = parseWizardDraft(safeGetItem(WIZARD_DRAFT_LS_KEY));
  if (getRunMode() === 'iframe') {
    let kv: WizardDraftDocument | null = null;
    try {
      const resp = await fetch(`${getApiBase()}/kvstore/${WIZARD_DRAFT_KV_KEY}`);
      if (resp.ok) kv = parseWizardDraft(await resp.text());
    } catch { /* fall through */ }
    // A refused KV PUT leaves an older KV draft behind: the newer copy wins. Same save
    // (equal time) → the browser copy, which may hold the TA files App KV had no room for.
    if (kv && (!local || (kv.updatedAt || 0) > (local.updatedAt || 0))) return kv;
  }
  return local;
}

export async function clearWizardDraft(): Promise<void> {
  safeRemoveItem(WIZARD_DRAFT_LS_KEY);
  if (getRunMode() === 'iframe') {
    try {
      await fetch(`${getApiBase()}/kvstore/${WIZARD_DRAFT_KV_KEY}`, { method: 'DELETE' });
    } catch { /* best effort */ }
  }
}

/** Snapshot immediately before refresh/close while a build is running. */
export function captureWizardDraftBeforeUnload(input: SerializeWizardDraftInput & { packMode: PackModeDraft }): void {
  if (!isPackBuildDraftMode(input.packMode)) return;
  if (!isBusyStep(input.step)) return;
  const doc: WizardDraftDocument = {
    ...serializeWizardDraft({ ...input, step: wizardResumeStepAfterInterrupt(input.packMode, input.step) }),
    interruptedOnBusy: true,
  };
  const fitted = fitWizardDraft(doc, WIZARD_DRAFT_LS_MAX_BYTES);
  const ok = fitted.bytes <= WIZARD_DRAFT_LS_MAX_BYTES && safeSetItemDurable(WIZARD_DRAFT_LS_KEY, JSON.stringify(fitted.doc));
  if (!ok) safeSetItemDurable(WIZARD_DRAFT_LS_KEY, JSON.stringify(fitWizardDraftSample(doc)));
}
