import type { QualitySettings } from './ai-client';
import type { RepairQualityResult } from './api';
import { readTa, splunkTaScoreFields, type TaFile, type TaScoreContext } from './splunk-ta';
import { isKnownSourcetype } from './source-recognition';
import { NGSIEM_PARSER_FORMAT, ngsiemScoreFields, type NgsiemParser } from './ngsiem-parser';
import { usageRewriteFor, type UsageDecision } from './usage-pack';

export interface DeployedPipelineRef {
  pipelineId: string;
  destFormat: string;
  sourcetype: string;
  packId: string;
  workerGroup: string;
  sampleName: string;
  /**
   * Spec 299: the build's verified usage decision. Set ONLY on the `<base>_usage_optimized`
   * entry; `usageRewriteFor` ignores it for any other pipeline id anyway.
   */
  usageDecision?: UsageDecision | null;
}

/**
 * The deployed-pipeline entry for the `_usage_optimized` pipeline a deploy wrote (spec 299), or
 * null when the payload carried none. It is scored like any pipeline, with the verified decision.
 */
export function usageOptimizedDeployedRef(
  base: DeployedPipelineRef,
  fields: { usageOptimized?: { pipelineId?: string } },
  decision: UsageDecision | null,
): DeployedPipelineRef | null {
  const id = fields.usageOptimized?.pipelineId;
  if (!id || !decision) return null;
  return { ...base, pipelineId: id, usageDecision: decision };
}

type RepairQualityArgs = Parameters<typeof import('./api').repairQuality>[0];
type PipelineScoreEvent = Parameters<typeof import('./api').logPipelineScore>[0];

export interface QualityFlowContext {
  golden: boolean;
  /** Where the deployed sample came from (wizard SourceMode / batch tier) — golden evidence needs it. */
  sampleTier?: string;
  sourceMode?: string;
  /** The TA behind this pipeline (splunk_ta only). Forwarded to repairQuality; never to the score event. */
  splunkTa?: import('./splunk-ta').TaScoreContext | null;
  /** The NG-SIEM custom parser behind this pipeline (nextgen_parser only). Forwarded to repairQuality; only its counts reach the score event. */
  ngsiemParser?: NgsiemParser | null;
  startTime: number;
  log: (message: string) => void;
  repairQuality: (args: RepairQualityArgs) => Promise<RepairQualityResult | null>;
  logScore: (event: PipelineScoreEvent) => void | Promise<void> | Promise<{ ok: boolean; reason?: string }>;
  loadSettings: () => Pick<QualitySettings, 'normalModel' | 'repairModel'>;
  nowSeconds?: () => number;
}

/**
 * The `splunkTa` part of a quality context: the wizard's TA, only for a
 * `splunk_ta` pipeline that has TA files. Anything else gets nothing, so the
 * scorer says "TA cap not applied" rather than grading another pipeline
 * against this TA.
 */
export function splunkTaScoreContext(
  destFormat: string,
  ta: { sourcetype: string; files?: TaFile[]; source?: string; sourceFromEvent?: boolean; indexTimeOff?: string[]; mode?: string } | null | undefined,
): { splunkTa?: TaScoreContext } {
  if (destFormat !== 'splunk_ta' || !ta?.files?.length) return {};
  return { splunkTa: { sourcetype: ta.sourcetype, files: ta.files, ...(ta.sourceFromEvent ? { sourceFromEvent: true } : ta.source ? { source: ta.source } : {}), ...(ta.indexTimeOff?.length ? { indexTimeOff: ta.indexTimeOff } : {}), ...(ta.mode ? { mode: ta.mode } : {}) } };
}

/**
 * The `ngsiemParser` part of a quality context: the wizard's parser, only for a
 * `nextgen_parser` pipeline. Anything else gets nothing, so the scorer says
 * "Parser cap not applied" rather than grading another pipeline against it.
 */
export function ngsiemParserScoreContext(
  destFormat: string,
  parser: NgsiemParser | null | undefined,
): { ngsiemParser?: NgsiemParser } {
  if (destFormat !== NGSIEM_PARSER_FORMAT || !parser?.script) return {};
  return { ngsiemParser: parser };
}

/** The one log line that says what the NG-SIEM parser cap did (or why it did not run). Counts only. */
export function ngsiemParserAuditLine(audit: unknown): string | null {
  const a = audit as { compared?: number; agreeing?: number; errored?: number; events?: number; cap?: number | null; note?: string } | null | undefined;
  if (!a || typeof a !== 'object') return null;
  const counts = `${a.agreeing ?? 0}/${a.compared ?? 0} parser-extracted fields agree with the sample`;
  const parts = [a.note, a.compared ? counts : null].filter(Boolean).join('; ');
  return a.cap != null ? `NG-SIEM parser: ${parts} — score capped at ${a.cap}` : `NG-SIEM parser: ${parts}`;
}

/** The one log line that says what the TA cap did (or why it did not run). */
export function splunkTaAuditLine(audit: unknown): string | null {
  const a = audit as { compared?: number; agreeing?: number; cap?: number | null; note?: string } | null | undefined;
  if (!a || typeof a !== 'object') return null;
  if (a.note) return `Splunk TA: ${a.note}`;
  const counts = `${a.agreeing ?? 0}/${a.compared ?? 0} TA-extracted fields agree with the sample`;
  return a.cap != null ? `Splunk TA: ${counts} — score capped at ${a.cap}` : `Splunk TA: ${counts}`;
}

/**
 * May a batch run make its single worker-group commit?
 *
 * The batch deploys everything ONCE at the end, so that commit is shared: if any
 * row left an unverified repair candidate behind (a repair whose rollback also
 * failed), committing would make it live along with all the good packs. It is
 * refused for the whole run — the good packs stay PATCHed and can simply be
 * re-run, while a deployed candidate cannot be un-deployed from here.
 *
 * A run with nothing to commit but something stranded still reports: silence
 * would look like a clean run that had no work to do.
 */
export function resolveBatchCommit(input: { needsCommit: boolean; unresolved: string[] }):
{ commit: boolean; error: string | null } {
  if (input.unresolved.length) {
    return {
      commit: false,
      error: `Commit+deploy REFUSED — ${input.unresolved.length} pipeline(s) may be holding an unverified repair `
        + `candidate: ${input.unresolved.join(', ')}. Nothing was committed, so nothing from this run is live on the `
        + 'worker group. Manual recovery required: inspect those pipelines in Cribl, restore or rebuild them, then '
        + 'deploy the group yourself.',
    };
  }
  return { commit: input.needsCommit, error: null };
}

/**
 * What a batch's Improve (conflict Repair) row owes the run.
 *
 * The row defers its commit (`deferCommit: true`) because a commit is per
 * WORKER GROUP, not per pipeline: a row committing for itself would deploy
 * every other row's work too, including a candidate another row stranded. So
 * the row only reports, and the single guarded commit at the end decides.
 *
 * Only a REPAIR flow touched the configuration — a repair round, or the
 * best-conf write that ends one. A normal flow just scored and a scorecard is
 * read-only, so neither may invent a deployment for a run that has nothing
 * else to ship.
 */
export function resolveConflictRepair(result: Pick<RepairQualityResult, 'flow' | 'unresolved'> | null):
{ unresolved: boolean; needsCommit: boolean } {
  if (result?.unresolved) return { unresolved: true, needsCommit: false };
  return { unresolved: false, needsCommit: result?.flow === 'repair' };
}

// Score the live pipeline, allow repair-core to apply best-wins repair/golden
// behavior, then emit exactly one Lake completion event.
export async function runPostDeployQuality(
  pipeline: DeployedPipelineRef,
  context: QualityFlowContext,
  // NULL = the pipeline was deployed but never measured (Hard Rule 32).
): Promise<number | null> {
  const nowSeconds = context.nowSeconds || (() => Math.floor(Date.now() / 1000));
  context.log(`Scoring ${pipeline.pipelineId} via preview${context.golden ? ' (golden — verifying)' : ''}…`);
  // Spec 299: non-null only for a `_usage_optimized` id with a verified decision.
  const usageRewrite = usageRewriteFor(pipeline.pipelineId, pipeline.usageDecision);
  const result = await context.repairQuality({
    ...(usageRewrite ? { usageRewrite, usageDecision: pipeline.usageDecision } : {}),
    workerGroup: pipeline.workerGroup,
    packId: pipeline.packId,
    pipelineId: pipeline.pipelineId,
    sourcetype: pipeline.sourcetype,
    destFormat: pipeline.destFormat,
    sampleName: pipeline.sampleName,
    deferCommit: true,
    sampleTier: context.sampleTier,
    sourceMode: context.sourceMode,
    ...(context.splunkTa ? { splunkTa: context.splunkTa } : {}),
    ...(context.ngsiemParser ? { ngsiemParser: context.ngsiemParser } : {}),
    onProgress: message => context.log(`  ${message}`),
  });

  // An UNRESOLVED rollback is the one outcome that must not return normally.
  //
  // The caller's next statement is its single commit+deploy, and that commit is
  // what would make an unverified candidate LIVE — the one state the app cannot
  // undo. Refusing here is what keeps the candidate merely PATCHed (invisible to
  // the workers) and therefore recoverable by hand. The run is reported first,
  // honestly: an error with NULL scores, never a completion carrying a number
  // for a pipeline nobody can identify (Hard Rule 32).
  if (result?.unresolved) {
    const reason = result.error || 'the best configuration could not be restored';
    context.log(`✗ ${pipeline.pipelineId} — ${reason}.`);
    context.log('  NOT committing: the live pipeline may be holding an unverified repair candidate. '
      + 'Manual recovery required — inspect the pipeline in Cribl and restore or re-deploy it before committing this group.');
    // AWAITED, unlike the best-effort logs below: the throw unwinds this call
    // stack, and a `void` promise in flight is simply abandoned — losing the one
    // event that tells an operator this pipeline needs hands. A log that fails
    // still changes nothing about the refusal.
    try {
      await context.logScore({
        sourcetype: pipeline.sourcetype,
        pack_id: pipeline.packId,
        pipeline_id: pipeline.pipelineId,
        dest_format: pipeline.destFormat,
        score: null,
        sample_name: pipeline.sampleName,
        model_used: context.loadSettings().repairModel,
        tokens_input: 0,
        tokens_output: 0,
        worker_group: pipeline.workerGroup,
        is_golden_path: context.golden,
        generation_mode: 'repair',
        findings_count: 0,
        status: 'error',
        deploy_message: `Not deployed — ${reason}. Manual recovery required.`,
        flow: result.flow,
        trial_scores: result.trialScores,
        first_score: result.startScore,
        final_score: null,
        deployment_score: null,
        stored_value: null,
        start_time: context.startTime,
        end_time: nowSeconds(),
      });
    } catch { /* reporting is best-effort; refusing is not */ }
    throw new Error(`${pipeline.pipelineId}: ${reason}. Nothing was committed — the live pipeline may be holding an `
      + 'unverified repair candidate and needs manual recovery.');
  }


  // Two different ways to end up with no number, and neither is a zero: the
  // flow could not run at all, or it ran and could not measure anything. Both
  // are `skipped` with NULL scores (Hard Rule 32) — a 0 is indistinguishable
  // from a pipeline that genuinely extracts nothing, and `success` counts an
  // unmeasured pipeline in the dashboard's Success %.
  //
  // An ERROR is not one of those ways. A repair that broke and then rolled back
  // successfully leaves the pipeline at a configuration that really was
  // measured; calling that unscored throws away a real measurement, which is
  // Rule 32 in the other direction. It is reported below with its true scores
  // and an honest `error` status.
  const unscored = !result || result.finalScore == null;
  if (unscored) {
    const reason = result?.error || 'live scoring unavailable';
    context.log(`Not scored for ${pipeline.pipelineId} — ${reason}. Logging the deploy only.`);
    void context.logScore({
      sourcetype: pipeline.sourcetype,
      pack_id: pipeline.packId,
      pipeline_id: pipeline.pipelineId,
      dest_format: pipeline.destFormat,
      score: null,
      sample_name: pipeline.sampleName,
      model_used: context.loadSettings().normalModel,
      tokens_input: 0,
      tokens_output: 0,
      worker_group: pipeline.workerGroup,
      is_golden_path: false,
      generation_mode: 'ai',
      findings_count: 0,
      status: 'skipped',
      deploy_message: `Deployed — not scored (${reason})`,
      flow: 'normal',
      trial_scores: [],
      first_score: null,
      final_score: null,
      deployment_score: null,
      stored_value: null,
      start_time: context.startTime,
      end_time: nowSeconds(),
    });
    // The RETURN value is a measurement too: a 0 here is the same lie one layer
    // up, where the caller writes it onto a batch row.
    return null;
  }

  const taLine = splunkTaAuditLine((result.report as { splunkTa?: unknown } | undefined)?.splunkTa);
  if (taLine) context.log(`  ${taLine}`);
  const ngLine = ngsiemParserAuditLine((result.report as { ngsiemParser?: unknown } | undefined)?.ngsiemParser);
  if (ngLine) context.log(`  ${ngLine}`);
  const storedNote = result.stored ? `, stored ${result.storedValue}` : '';
  // The flow measured the pipeline AND failed. Both halves get reported: the
  // score is the configuration the pipeline was actually left at, and the
  // status says the run did not finish the way it meant to.
  const failed = !!result.error;
  const allScores = [result.startScore, ...(result.trialScores || [])];
  const deploymentScore = result.stored && result.storedValue != null
    ? result.storedValue
    : result.finalScore;
  const trialColumns: Record<`score_${number}`, number | null> = {};
  allScores.forEach((score, index) => {
    trialColumns[`score_${index + 1}`] = score;
  });
  const settings = context.loadSettings();

  void context.logScore({
    sourcetype: pipeline.sourcetype,
    pack_id: pipeline.packId,
    pipeline_id: pipeline.pipelineId,
    dest_format: pipeline.destFormat,
    score: deploymentScore,
    sample_name: pipeline.sampleName,
    model_used: result.flow === 'repair' ? settings.repairModel : settings.normalModel,
    tokens_input: 0,
    tokens_output: 0,
    worker_group: pipeline.workerGroup,
    is_golden_path: context.golden,
    generation_mode: result.flow === 'repair' ? 'repair' : (context.golden ? 'golden' : 'ai'),
    findings_count: 0,
    status: failed ? 'error' : (result.flow === 'repair' ? 'repaired' : 'success'),
    deploy_message: failed
      ? `Failed — ${result.error}. Left at deployment score ${deploymentScore}${storedNote}`
      : `Completed — ${result.flow} flow, deployment score ${deploymentScore}${storedNote}`,
    flow: result.flow,
    trial_scores: result.trialScores,
    ...trialColumns,
    first_score: result.startScore,
    final_score: result.finalScore,
    deployment_score: deploymentScore,
    stored_value: result.stored ? result.storedValue : null,
    start_time: context.startTime,
    end_time: nowSeconds(),
    // Counts only — the TA files never enter the event.
    ...(context.splunkTa?.files?.length
      ? splunkTaScoreFields(readTa(context.splunkTa.files), context.splunkTa.sourcetype, isKnownSourcetype) : {}),
    // Counts only — the parser's script, test strings and field names never enter the event.
    ...(context.ngsiemParser?.script ? ngsiemScoreFields(context.ngsiemParser) : {}),
  });
  context.log(failed
    ? `⚠ ${pipeline.pipelineId} — ${result.error}. Left at deployment score ${deploymentScore}${storedNote}.`
    : `✓ Completed ${pipeline.pipelineId} — ${result.flow} flow, deployment score ${deploymentScore}${storedNote} on ${pipeline.workerGroup}/${pipeline.packId}.`);
  return deploymentScore;
}
