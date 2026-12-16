// "Draft this source": the Goatpedia empty state's way to draft an article for a source the
// library does not have yet. The SE fills a small form (name prefilled from the search), sees
// the existing entries it may already be ("Did you mean …?"), and only after dismissing those
// does drafting start: one AI call per section through runDraft, one progress line each.
// The parent never renders this in backend run mode. The finished draft stays in state here
// (the draft view that renders it comes next; until then a short placeholder shows).
import { useEffect, useRef, useState } from 'react';
import { SITE_URL, type Library } from './goatpedia';
import { emptyDraftForm, findCandidates, toDraftInput, type Candidate, type DraftEntry, type DraftForm } from './goatpedia-draft';
import { runDraft, type DraftProgress, type DraftRunResult } from './goatpedia-draft-run';
import { invokeAi, isAiConfigured } from './ai-client';

type Phase =
  | { kind: 'closed' }
  | { kind: 'form' }
  | { kind: 'candidates'; list: Candidate[] }
  | { kind: 'drafting' }
  | { kind: 'done'; result: DraftRunResult }
  | { kind: 'failed'; reason: string };

const FIELDS: [keyof DraftForm, string, 'input' | 'textarea', string][] = [
  ['name', 'Name', 'input', 'Acme Widget Firewall'],
  ['vendor', 'Vendor', 'input', 'Acme'],
  ['sourcetypes', 'Sourcetypes', 'input', 'acme:traffic, acme:system'],
  ['format', 'Format', 'input', 'kv, json, csv, syslog, cef…'],
  ['links', 'Links', 'textarea', 'Vendor documentation pages, one per line'],
  ['sample', 'Sample', 'textarea', 'A sample log line. It goes to the AI as a structure hint; none of its values are kept in the draft'],
  ['notes', 'Notes', 'textarea', 'Anything else the draft should know'],
];

const STATE_LABEL: Record<DraftProgress['state'], string> = { drafting: 'drafting…', ok: 'ok', dropped: 'dropped' };

export default function GoatpediaDraftForm({ lib, query, onOpen, onDrafted }: {
  lib: Library; query: string; onOpen: (id: string) => void; onDrafted: (entry: DraftEntry) => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'closed' });
  const [f, setF] = useState<DraftForm>(() => emptyDraftForm(query));
  const [progress, setProgress] = useState<DraftProgress[]>([]);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  if (!isAiConfigured()) {
    return (
      <div className="gp-draft">
        <button type="button" className="btn" disabled>Draft this source</button>
        <p className="gp-draft-note">
          Drafting an article needs an AI provider, and none is configured in this app (Settings › AI).
          Until one is, the full library is on the <a href={SITE_URL} target="_blank" rel="noopener">public Goatpedia site</a>.
        </p>
      </div>
    );
  }

  // The name always comes from the search as it is when the form opens, not when this mounted.
  const openForm = () => { setF(emptyDraftForm(query)); setProgress([]); setPhase({ kind: 'form' }); };

  const startDraft = () => {
    const input = toDraftInput(f);
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setProgress([]);
    setPhase({ kind: 'drafting' });
    const onProgress = (p: DraftProgress) => setProgress((cur) => {
      const i = cur.findIndex((x) => x.section === p.section);
      if (i < 0) return [...cur, p];
      const next = cur.slice();
      next[i] = p;
      return next;
    });
    runDraft(input, {
      invokeAi: ({ system, user }) => invokeAi(system, user, 4096),
      onProgress,
      signal: ctl.signal,
      categories: lib.categories,
    })
      .then((result) => {
        if (ctl.signal.aborted) return;
        setPhase({ kind: 'done', result });
        // The article view opens straight away; a stopped run has no article to show.
        if (!result.stopped) onDrafted(result.entry as DraftEntry);
      })
      .catch((err: unknown) => { if (!ctl.signal.aborted) setPhase({ kind: 'failed', reason: err instanceof Error ? err.message : 'Drafting failed' }); });
  };

  const submit = () => {
    if (!f.name.trim()) return;
    // "Did you mean …?" first: drafting waits until the SE dismisses these.
    const list = findCandidates(lib, toDraftInput(f));
    if (list.length) setPhase({ kind: 'candidates', list });
    else startDraft();
  };

  if (phase.kind === 'closed') {
    return (
      <div className="gp-draft">
        <button type="button" className="btn" onClick={openForm}>Draft this source</button>
      </div>
    );
  }

  return (
    <div className="gp-draft">
      {phase.kind === 'form' ? (
        <form className="gp-draft-form" onSubmit={(ev) => { ev.preventDefault(); submit(); }}>
          <h3>Draft this source</h3>
          {FIELDS.map(([k, label, kind, ph]) => (
            <label key={k}>
              <span>{label}</span>
              {kind === 'input'
                ? <input name={k} value={f[k]} placeholder={ph} required={k === 'name'} onChange={(ev) => setF({ ...f, [k]: ev.target.value })} />
                : <textarea name={k} value={f[k]} placeholder={ph} rows={k === 'sample' ? 4 : 2} onChange={(ev) => setF({ ...f, [k]: ev.target.value })} />}
            </label>
          ))}
          <div className="gp-draft-actions">
            <button type="submit" className="btn" disabled={!f.name.trim()}>Draft it</button>
            {' '}<button type="button" className="btn gp-secondary" onClick={() => setPhase({ kind: 'closed' })}>Cancel</button>
          </div>
        </form>
      ) : phase.kind === 'candidates' ? (
        <div className="gp-draft-cands">
          <h3>Did you mean …?</h3>
          <ul>
            {phase.list.map((c) => (
              <li key={c.entry.id}>
                <button type="button" className="gp-cand" onClick={() => onOpen(c.entry.id)}>{c.entry.name}</button>
                <span className="gp-cand-why"> {c.entry.vendor} · {c.reason}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="btn" onClick={startDraft}>None of these, draft it</button>
          {' '}<button type="button" className="btn gp-secondary" onClick={() => setPhase({ kind: 'form' })}>Back to the form</button>
        </div>
      ) : (
        <div className="gp-draft-run">
          <h3>Drafting {f.name.trim()}</h3>
          <ul className="gp-draft-progress">
            {progress.map((p) => (
              <li key={p.section} data-state={p.state}>
                <b>{p.section}</b>: {STATE_LABEL[p.state]}{p.state === 'dropped' && p.reason ? ` (${p.reason})` : ''}
              </li>
            ))}
          </ul>
          {phase.kind === 'done' ? (
            <p className="gp-draft-note">
              {phase.result.stopped
                ? `Drafting stopped: ${phase.result.reason || 'a required section was dropped'}.`
                : `Draft ready: ${phase.result.entry.name || f.name.trim()}${phase.result.check.ok ? '' : ` (${phase.result.check.problems.length} problem${phase.result.check.problems.length === 1 ? '' : 's'} to fix)`}.`}
            </p>
          ) : phase.kind === 'failed' ? (
            <p className="gp-draft-note">Drafting failed: {phase.reason}.</p>
          ) : null}
          {phase.kind !== 'drafting'
            ? <button type="button" className="btn gp-secondary" onClick={openForm}>Start again</button>
            : <button type="button" className="btn gp-secondary" onClick={() => { abort.current?.abort(); setPhase({ kind: 'form' }); }}>Stop</button>}
        </div>
      )}
    </div>
  );
}
