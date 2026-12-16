// Repair must never edit the functions buildUsageOptimizationFunctions emitted
// in a `<base>_usage_optimized` pipeline (spec 299 Scoring). Every repair path
// (standalone handleRepairPipeline, iframe repairPipelineClient, the deferred
// proposeRepairPatch) goes through repairKeepingUsageOptimization: the AI sees
// only the other functions, anything optimization-looking it returns is dropped,
// and the original optimization functions are put back where they were.
// Imports nothing, so it is safe in the browser, the Backend Function and node.

export const USAGE_OPTIMIZED_SUFFIX = '_usage_optimized';
export const USAGE_OPTIMIZATION_DESCRIPTION_PREFIX = 'Usage optimization:';

type Fn = { description?: unknown; [k: string]: unknown };

export function isUsageOptimizedPipeline(pipelineId: unknown): boolean {
  return typeof pipelineId === 'string' && pipelineId.toLowerCase().endsWith(USAGE_OPTIMIZED_SUFFIX);
}

export function isUsageOptimizationFunction(fn: unknown): boolean {
  const d = (fn as Fn | null)?.description;
  return typeof d === 'string' && d.trim().startsWith(USAGE_OPTIMIZATION_DESCRIPTION_PREFIX);
}

/**
 * Never a golden: a `_usage_optimized` pipeline (or a function list holding the
 * optimization functions) drops keys based on one customer's searches. Stored, it
 * would be served to other builds and could reach the public pool. Reason or null.
 */
export function usageGoldenRefusal(pipelineId: unknown, functions?: unknown): string | null {
  return isUsageOptimizedPipeline(pipelineId) || (Array.isArray(functions) && functions.some(isUsageOptimizationFunction))
    ? 'a usage-optimized pipeline is built from consumer data and is never stored as a golden' : null;
}

export type UsageOptimizationSplit<T> = { protectedFns: { fn: T; anchor: number }[]; rest: T[] };

/** Split a pipeline's functions into the protected optimization functions and the repairable rest. */
export function splitUsageOptimizationFunctions<T>(pipelineId: unknown, functions: T[]): UsageOptimizationSplit<T> {
  const list = Array.isArray(functions) ? functions : [];
  if (!isUsageOptimizedPipeline(pipelineId)) return { protectedFns: [], rest: list.slice() };
  const protectedFns: { fn: T; anchor: number }[] = [];
  const rest: T[] = [];
  for (const fn of list) {
    if (isUsageOptimizationFunction(fn)) protectedFns.push({ fn, anchor: rest.length });
    else rest.push(fn);
  }
  return { protectedFns, rest };
}

/**
 * Put the protected functions back around the repaired rest. A function that sat
 * before every repairable one stays first, one after all of them stays last, one
 * in between keeps its position counted in repairable functions (clamped).
 * Optimization-looking functions the AI returned are dropped: only the originals count.
 */
export function mergeUsageOptimizationFunctions<T>(split: UsageOptimizationSplit<T>, repaired: T[]): T[] {
  const list = Array.isArray(repaired) ? repaired : [];
  if (!split.protectedFns.length) return list.slice();
  const repairedRest = list.filter(f => !isUsageOptimizationFunction(f));
  const origRest = split.rest.length;
  const slots: T[][] = Array.from({ length: repairedRest.length + 1 }, () => []);
  for (const p of split.protectedFns) {
    const at = p.anchor >= origRest ? repairedRest.length : Math.min(p.anchor, repairedRest.length);
    slots[at].push(p.fn);
  }
  const out: T[] = [...slots[0]];
  repairedRest.forEach((f, i) => { out.push(f, ...slots[i + 1]); });
  return out;
}

/**
 * Run one repair over the repairable functions only, then restore the protected
 * ones untouched. An empty/invalid repair result gives `functions: []` so each
 * caller keeps its own "the model returned nothing" handling.
 */
export async function repairKeepingUsageOptimization<T>(
  pipelineId: unknown, functions: T[], repair: (rest: T[]) => Promise<T[]> | T[],
): Promise<{ functions: T[]; keptOptimization: number }> {
  const split = splitUsageOptimizationFunctions(pipelineId, functions);
  const repaired = await repair(split.rest);
  const kept = split.protectedFns.length;
  if (!Array.isArray(repaired) || !repaired.length) return { functions: [], keptOptimization: kept };
  return { functions: mergeUsageOptimizationFunctions(split, repaired), keptOptimization: kept };
}
