// Pack side of "Optimize, but stay parser-safe" (spec 299): computes the plan and its
// verification for a splunk_ta / nextgen_parser card, and holds the ONE raw-fidelity
// exception (`verifiedRewriteFor`). Pure: no AI, no network.
import type { WizardState } from './types';
import type { PipelineFunction } from './source-recognition';
import type { DestinationContract } from './destination-contract';
import { readTa, taContract } from './splunk-ta';
import { ngsiemContract } from './ngsiem-parser';
import { taUsedSourceKeys, parserUsedSourceKeys, usageBlockers, type UsedKeys } from './usage-lineage';
import {
  planUsageOptimization, verifyUsagePlan, buildUsageOptimizationFunctions, applyUsagePlan,
  type UsagePlan, type UsageShape,
} from './usage-optimization';
import { USAGE_OPTIMIZED_SUFFIX, isUsageOptimizedPipeline } from './usage-repair';
import { describeSampleFormat, wireFormatOf } from './sample-format';

export const USAGE_REWRITE_DESTINATIONS = ['splunk_ta', 'nextgen_parser'];

export type UsageVerification = { verified: boolean; plan: UsagePlan; compared: number; bytesBefore: number; bytesAfter: number };

export type UsagePackResult = {
  /** `<base>_usage_optimized` pipeline functions; empty unless `verified`. */
  functions: PipelineFunction[];
  verified: boolean;
  plan: UsagePlan | null;
  verification: UsageVerification | null;
  blockers: string[];
  /** Why the optimized pipeline was not built (null when it was). */
  reason: string | null;
};

/**
 * A verified rewrite carries what it drops on purpose (`dropped`: the plan's dropped keys and blanked
 * columns), so a scorer that is granted the rewrite also hands `scoreValueCoverage` its
 * `intentionallyDropped` — the two can never travel apart.
 */
export type VerifiedRewrite = ((line: string) => string) & { dropped: { keys: string[]; columns: number[] } };

/**
 * The raw-fidelity exception, in ONE place. Only `nextgen_parser` and `splunk_ta` may rewrite `_raw`,
 * and only when `verifyUsagePlan` returned `verified: true`. Returns the rewrite the audit may accept
 * (original line → optimized line), or null: the existing rule (`_raw` is an original line) applies.
 */
export function verifiedRewriteFor(
  decision: { destFormat: string; verified: boolean; plan: UsagePlan | null | undefined } | null | undefined,
): VerifiedRewrite | null {
  if (!decision || !decision.verified || !decision.plan) return null;
  if (!USAGE_REWRITE_DESTINATIONS.includes(decision.destFormat)) return null;
  const plan = decision.plan;
  return Object.assign((line: string) => applyUsagePlan(plan, line), { dropped: { keys: plan.drop, columns: plan.blank } });
}

/** What a scorer needs to grant the exception: serializable (it travels to the standalone backend). */
export type UsageDecision = { destFormat: string; verified: boolean; plan: UsagePlan | null };

/**
 * The scorers' door to the exception: `verifiedRewriteFor(decision)` ONLY when the pipeline being
 * scored is `<base>_usage_optimized` (case-insensitive, as Cribl lowercases ids — the same check as
 * `isUsageOptimizedPipeline`). Any other pipeline gets null, so the old rule applies to it.
 */
export function usageRewriteFor(
  pipelineId: unknown,
  decision: UsageDecision | null | undefined,
): VerifiedRewrite | null {
  return isUsageOptimizedPipeline(pipelineId) ? verifiedRewriteFor(decision) : null;
}

/** The scoring decision for a wizard state: null unless the mode is on and the plan verified. */
export function usageDecisionFor(state: WizardState, sourcetype: string): UsageDecision | null {
  const usage = computeUsagePack(state, sourcetype);
  if (!usage || !usage.verified || !usage.plan) return null;
  return { destFormat: state.destFormat, verified: true, plan: usage.plan };
}

const none = (reason: string, extra: Partial<UsagePackResult> = {}): UsagePackResult => ({
  functions: [], verified: false, plan: null, verification: null, blockers: [], reason, ...extra,
});

/**
 * The destination fields the TA/parser itself produces from what the plan KEEPS: a non-empty field whose
 * value changes when ONE kept key / column is removed from the original line (so an alias like
 * `devid AS dvc` or a regex extraction counts). Cleanup-only keeps everything, so every non-empty field
 * counts; a json plan's kept paths count as is. Probed over the first 200 lines.
 */
function ownReadFields(plan: UsagePlan, contract: DestinationContract, sampleRaws: string[]): string[] {
  const out = new Set<string>(plan.shape === 'json' ? plan.keep : []);
  const probes: (UsagePlan | null)[] = plan.mode === 'cleanup_only' ? [null]
    : plan.shape === 'kvp' ? plan.keep.map(k => ({ ...plan, drop: [k], cleanup: false }))
    : plan.shape === 'csv' ? [...Array(plan.columns).keys()].filter(c => !plan.blank.includes(c)).map(c => ({ ...plan, blank: [c], cleanup: false }))
    : [];
  if (!probes.length) return [...out];
  for (const raw of sampleRaws.slice(0, 200)) {
    const base = Object.entries(contract.extract(raw).fields).filter(([, v]) => !/^\s*(n\/a|null)?\s*$/i.test(String(v)));
    for (const p of probes) {
      const after: Record<string, unknown> = p ? contract.extract(applyUsagePlan(p, raw)).fields : {};
      for (const [f, v] of base) if (String(after[f]) !== String(v)) out.add(f);
    }
  }
  return [...out];
}

/** Null when the mode is off or the card is not a splunk_ta / nextgen_parser card. */
export function computeUsagePack(state: WizardState, sourcetype: string): UsagePackResult | null {
  const u = state.usageOptimization;
  if (!u || !u.enabled || !USAGE_REWRITE_DESTINATIONS.includes(state.destFormat)) return null;
  const refs = u.refs || [];
  const sampleRaws = String(state.sampleEvents || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!sampleRaws.length) return none('no sample events to plan from');

  let contract: DestinationContract;
  let required: UsedKeys;
  try {
    if (state.destFormat === 'splunk_ta') {
      const files = state.splunkTa?.files;
      if (!files || !files.length) return none('the Splunk TA files are not available');
      const inv = readTa(files);
      const st = state.splunkTa?.sourcetype || sourcetype;
      contract = taContract(inv, st);
      required = taUsedSourceKeys(inv, st, refs, sampleRaws);
    } else {
      const parser = state.ngsiemParser;
      if (!parser) return none('the NG SIEM parser is not available');
      contract = ngsiemContract(parser);
      required = parserUsedSourceKeys(parser, refs);
    }
  } catch (e) {
    return none(`the plan could not be computed: ${(e as Error).message}`);
  }

  // The SAMPLE decides the wire shape (`describeSampleFormat`), never `contract.inputShape`: a TA's is
  // 'raw_line' unless KV_MODE=json, which would make every kvp / DELIMS TA "free text".
  const fmt = describeSampleFormat(sampleRaws);
  const wire = wireFormatOf(fmt);
  const shape: UsageShape | null = u.shape !== undefined ? u.shape
    : wire === 'kvp' || wire === 'json' ? wire : wire === 'csv' || wire === 'tsv' || wire === 'psv' ? 'csv' : null;
  // An unknown means keep, never drop: any blocker (wildcard, unknown command/macro, `rex` on `_raw`)
  // forces a cleanup-only plan, whatever the UI set. `cleanup` comes from the state: choosing the
  // mode (`setUsageMode`) turns it on, the step's "Drop empty values" toggle turns it off.
  const blockers = usageBlockers(refs);
  const plan = planUsageOptimization({
    shape, sampleRaws, required, cleanup: !!u.cleanup, keepEmptyVals: u.keepEmptyVals,
    cleanupOnly: !!u.cleanupOnly || blockers.length > 0, delimiter: u.delimiter ?? fmt.delimiter,
  });
  if (plan.mode === 'none') {
    return none(plan.reasons['*'] || 'nothing to optimize', { plan, blockers });
  }
  // Consumer fields PLUS what the TA/parser itself produces from the kept parts: with "Nothing to add"
  // (refs = []) the consumer list is empty, and a plan checked against nothing can never verify.
  const requiredFields = [...new Set([
    ...refs.flatMap(r => [...r.fields, ...r.datamodels.flatMap(d => d.fields)]), ...ownReadFields(plan, contract, sampleRaws),
  ])];
  const rawTerms = refs.flatMap(r => r.rawText.filter(t => t.kind === 'term').map(t => t.value));
  const verification = verifyUsagePlan({
    plan, contract, sampleRaws, requiredFields, rawTerms,
    parser: state.destFormat === 'nextgen_parser' ? state.ngsiemParser || undefined : undefined,
  });
  if (!verification.verified) {
    return none(verification.compared ? 'the plan could not be verified against the destination\'s own parser; the original line is kept'
      : 'neither a consumer nor the TA/parser itself reads a field of this sample, so nothing proves a rewrite safe; the original line is kept',
    { plan: verification.plan, verification, blockers });
  }
  const functions = buildUsageOptimizationFunctions(verification.plan);
  if (!functions.length) {
    return none('nothing to drop or clean up', { plan: verification.plan, verification, blockers });
  }
  return { functions, verified: true, plan: verification.plan, verification, blockers, reason: null };
}

export function usageOptimizedPipelineId(pipelineId: string): string {
  return `${pipelineId}${USAGE_OPTIMIZED_SUFFIX}`;
}

type UsageDeployFile = { path: string; text: string };

export type UsageOptimizedPayload = {
  pipelineId: string; pipelineConf: any; pipelineYml: string; files: UsageDeployFile[];
  /** Present only when the user selected the optimized pipeline for the route. */
  select?: 'optimized';
};

/**
 * The ONE deploy-payload fragment for the `_usage_optimized` pipeline: `{ usageOptimized }` when the
 * mode is on, the card is splunk_ta / nextgen_parser and the plan verified; `{}` otherwise, so a
 * spread leaves today's payload unchanged. `pipelineConf` is the base pipeline's conf (or its
 * functions array); the optimization functions go LAST so every other function reads the original line.
 */
export function usageDeployFields(
  state: WizardState, sourcetype: string, pipelineId: string, pipelineConf: any,
): { usageOptimized?: UsageOptimizedPayload } {
  if (!pipelineId || !pipelineConf) return {};
  const usage = computeUsagePack(state, sourcetype);
  if (!usage || !usage.verified || !usage.functions.length) return {};
  const conf = Array.isArray(pipelineConf) ? { functions: pipelineConf } : pipelineConf;
  const id = usageOptimizedPipelineId(pipelineId);
  const note = 'usage optimized: _raw keeps only what consumers, the TA or the parser read';
  const optConf = {
    ...conf,
    description: conf.description ? `${conf.description} (${note})` : note,
    functions: [
      ...(conf.functions || []),
      ...usage.functions.map(f => {
        const entry: Record<string, unknown> = { id: f.id, filter: f.filter || 'true', conf: f.conf, disabled: false };
        if (f.description) entry.description = f.description;
        return entry;
      }),
    ],
  };
  const yml = JSON.stringify(optConf, null, 2);
  return {
    usageOptimized: {
      pipelineId: id, pipelineConf: optConf, pipelineYml: yml,
      files: [{ path: `default/pipelines/${id}/conf.yml`, text: yml }],
      ...(state.usageOptimization?.select === 'optimized' ? { select: 'optimized' as const } : {}),
    },
  };
}
export type UsageDeployParts = {
  /** The pipeline the route names: the optimized one only when it is selected AND present. */
  routePipelineId: string;
  /** Pipelines to POST/PATCH beside the base one (`<base>_usage_optimized`, when present). */
  extraPipelines: { id: string; conf: unknown }[];
  /** Pack files to add to the .crbl beside the TA files. */
  extraFiles: UsageDeployFile[];
};

/**
 * What a deploy adds for the `_usage_optimized` pipeline, read from the optional
 * `payload.usageOptimized` ({ pipelineId, pipelineConf, pipelineYml, files }, built by buildPack).
 * Selected = `payload.usageOptimized.select` or `payload.usageSelect` is `'optimized'`.
 * No `usageOptimized` → base route, nothing extra (today's deploy).
 */
export function usageDeployParts(payload: any): UsageDeployParts {
  const base: string = payload?.pipelineId || 'transform';
  const u = payload?.usageOptimized;
  const present = !!(u && typeof u.pipelineId === 'string' && u.pipelineId && u.pipelineConf);
  const selected = (u?.select || payload?.usageSelect) === 'optimized';
  if (!present) return { routePipelineId: base, extraPipelines: [], extraFiles: [] };
  const files: UsageDeployFile[] = Array.isArray(u.files) && u.files.length ? u.files
    : (u.pipelineYml ? [{ path: `default/pipelines/${u.pipelineId}/conf.yml`, text: u.pipelineYml }] : []);
  return {
    routePipelineId: selected ? u.pipelineId : base,
    extraPipelines: [{ id: u.pipelineId, conf: u.pipelineConf }],
    extraFiles: files,
  };
}
