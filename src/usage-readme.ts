// "Optimize, but stay parser-safe" (spec 299): the pack README section and the score-event counts.
// Privacy: dashboards, searches, macros and audit exports are customer content. Nothing here ever
// writes query text into the pack or a score event. A consumer's dashboard / search TITLE reaches
// the README only when the user ticked "name consumers in the README" (default off); the score
// event carries counts only. Pure: no AI, no network.
import type { WizardState } from './types';
import type { UsageRefs } from './usage-references';
import { usageBlockers } from './usage-lineage';
import { applyUsagePlan, type UsagePlan } from './usage-optimization';
import { computeUsagePack, usageOptimizedPipelineId, type UsagePackResult } from './usage-pack';

export const USAGE_README_HEADING = 'Optimized for how this data is used';
/** "Nothing to add" in the What reads this data? step: the plan is the TA's / parser's own reads. */
export const USAGE_NO_CONSUMERS_LINE = 'No consumer content was added ("Nothing to add"): the plan keeps what the TA or parser itself reads.';
export const USAGE_DROP_REASON = 'no consumer, TA or parser reads it';

/** The ONLY usage fields a score event may carry: counts and a flag. */
export type UsageScoreFields = {
  usage_consumers_read: number;
  usage_used_fields: number;
  usage_dropped_keys: number;
  usage_blanked_columns: number;
  usage_bytes_saved_pct: number | null;
  usage_verified: boolean;
};
export const USAGE_SCORE_FIELD_NAMES: (keyof UsageScoreFields)[] = [
  'usage_consumers_read', 'usage_used_fields', 'usage_dropped_keys', 'usage_blanked_columns',
  'usage_bytes_saved_pct', 'usage_verified',
];

const sampleLines = (state: WizardState): string[] =>
  String(state.sampleEvents || '').split('\n').map(l => l.trim()).filter(Boolean);

const usedFieldCount = (refs: UsageRefs[]): number =>
  new Set(refs.flatMap(r => [...r.fields, ...r.datamodels.flatMap(d => d.fields)])).size;

const pct = (before: number, after: number): number | null =>
  before > 0 ? Math.round(((before - after) / before) * 1000) / 10 : null;

const utf8 = (s: string): number => new TextEncoder().encode(s).length;

/** A consumer's README label: its title only on opt-in, otherwise "consumer N". Never query text. */
export function consumerLabel(ref: UsageRefs, index: number, nameConsumers: boolean): string {
  const t = nameConsumers && typeof ref.title === 'string'
    ? ref.title.replace(/[`\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  return t ? `"${t}"` : `consumer ${index + 1}`;
}

/**
 * A plan reason as the README may show it: raw search terms (query text) are never repeated.
 * Field, key and column names, data model names and parser test names stay.
 */
function safeReason(reason: string | undefined, refs: UsageRefs[]): string {
  let r = String(reason || 'used by a consumer').replace(/(?:the )?raw term `[^`]*`/g, 'a raw search term');
  for (const ref of refs) {
    for (const t of ref.rawText) {
      if (t.value && t.value.length > 1 && r.includes(t.value)) r = r.split(t.value).join('…');
    }
  }
  return r;
}

/**
 * Cleanup counts over the sample: the events that carry empty values and their bytes (cleanup on its
 * own, over the original line), and the bytes cleanup removes beyond the dropped keys.
 */
function cleanupCounts(plan: UsagePlan, raws: string[]): { events: number; bytes: number; beyond: number } {
  const out = { events: 0, bytes: 0, beyond: 0 };
  if (!plan.cleanup) return out;
  const alone: UsagePlan = { ...plan, mode: 'cleanup_only', drop: [], blank: [] };
  const noCleanup: UsagePlan = { ...plan, cleanup: false };
  for (const raw of raws) {
    const c = applyUsagePlan(alone, raw);
    if (c !== raw) { out.events++; out.bytes += utf8(raw) - utf8(c); }
    out.beyond += utf8(applyUsagePlan(noCleanup, raw)) - utf8(applyUsagePlan(plan, raw));
  }
  return out;
}

export type UsageReadmeInput = {
  basePipelineId: string;
  usage: UsagePackResult | null;
  refs: UsageRefs[];
  sampleRaws: string[];
  nameConsumers?: boolean;
  gbPerDay?: number | null;
  select?: 'original' | 'optimized';
};

/** The README section, or '' when the mode is off for this card. */
export function usageReadmeSection(o: UsageReadmeInput): string {
  const { usage, refs } = o;
  if (!usage) return '';
  const base = o.basePipelineId;
  const opt = usageOptimizedPipelineId(base);
  const lines: string[] = [`## ${USAGE_README_HEADING}`, ''];
  if (!refs.length) lines.push(USAGE_NO_CONSUMERS_LINE, '');
  if (!usage.verified || !usage.plan || !usage.verification) {
    lines.push(`Only \`${base}\` (the original line) was built. \`${opt}\` was not: ${safeReason(usage.reason || 'the plan did not verify', refs)}.`, '');
    return lines.join('\n');
  }
  const plan = usage.plan;
  const v = usage.verification;
  const count = o.sampleRaws.length;
  const n = Math.max(1, count);
  const saved = pct(v.bytesBefore, v.bytesAfter);
  const routed = o.select === 'optimized' ? opt : base;
  const here = (id: string) => (routed === id ? ' (the route sends here)' : '');
  lines.push(
    'This pack has two pipelines for the same data. They are alternatives: **index one, not both**.',
    '',
    '| Pipeline | `_raw` |',
    '| --- | --- |',
    `| \`${base}\` | the original line${here(base)} |`,
    `| \`${opt}\` | keeps only what consumers, the TA or the parser read${here(opt)} |`,
    '',
    `Bytes per event: ${Math.round(v.bytesBefore / n)} → ${Math.round(v.bytesAfter / n)} (${saved === null ? 'n/a' : `${saved}% smaller`}), measured on ${count} sample event${count === 1 ? '' : 's'}.`,
  );
  const gb = typeof o.gbPerDay === 'number' && Number.isFinite(o.gbPerDay) && o.gbPerDay > 0 ? o.gbPerDay : null;
  if (gb !== null && saved !== null) {
    lines.push('', `GB/day saved: ${(gb * saved / 100).toFixed(2)} of ${gb} GB/day for this source.`);
  }
  lines.push('', '### Dropped keys', '');
  if (plan.drop.length) for (const k of plan.drop) lines.push(`- \`${k}\`: ${USAGE_DROP_REASON}`);
  else lines.push('- none');
  lines.push('', '### Kept keys', '');
  if (plan.keep.length) for (const k of plan.keep) lines.push(`- \`${k}\`: ${safeReason(plan.reasons[k], refs)}`);
  else lines.push('- none');
  if (plan.shape === 'csv' || plan.blank.length) {
    lines.push('', '### Blanked columns', '');
    if (plan.blank.length) for (const c of plan.blank) lines.push(`- column ${c + 1}: ${USAGE_DROP_REASON}`);
    else lines.push('- none');
  }
  lines.push('', '### Cleanup', '');
  if (plan.cleanup) {
    const c = cleanupCounts(plan, o.sampleRaws);
    lines.push(
      `- empty, \`""\`, \`N/A\` and \`null\` values: on ${c.events} of ${count} sample events (${c.bytes} bytes)`,
      `- removed beyond the dropped keys: ${c.beyond} bytes`,
    );
  } else lines.push('- off: empty values are kept');
  lines.push('', '### What forced "keep"', '');
  const by = new Map<string, string[]>();
  refs.forEach((r, i) => {
    for (const line of usageBlockers([r])) {
      const who = by.get(line) || [];
      who.push(consumerLabel(r, i, !!o.nameConsumers));
      by.set(line, who);
    }
  });
  if (by.size) for (const [line, who] of by) lines.push(`- ${line} (${who.join(', ')})`);
  else lines.push('- nothing: every consumer query was fully understood');
  lines.push('');
  return lines.join('\n');
}

/** The README section for a wizard state's card ('' when the mode is off or not this destination). */
export function usageReadmeFor(state: WizardState, sourcetype: string, basePipelineId: string, usage?: UsagePackResult | null): string {
  const u = state.usageOptimization;
  const result = usage !== undefined ? usage : computeUsagePack(state, sourcetype);
  return usageReadmeSection({
    basePipelineId, usage: result, refs: u?.refs || [], sampleRaws: sampleLines(state),
    nameConsumers: !!u?.nameConsumers, gbPerDay: u?.gbPerDay ?? null, select: u?.select,
  });
}

/** A README with the usage section appended (unchanged when there is none). */
export function withUsageReadme(readme: string, state: WizardState, sourcetype: string, basePipelineId: string, usage?: UsagePackResult | null): string {
  const section = usageReadmeFor(state, sourcetype, basePipelineId, usage);
  return section ? `${String(readme || '').trimEnd()}\n\n${section}` : readme;
}

/**
 * The pack README with the usage section of EVERY card of the pack appended, in card order. A pack's
 * README is written once, by the deploy that creates it, so a splunk_ta / nextgen_parser card that is
 * not the first format (or the second of two) must be documented there too. Each card is read with its
 * own `destFormat`; a card the mode does not cover adds nothing.
 */
export function withPackUsageReadme(
  readme: string, state: WizardState, sourcetype: string, cards: { destFormat: string; pipelineId: string }[],
): string {
  const seen = new Set<string>();
  let out = readme;
  for (const c of cards) {
    if (!c?.pipelineId || seen.has(c.pipelineId)) continue;
    seen.add(c.pipelineId);
    out = withUsageReadme(out, { ...state, destFormat: c.destFormat as WizardState['destFormat'] }, sourcetype, c.pipelineId);
  }
  return out;
}

/** Score-event counts for a card, or null when the mode is off for it. Counts only, never content. */
export function usageScoreFields(state: WizardState, sourcetype: string): UsageScoreFields | null {
  const usage = computeUsagePack(state, sourcetype);
  if (!usage) return null;
  const refs = state.usageOptimization?.refs || [];
  const plan = usage.verified ? usage.plan : null;
  const v = usage.verified ? usage.verification : null;
  return {
    usage_consumers_read: refs.length,
    usage_used_fields: usedFieldCount(refs),
    usage_dropped_keys: plan ? plan.drop.length : 0,
    usage_blanked_columns: plan ? plan.blank.length : 0,
    usage_bytes_saved_pct: v ? pct(v.bytesBefore, v.bytesAfter) : null,
    usage_verified: !!usage.verified,
  };
}

/** The score event as sent: `data` plus the usage counts for its own sourcetype + destination. */
export function withUsageScoreFields<T extends { sourcetype: string; dest_format: string }>(data: T, state: WizardState): T {
  let counts: UsageScoreFields | null = null;
  try {
    counts = usageScoreFields({ ...state, destFormat: data.dest_format as WizardState['destFormat'] }, data.sourcetype);
  } catch { counts = null; }
  return counts ? { ...data, ...counts } : data;
}
