// Which transform a flow destination card builds as. A leaf module (imports nothing) so
// pure callers such as `lake-dataset.ts` can share the ONE definition without pulling in
// flow-builder's post-processing graph. `flow-builder.ts` re-exports `flowBuildFormat`.

/**
 * Flow destinations that are a destination-specific name for a transform the
 * builder already has: Splunk raw / Elastic integration / SecOps raw are passthrough, Splunk/Elastic JSON
 * are Clean JSON. The card keeps its own key (its own pipeline,
 * `<source>_to_splunk_raw`, so Splunk raw and Elastic integration never collide); only
 * the transform is shared. Everything else builds as itself.
 */
const FLOW_BUILD_FORMAT: Record<string, string> = {
  // Splunk TA ("Splunk parses"): the raw copy of Splunk raw; the destination
  // contract adds the TA's sourcetype (+ index) — the TA extracts at search time.
  splunk_raw: 'passthrough', splunk_ta: 'passthrough', elastic_raw: 'passthrough', chronicle_raw: 'passthrough', splunk_json: 'json', elastic_json: 'json',
};

export function flowBuildFormat(fmt: string): string {
  return FLOW_BUILD_FORMAT[fmt] ?? fmt;
}

/**
 * The format the SCORER sees for a flow pipeline (what `deployed` records).
 * Same as the build format, except a card whose destination contract is graded
 * on its own key: `splunk_ta` builds as passthrough, but must reach
 * `scoreAuthoritative` as `splunk_ta` or its TA cap (capSplunkTa) never runs.
 */
export function flowScoreFormat(fmt: string): string {
  return fmt === 'splunk_ta' ? 'splunk_ta' : flowBuildFormat(fmt);
}

/** A raw-only format: `passthrough` itself, or a raw copy that builds as passthrough (Splunk raw, …). */
export function isRawOnlyFormat(fmt: string): boolean {
  return flowBuildFormat(fmt) === 'passthrough';
}
