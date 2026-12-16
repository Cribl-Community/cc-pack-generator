// Section-by-section Goatpedia draft runner. One AI call per section, each bounded, never retried.
import { parse as parseYaml } from 'yaml';
import { IFRAME_SAFE_CALL_MS } from './ai-budget';
import { SECTIONS, checkDraft, draftPrompt, identityContext, repairDraftShape, sanitizeAppDraft } from './goatpedia-draft';
import type { DraftCheck, DraftContext, DraftEntry, DraftInput, DroppedSection, SectionResult } from './goatpedia-draft';

export interface DraftProgress { section: string; state: 'drafting' | 'ok' | 'dropped'; reason?: string }
export type InvokeAi = (req: { system: string; user: string; signal?: AbortSignal }) => Promise<unknown>;
export interface RunDraftOptions {
  invokeAi: InvokeAi;
  onProgress?: (p: DraftProgress) => void;
  signal?: AbortSignal;
  /** Per-call bound; defaults to IFRAME_SAFE_CALL_MS. */
  timeoutMs?: number;
  categories?: Record<string, unknown>;
}
export interface DraftRunResult {
  entry: DraftEntry;
  dropped: DroppedSection[];
  check: DraftCheck;
  stopped?: boolean;
  reason?: string;
}

const URL_RE = /\bhttps?:\/\/[^\s"'<>)]+/gi;
const CVE_RE = /\bCVE-\d{4}-\d{4,}\b/gi;
function scrub(v: unknown): unknown {
  if (typeof v === 'string') return v.replace(URL_RE, '').replace(CVE_RE, '').trim();
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, scrub(x)]));
  return v;
}

function parseReply(reply: unknown): unknown {
  if (reply && typeof reply === 'object') return reply;
  if (typeof reply !== 'string') throw new Error('empty reply');
  let t = reply.trim();
  const fence = t.match(/```(?:json|ya?ml)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch { /* try YAML */ }
  const y = parseYaml(t);
  if (!y || typeof y !== 'object') throw new Error('reply is not an object or list');
  return y;
}

function withTimeout<T>(run: (s: AbortSignal) => Promise<T>, ms: number, outer?: AbortSignal): Promise<T> {
  const ctl = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const onOuter = () => { ctl.abort(); reject(new Error('aborted')); };
    const timer = setTimeout(() => { ctl.abort(); reject(new Error(`timeout after ${ms}ms`)); }, ms);
    if (outer?.aborted) onOuter();
    else outer?.addEventListener('abort', onOuter, { once: true });
    run(ctl.signal).then(resolve, reject).finally(() => { clearTimeout(timer); outer?.removeEventListener('abort', onOuter); });
  });
}

export async function runDraft(input: DraftInput, opts: RunDraftOptions): Promise<DraftRunResult> {
  const ms = opts.timeoutMs ?? IFRAME_SAFE_CALL_MS;
  const results: SectionResult[] = [];
  const progress = (p: DraftProgress) => opts.onProgress?.(p);
  let stopReason: string | undefined;
  // Later sections see the category keys and what identity produced, so they reuse its sourcetypes.
  const context: DraftContext = { categories: Object.keys(opts.categories ?? {}) };
  for (const section of SECTIONS) {
    if (opts.signal?.aborted) { stopReason = 'aborted'; break; }
    progress({ section, state: 'drafting' });
    try {
      const p = draftPrompt(section, input, context);
      const reply = await withTimeout((signal) => opts.invokeAi({ ...p, signal }), ms, opts.signal);
      let data: unknown;
      try { data = scrub(parseReply(reply)); } catch (err) { throw new Error(`parse: ${(err as Error).message}`); }
      results.push({ section, data });
      if (section === 'identity') context.identity = identityContext(data);
      progress({ section, state: 'ok' });
    } catch (err) {
      const msg = (err as Error).message || String(err);
      const reason = msg.startsWith('parse:') || msg.startsWith('timeout') ? msg : `error: ${msg}`;
      results.push({ section, error: reason });
      progress({ section, state: 'dropped', reason });
      if (section === 'identity') {
        stopReason = `identity section dropped (${reason}); no id is possible, so the draft was stopped`;
        break;
      }
      if (msg === 'aborted') { stopReason = 'aborted'; break; }
    }
  }
  const sanitized = sanitizeAppDraft(results, input);
  // A badly shaped part (an optimization whose stream came back as text, a detection with no signals)
  // is removed and reported; the sections that passed still open (SPEC: a failed section never blocks).
  const repaired = repairDraftShape(sanitized.entry);
  const entry = repaired.entry;
  const dropped = [...sanitized.dropped, ...repaired.dropped];
  // What the sanitiser removed after a section came back ok (values copied from the user's sample)
  // gets its own progress line, so the SE sees why a log is missing.
  const failed = new Set(results.filter((r) => r.error || !r.data || typeof r.data !== 'object').map((r) => r.section));
  const removed = new Map<string, string[]>();
  for (const d of sanitized.dropped) if (!failed.has(d.section)) removed.set(d.section, [...(removed.get(d.section) || []), d.reason]);
  for (const [section, reasons] of removed) progress({ section: `${section}: copied from your sample`, state: 'dropped', reason: reasons.join('; ') });
  const shaped = new Map<string, string[]>();
  for (const d of repaired.dropped) shaped.set(d.section, [...(shaped.get(d.section) || []), d.reason]);
  for (const [section, reasons] of shaped) progress({ section: `${section}: wrong shape`, state: 'dropped', reason: reasons.join('; ') });
  const check = checkDraft(entry, opts.categories ?? {}, input);
  const out: DraftRunResult = { entry, dropped, check };
  if (stopReason) { out.stopped = true; out.reason = stopReason; }
  return out;
}
