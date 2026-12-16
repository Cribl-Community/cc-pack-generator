/**
 * Built-in extraction for a JSON object carried inside a frame — usually syslog:
 *
 *   <46>Nov 24 13:04:07 host |TGD|lmi_access_log|TGD| {"remote-ip":"…",…} StormMetadata{k="v", …}
 *
 * For a sourcetype with no static parser and no golden, the AI used to write
 * this parse from scratch, and the sample was classified as key=value (see
 * `findEmbeddedJsonObject`). The shape needs no AI: the frame is read with one
 * regex, the object with a JSON Parser, and a `Name{k="v", …}` trailer with a
 * kvp Parser. It is offered as an extraction CANDIDATE, scored like the others;
 * best wins.
 *
 * Every function here was previewed live on pack_gen (2026-12-07):
 *   - a JSON Parser ignores `cleanFields` (keys stay `remote-ip`), so a `rename`
 *     with `renameExpr` cleans the top-level names — generically, including
 *     keys the sample did not carry;
 *   - a kvp Parser with `,` delimiter and `cleanFields` reads the trailer
 *     (`storm.dsa.entryNode` → `storm_dsa_entryNode`).
 *
 * Pure and dependency-light (sample-format only): no AI, no network.
 */
import { planExtraction } from './extraction-complexity';

export { CLEAN_NAME_RENAME_EXPR } from './extraction-complexity';

export interface FramedJsonPlan {
  /** `syslog` when the frame is a syslog header, else `prefix`. */
  frame: 'syslog' | 'prefix';
  /** Name of a `Name{k="v", …}` trailer, when the lines carry one. */
  trailer: string | null;
  /** The sample's JSON keys that need the rename. */
  unsafeKeys: string[];
  functions: any[];
}

/**
 * Plan the extraction, or null when the sample is not framed JSON (bare JSON
 * has its own path; a mixed or brace-ambiguous trailer goes to AI).
 */
export function planFramedJsonExtraction(events: string[] | string): FramedJsonPlan | null {
  const plan = planExtraction(events);
  if (!plan || plan.payloadFormat !== 'json' || !plan.frame) return null;
  return { frame: plan.frame, trailer: plan.trailer, unsafeKeys: plan.unsafeKeys, functions: plan.functions };
}
