// Instance draft store: drafts the AI wrote on this install, shared through App KV
// (iframe) or browser localStorage (standalone), overlaid on the published library.
// Storage is an injectable adapter so the logic stays pure and testable.

import type { Entry, Library } from './goatpedia';
import { checkDraft, draftShapeProblems } from './goatpedia-draft';
import type { DraftEntry, DraftProblem } from './goatpedia-draft';
import { parseKvJson } from './golden-kv';
import { getRunMode } from './run-mode';
import { recordSyntheticLines } from './sample-provenance';
import type { RunMode } from './run-mode';
import { safeGetItem, safeRemoveItem, safeSetItemDurable } from './safe-storage';

export const DRAFT_KEY_PREFIX = 'goatpedia-drafts/';
export const DRAFT_INDEX_KEY = `${DRAFT_KEY_PREFIX}index`;
export const NOT_PUBLISHED_DAYS = 30;

export interface DraftStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

const draftKey = (id: string): string => `${DRAFT_KEY_PREFIX}${id}`;

/**
 * Fields that could hold what the user pasted. A draft is the AI's synthetic entry, never that.
 * Values the AI copied from the pasted sample INTO the entry (logs[].sample, summary, …) are removed
 * earlier, by sanitizeAppDraft (goatpedia-draft.ts), which compares the draft against input.sample.
 */
const INPUT_FIELDS = ['input', 'sample', 'samples', 'originalSample', 'userSample', 'rawSample'];

function storable(entry: DraftEntry): DraftEntry {
  const copy: Record<string, unknown> = { ...entry };
  for (const k of INPUT_FIELDS) delete copy[k];
  return copy as DraftEntry;
}

/**
 * The index of shared drafts. A missing index is an empty one; a read that FAILED (KV 403/500,
 * network) or came back unreadable throws: read as empty, the next save would write an index with
 * one id and every colleague's draft would drop out of search for good.
 */
async function readIndex(store: DraftStore): Promise<string[]> {
  const raw = await store.get(DRAFT_INDEX_KEY);
  if (raw === null || !raw.trim()) return [];
  const v = parseKvJson(raw);
  if (!Array.isArray(v)) throw new Error('the shared draft index could not be read');
  return v.filter((x): x is string => typeof x === 'string');
}

async function readDoc(store: DraftStore, id: string): Promise<Record<string, unknown> | null> {
  const raw = await store.get(draftKey(id));
  if (raw === null || !raw.trim()) return null;
  const v = parseKvJson(raw);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

export interface SaveDraftResult { ok: boolean; reason?: string; deleted: string[] }
export interface SaveDraftOptions {
  /** Who is saving (one id per browser, see drafterId). A draft another drafter shared is never overwritten. */
  drafter?: string;
}

/**
 * What stops a draft being shared on the instance: a privacy finding (SPEC: "Any finding blocks
 * sharing and publishing"), a shape the article view cannot render, or an id that cannot be a key.
 * The other checks (unknown category, a log sourcetype not listed, a key the sample does not parse
 * to) are Goatpedia publishing rules: the banner lists them, they do not keep the draft from the team.
 */
export function sharingBlockers(entry: DraftEntry, categories: Record<string, unknown> = {}): DraftProblem[] {
  const check = checkDraft(entry, categories);
  return [
    ...draftShapeProblems(entry),
    ...check.problems.filter((p) => p.kind === 'privacy' || p.field === 'id'),
  ];
}

export async function saveDraft(
  store: DraftStore, entry: DraftEntry, publishedIds: string[] = [],
  categories: Record<string, unknown> = {}, opts: SaveDraftOptions = {},
): Promise<SaveDraftResult> {
  const published = new Set(publishedIds);
  let ids = await readIndex(store);
  const deleted: string[] = [];
  // Housekeeping first: a draft that has since been published is dropped from the store.
  for (const id of ids) {
    if (published.has(id)) { await store.remove(draftKey(id)); deleted.push(id); }
  }
  ids = ids.filter((id) => !published.has(id));
  const writeIndex = async (add?: string) => {
    // Re-read just before writing: a colleague who saved since our first read keeps their entry.
    const now = (await readIndex(store)).filter((id) => !published.has(id));
    const next = [...new Set([...now, ...ids, ...(add ? [add] : [])])];
    await store.set(DRAFT_INDEX_KEY, JSON.stringify(next));
  };
  const refuse = async (reason: string): Promise<SaveDraftResult> => {
    if (deleted.length) await writeIndex();
    return { ok: false, reason, deleted };
  };

  const blockers = sharingBlockers(entry, categories);
  if (blockers.length) return refuse(blockers.map((p) => `${p.field}: ${p.reason}`).join('; '));
  if (published.has(entry.id)) return refuse('already published');
  // First writer wins: a draft with this id that someone else shared stays theirs.
  const existing = await readDoc(store, entry.id);
  if (existing && (!opts.drafter || existing.drafter !== opts.drafter)) {
    return refuse(`a colleague already shared a draft with the id "${entry.id}" on this instance: open it from search`);
  }
  const doc: Record<string, unknown> = { ...storable(entry), savedAt: new Date().toISOString() };
  if (opts.drafter) doc.drafter = opts.drafter;
  await store.set(draftKey(entry.id), JSON.stringify(doc));
  await writeIndex(entry.id);
  return { ok: true, deleted };
}

/**
 * Where a draft's save stands, as the article view reports it. `saved` only after saveDraft
 * returned ok (the write landed); `refused` = saveDraft said no (checks, already published);
 * `failed` = the write itself threw (KV PUT refused, browser storage full).
 */
export type DraftSaveState =
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; reason: string };

/** The save state a finished saveDraft call means. */
export function saveStateOf(r: SaveDraftResult): DraftSaveState {
  return r.ok ? { kind: 'saved' } : { kind: 'refused', reason: r.reason || 'draft failed its checks' };
}

/**
 * The one-line state under the draft banner. It says "on this instance" ONLY for a draft whose
 * save landed in App KV (iframe); in standalone the draft sits in this browser only. A refused,
 * failed, pending or never-attempted save says it was not shared, never the equivalent of "Saved".
 */
export function draftStateLine(input: {
  privacyFindings: number; save: DraftSaveState | undefined; notPublished?: boolean; mode: RunMode;
}): string {
  const { privacyFindings, save, notPublished, mode } = input;
  if (privacyFindings > 0) return 'not shared: fix privacy findings';
  if (!save) return 'not shared: not saved';
  if (save.kind === 'saving') return 'saving…';
  if (save.kind === 'refused') return `not shared: ${save.reason}`;
  if (save.kind === 'failed') return `not shared: saving failed (${save.reason})`;
  if (mode === 'iframe') return notPublished ? 'not published' : 'on this instance';
  return notPublished ? 'not published · in this browser only' : 'in this browser only';
}

/** Shared drafts. A failed index read throws (the caller keeps what it had); one unreadable draft is skipped. */
export async function loadDrafts(store: DraftStore): Promise<DraftEntry[]> {
  const out: DraftEntry[] = [];
  for (const id of await readIndex(store)) {
    try {
      const doc = await readDoc(store, id);
      if (!doc) continue;
      delete doc.drafter; // who saved it is the store's business, never part of the entry
      out.push(doc as unknown as DraftEntry);
    } catch { /* an unreadable draft is skipped, not fatal */ }
  }
  return out;
}

const DRAFTER_KEY = 'goatpedia-drafter';
/** One id per browser, so a drafter can save their own draft again but never a colleague's. */
export function drafterId(): string {
  const have = safeGetItem(DRAFTER_KEY);
  if (have) return have;
  const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  safeSetItemDurable(DRAFTER_KEY, id);
  return id;
}

export type MergedEntry = Entry & { draft?: true; unreviewed?: true; notPublished?: boolean };

/** The library the screen searches: published entries plus unreviewed drafts. */
export function mergeDrafts(lib: Library, drafts: DraftEntry[], now: Date | number = Date.now()): Library {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const published = new Set(lib.entries.map((e) => e.id));
  const extra: MergedEntry[] = [];
  for (const d of drafts) {
    // A malformed document (stored before the shape check, or written by hand) would throw in
    // search() or the article view for every user of the instance: it is never listed.
    if (draftShapeProblems(d).length || typeof d.id !== 'string') continue;
    if (published.has(d.id)) continue;
    const stamp = Date.parse((d as { savedAt?: string }).savedAt || d.updated || '');
    const old = Number.isFinite(stamp) && nowMs - stamp > NOT_PUBLISHED_DAYS * 86_400_000;
    const e: MergedEntry = { ...(d as unknown as Entry), status: 'unreviewed' as unknown as Entry['status'], draft: true, unreviewed: true };
    if (old) e.notPublished = true;
    extra.push(e);
  }
  return { ...lib, entries: [...lib.entries, ...extra] };
}

/**
 * Build a pack from a draft: its sample lines are synthetic, so they are recorded as AI-written in
 * the provenance registry (src/sample-provenance.ts). That keeps them out of goldens and the pool.
 */
export function tagDraftSample(entry: DraftEntry): string[] {
  const lines: string[] = [];
  for (const l of Array.isArray(entry.logs) ? entry.logs : []) {
    if (l && typeof l.sample === 'string') lines.push(...l.sample.split(/\r?\n/).filter((x) => x.trim()));
  }
  if (lines.length) recordSyntheticLines(lines);
  return lines;
}

const apiBase =(): string => {
  const w = typeof window !== 'undefined' ? (window as unknown as { CRIBL_API_URL?: string }).CRIBL_API_URL : undefined;
  return w && w.length > 0 ? w.replace(/\/+$/, '') : '/api/v1';
};

/** App KV in the iframe, browser localStorage everywhere else. */
export function defaultDraftStore(): DraftStore {
  if (getRunMode() === 'iframe') {
    const url = (k: string) => `${apiBase()}/kvstore/${k}`;
    return {
      // 404 = not there yet. Any other failure throws: read as "empty" it would wipe the shared index.
      async get(k) {
        const r = await fetch(url(k));
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`Reading shared drafts failed (${r.status})`);
        return r.text();
      },
      async set(k, v) {
        const r = await fetch(url(k), { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: v });
        if (!r.ok) throw new Error(`Saving the draft failed (${r.status})`);
      },
      async remove(k) { try { await fetch(url(k), { method: 'DELETE' }); } catch { /* best effort */ } },
    };
  }
  return {
    async get(k) { return safeGetItem(k); },
    // Only the memory fallback took it (quota full, no localStorage): a reload loses it, so it did not land.
    async set(k, v) { if (!safeSetItemDurable(k, v)) throw new Error('browser storage refused the draft'); },
    async remove(k) { safeRemoveItem(k); },
  };
}
