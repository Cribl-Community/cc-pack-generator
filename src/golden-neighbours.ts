/**
 * Golden neighbours: pure, browser-safe lookup of structurally similar verified
 * parsers (Jaccard over sample key sets). No AI, API, data or node imports.
 */
import type { SampleFingerprint } from './source-recognition';

export const NEIGHBOUR_MIN_KEYS = 4;
export const NEIGHBOUR_MIN_SIMILARITY = 0.35;
export const NEIGHBOUR_LIMIT = 3;
export const NEIGHBOUR_PROMPT_BUDGET = 6000;

export type NeighbourIndexEntry = {
  sourcetype: string;
  format: 'json' | 'kvp' | 'cef';
  wire: string | null;
  keys: string[];
  score: number;
  functionsHash: string;
};

export type Neighbour = {
  sourcetype: string;
  wire: string | null;
  similarity: number;
  score: number;
  sharedKeys: number;
  functionsHash: string;
};

function overlap(a: string[], b: string[]): { shared: number; similarity: number } {
  const A = new Set(a.map(k => k.toLowerCase()));
  const B = new Set(b.map(k => k.toLowerCase()));
  if (A.size < NEIGHBOUR_MIN_KEYS || B.size < NEIGHBOUR_MIN_KEYS) return { shared: 0, similarity: 0 };
  let shared = 0;
  for (const k of A) if (B.has(k)) shared++;
  const union = A.size + B.size - shared;
  if (union === 0) return { shared, similarity: 0 };
  return { shared, similarity: Math.round((shared / union) * 1000) / 1000 };
}

export function neighbourSimilarity(
  fp: SampleFingerprint,
  entry: { format: string; keys: string[] },
): number {
  if (fp.format !== entry.format) return 0;
  return overlap(fp.keys, entry.keys).similarity;
}

export function findNeighbours(
  fp: SampleFingerprint,
  wire: string | null | undefined,
  index: NeighbourIndexEntry[],
  opts: { exclude?: string[]; limit?: number; minSimilarity?: number } = {},
): Neighbour[] {
  const f = fp.format as string;
  if (f !== 'json' && f !== 'kvp' && f !== 'cef') return [];
  if (fp.keys.length < NEIGHBOUR_MIN_KEYS) return [];
  const exclude = new Set((opts.exclude || []).map(s => s.toLowerCase()));
  const limit = opts.limit ?? NEIGHBOUR_LIMIT;
  const min = opts.minSimilarity ?? NEIGHBOUR_MIN_SIMILARITY;
  const out: Neighbour[] = [];
  for (const e of index) {
    if (exclude.has(e.sourcetype.toLowerCase())) continue;
    if (wire != null && e.wire != null && wire !== e.wire) continue;
    if (e.format !== fp.format) continue;
    const { shared, similarity } = overlap(fp.keys, e.keys);
    if (similarity <= 0 || similarity < min) continue;
    out.push({
      sourcetype: e.sourcetype,
      wire: e.wire,
      similarity,
      score: e.score,
      sharedKeys: shared,
      functionsHash: e.functionsHash,
    });
  }
  out.sort((a, b) =>
    b.similarity - a.similarity ||
    b.score - a.score ||
    (a.sourcetype < b.sourcetype ? -1 : a.sourcetype > b.sourcetype ? 1 : 0));
  return out.slice(0, Math.max(0, limit));
}

/** Hard cap on the reference-parser block an AI parse prompt carries. */
export const PARSE_EXAMPLES_MAX_CHARS = 8000;

/**
 * Cap a reference-parser block at `max` characters, cut at the last example
 * boundary (`\n# `) so no example is ever sent half-written (mid-JSON).
 * Non-string / empty → ''. A cut that leaves no complete example → ''.
 * Mirrors capParseExamples in scripts/ai-advisor.mjs (pure Node, cannot import
 * this file); tests/parse-examples-channel-test.mjs pins the two together.
 */
export function capParseExamples(examples: unknown, max: number = PARSE_EXAMPLES_MAX_CHARS): string {
  if (typeof examples !== 'string') return '';
  const text = examples.trim();
  if (!text) return '';
  if (text.length <= max) return text;
  const cut = text.slice(0, max).lastIndexOf('\n# ');
  if (cut <= 0) return '';
  const kept = text.slice(0, cut);
  return kept.includes('\n# ') || kept.startsWith('# ') ? kept : '';
}

export function neighbourExamplesPrompt(
  examples: { sourcetype: string; similarity: number; functions: unknown[] }[],
  budget: number = NEIGHBOUR_PROMPT_BUDGET,
): string {
  const blocks: string[] = [];
  let total = 0;
  for (const ex of examples) {
    const json = JSON.stringify(ex.functions);
    if (total + json.length > budget) continue;
    total += json.length;
    blocks.push(`# ${ex.sourcetype} — ${Math.round(ex.similarity * 100)}% key overlap\n${json}`);
  }
  if (!blocks.length) return '';
  return [
    'REFERENCE PARSERS (verified on structurally similar sources — adapt, do not copy):',
    'Use them only to choose methods (serde vs regex, cleanFields, chain order, where log_time comes from).',
    'Extract only fields that exist in THIS sample. Never copy a field name, literal, regex or filter this sample does not contain. If none fits, ignore them.',
    ...blocks,
  ].join('\n');
}
