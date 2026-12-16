import { useRef, useState } from 'react';
import { liveCapture, downloadSample, downloadPackSample, listGroupAndPackSamples, getRunMode } from './api';
import { normalizeSampleText, repairXmlEventBreaking, xmlRepairNotice } from './sample-io';
import { saveBoardSample, type BoardSampleMeta } from './whiteboard-store';
import { SanitizeWizard } from './sanitize-wizard';
import { checkDemoSample, demoSampleTarget } from './demo-sample-check';
import { searchSupportedSourcetypes } from './pack-builder';
import { detectSourcetypeFromSample, type DetectSampleOptions } from './sample-sourcetype-detect';

export const keepFocus = (e: { preventDefault(): void }) => e.preventDefault();

export type OwnSampleMeta = BoardSampleMeta & { eventCount: number };
type SourceMode = BoardSampleMeta['sourceMode'];

export interface DemoSampleState { text: string; sourceMode: SourceMode; sanitised: boolean; label: string }

/** A later text edit means the text is no longer what was sanitised. */
export function applyTextEdit(s: DemoSampleState, text: string): DemoSampleState {
  return { ...s, text, sanitised: false };
}
/** Sanitize sample replaces the events and marks them sanitised. */
export function applySanitised(s: DemoSampleState, events: string[]): DemoSampleState {
  return { ...s, text: events.join('\n'), sanitised: true };
}
/** The tabs this modal offers: there is no AI-generate and no reference-sample tab.
 *  The worker-group/pack picker and live capture both read from a worker group, so with no group
 *  (the validation screen comes before the worker-group step) they are hidden, never shown to fail
 *  on `/m//system/samples`. */
export function demoSampleTabs(liveCaptureAvailable: boolean, hasGroup = true): string[] {
  const tabs = ['paste', 'upload'];
  if (hasGroup) tabs.push('existing');
  if (liveCaptureAvailable && hasGroup) tabs.push('live-capture');
  return tabs;
}
/** A usable worker-group id, or '' when there is none. */
export function demoSampleGroup(group: string | undefined | null): string {
  return typeof group === 'string' ? group.trim() : '';
}
export function splitEvents(text: string): string[] {
  return text.split(/\r?\n/).filter(l => l.trim() !== '');
}
export function trimMessage(kept: number, total: number): string {
  return kept < total ? `Only the first ${kept} of ${total} events fit the demo sample limit and were saved.` : '';
}

/** Show "No supported source recognised" and the catalogue search only once detection has
 *  actually answered for the CURRENT text. Before that (first keystroke, mid-edit) nothing was
 *  checked, so claiming "nothing recognised" would be false — and the block would mount, then
 *  unmount on the blur-triggered detection, swallowing the click into its search box. */
export function showUnknownBlock(input: { targetKind: 'picked' | 'proposed' | 'unknown'; detecting: boolean; checkedText: string; text: string }): boolean {
  return input.targetKind === 'unknown' && !input.detecting && input.checkedText === input.text && splitEvents(input.text).length > 0;
}

/** The meta Save and adopt both store with a sample. */
export function sampleMeta(s: DemoSampleState): BoardSampleMeta {
  return { sourceMode: s.sourceMode, sanitised: s.sanitised, label: s.label };
}
/** The popup's effective pick: the prop sourcetype, else the one adopted in the popup. */
export function effectivePick(sourcetypeProp: string | undefined | null, adopted: string | undefined | null): string {
  return (sourcetypeProp || '').trim() || (adopted || '').trim();
}

export type AdoptOutcome =
  | { ok: false; error: string }
  | { ok: true; sourcetype: string; notice: string; meta: OwnSampleMeta };

/** Adopt X for a row without a source: check the sample for X first (a block stops it, nothing
 *  saved), then save under X; a failed save stops it too. Only success carries meta for onAdopt. */
export async function runAdopt(input: {
  boardId: string; sourcetype: string; state: DemoSampleState; detectedSourcetype: string;
  destFormats: readonly string[]; save?: typeof saveBoardSample;
}): Promise<AdoptOutcome> {
  const x = input.sourcetype.trim();
  const events = splitEvents(input.state.text);
  const check = checkDemoSample({ sourcetype: x, events, detectedSourcetype: input.detectedSourcetype, destFormats: input.destFormats });
  if (check.block) return { ok: false, error: check.block.message };
  if (!events.length) return { ok: false, error: 'Add some events first.' };
  const meta = sampleMeta(input.state);
  const r = await (input.save || saveBoardSample)(input.boardId, x, events, meta);
  if (!r.ok) return { ok: false, error: `Not saved: ${r.message}` };
  return { ok: true, sourcetype: x, notice: trimMessage(r.kept, r.total), meta: { ...meta, eventCount: r.kept } };
}

/** What the paste box does on blur, as in the wizard: re-break XML events on `<Event`, then
 *  detect. Returns the (possibly repaired) text and the repair notice ('' when unchanged). */
export function repairPastedSample(text: string): { text: string; notice: string } {
  const repaired = repairXmlEventBreaking(text);
  return { text: repaired, notice: xmlRepairNotice(text, repaired) };
}

export function DemoSampleModal({ open, onClose, boardId, sourcetype: sourcetypeProp, rowLabel, onAdopt, group: groupProp, liveCaptureAvailable, onSaved, destFormats = [], onSwitch, detectOptions }: {
  /** Test seam: forwarded to the shared detector (e.g. an offline detectApi). */
  detectOptions?: Pick<DetectSampleOptions, 'detectApi' | 'requireSanitised'>;
  /** The board's destination formats; XSIAM among them turns on its CEF requirement. */
  destFormats?: readonly string[];
  /** Switch this source to another sourcetype (the validation reducer's remove + add). */
  onSwitch?: (from: string, to: string) => void;
  open: boolean;
  onClose: () => void;
  boardId: string;
  sourcetype?: string;
  /** Label of a row that has no source yet. */
  rowLabel?: string;
  /** Adopt a sourcetype for a row without one: called after the sample is saved under it. */
  onAdopt?: (sourcetype: string, meta: OwnSampleMeta) => void;
  /** The demo's target worker group; absent/empty hides the group-backed tabs. */
  group?: string;
  /** True only when the wizard's live-capture prerequisites hold. */
  liveCaptureAvailable: boolean;
  onSaved: (meta: OwnSampleMeta) => void;
}) {
  const group = demoSampleGroup(groupProp);
  const tabs = demoSampleTabs(liveCaptureAvailable, !!group);
  const [s, setS] = useState<DemoSampleState>({ text: '', sourceMode: 'paste', sanitised: false, label: 'Pasted sample' });
  const [tab, setTab] = useState<string>('paste');
  const [existing, setExisting] = useState<{ id: string; name: string; size: number; packId?: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saved, setSaved] = useState(false);
  const [sanitiseOpen, setSanitiseOpen] = useState(false);
  const [cap, setCap] = useState({ filter: 'true', max: 100, secs: 10 });
  const fileRef = useRef<HTMLInputElement>(null);
  const [detected, setDetected] = useState('');
  const [detectReason, setDetectReason] = useState('');
  const [detecting, setDetecting] = useState(false);
  const [checkedText, setCheckedText] = useState('');
  // A later edit supersedes an in-flight detection: only the latest one may answer.
  const detectSeq = useRef(0);
  const pasted = useRef(false);
  const [query, setQuery] = useState('');
  const [adopted, setAdopted] = useState('');
  if (!open) return null;
  const sourcetype = effectivePick(sourcetypeProp, adopted);
  const target = demoSampleTarget(sourcetype, detected);
  const showUnknown = showUnknownBlock({ targetKind: target.kind, detecting, checkedText, text: s.text });
  const results = showUnknown && query.trim() ? searchSupportedSourcetypes(query, 12) : [];

  // checkDemoSample applies getRequiredXsiamSampleFormat (the XSIAM CEF requirement) and blocks Save.
  const evs = splitEvents(s.text);
  const check = checkDemoSample({ sourcetype, events: evs, detectedSourcetype: detected, destFormats });
  // The wizard's own detector (`detectSourcetypeFromSample`, what the paste box runs on blur): the
  // CEF header, every offline recogniser, then the model — and real events reach the model only
  // when sanitised if "Require sanitised samples" is on. It runs by itself whenever events land
  // (paste, blur, upload, a picked sample, a capture, Sanitize), never only on a click.
  const detect = async (text: string, sourceMode: SourceMode, sanitised: boolean) => {
    const seq = ++detectSeq.current;
    setCheckedText(text);
    if (!text.trim()) { setDetected(''); setDetectReason(''); setDetecting(false); return; }
    setDetecting(true);
    const r = await detectSourcetypeFromSample(text, { sourceMode, sanitised, ...detectOptions });
    if (seq !== detectSeq.current) return;
    setDetected(r.sourcetype);
    setDetectReason(r.sourcetype ? '' : r.reason);
    setDetecting(false);
  };

  const edit = (text: string, sourceMode: SourceMode = s.sourceMode, label = s.label) => {
    setS({ ...applyTextEdit(s, text), sourceMode, label });
    detectSeq.current++;
    setDetected(''); setDetectReason(''); setDetecting(false); setCheckedText('');
    setSaved(false);
  };
  /** Events arrived from a file, a picked sample or a capture: set them and detect at once. */
  const load = (text: string, sourceMode: SourceMode, label: string) => {
    edit(text, sourceMode, label);
    void detect(text, sourceMode, false);
  };
  const blurPaste = () => {
    if (!s.text.trim() || detecting || checkedText === s.text) return;
    const r = repairPastedSample(s.text);
    if (r.text !== s.text) { setS({ ...s, text: r.text, sanitised: false }); setNotice(r.notice); }
    void detect(r.text, s.sourceMode, r.text === s.text && s.sanitised);
  };
  /** A paste detects straight away (the blur would too, but only once the user leaves the box). */
  const changePaste = (text: string) => {
    if (!pasted.current) { edit(text, 'paste', 'Pasted sample'); return; }
    pasted.current = false;
    const r = repairPastedSample(text);
    edit(r.text, 'paste', 'Pasted sample');
    if (r.notice) setNotice(r.notice);
    void detect(r.text, 'paste', false);
  };
  const readFile = async (f: File) => {
    load(normalizeSampleText(await f.text()), 'upload', f.name);
  };
  const loadExisting = async () => {
    if (!group) return; // no group, no `/m//system/samples` request (the tab is hidden too)
    setBusy(true); setError('');
    try { setExisting(await listGroupAndPackSamples(group)); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not list samples'); }
    setBusy(false);
  };
  const pickExisting = async (x: { id: string; name: string; packId?: string }) => {
    if (!group) return;
    setBusy(true); setError('');
    try {
      const d = x.packId ? await downloadPackSample(group, x.packId, x.id) : await downloadSample(group, x.id);
      load(normalizeSampleText((d.events || []).join('\n')), 'existing', x.name || x.id);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load the sample'); }
    setBusy(false);
  };
  const capture = async () => {
    if (!group) return;
    setBusy(true); setError('');
    try {
      const d = await liveCapture(group, cap.filter || 'true', cap.max, cap.secs * 1000);
      if (d.events?.length) load(normalizeSampleText(d.events.join('\n')), 'live-capture', `Live capture on ${group}`);
      else setError(`No events matched the filter "${cap.filter || 'true'}" during the capture window.`);
    } catch (e) { setError(e instanceof Error ? e.message : 'Live capture failed'); }
    setBusy(false);
  };
  const save = async () => {
    if (check.block) { setError(check.block.message); return; }
    const events = splitEvents(s.text);
    if (!events.length) { setError('Add some events first.'); return; }
    setBusy(true); setError(''); setNotice(''); setSaved(false);
    const meta = sampleMeta(s);
    const r = await saveBoardSample(boardId, sourcetype, events, meta);
    setBusy(false);
    if (!r.ok) { setError(`Not saved: ${r.message}`); return; }
    setSaved(true);
    setNotice(trimMessage(r.kept, r.total));
    onSaved({ ...meta, eventCount: r.kept });
  };
  /** "Use X for this source" and every catalogue result: check for X, save under X, then adopt X. */
  const adopt = async (x: string) => {
    setBusy(true); setError(''); setNotice(''); setSaved(false);
    const r = await runAdopt({ boardId, sourcetype: x, state: s, detectedSourcetype: detected, destFormats });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setAdopted(r.sourcetype);
    setSaved(true);
    setNotice(r.notice);
    onAdopt?.(r.sourcetype, r.meta);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Sample for {sourcetype || rowLabel || 'this source'}</h3>
          <button className="close-btn" onClick={onClose}>&times;</button>
        </div>
        <div className="modal-body">
          <div className="own-ways">
            {tabs.map(t => (
              <button onMouseDown={keepFocus} key={t} type="button" className={tab === t ? 'own-way on' : 'own-way'} aria-pressed={tab === t}
                onClick={() => { setTab(t); if (t === 'existing') void loadExisting(); }}>
                <b>{t === 'paste' ? 'Paste or drop' : t === 'upload' ? 'Upload a file' : t === 'existing' ? 'Worker-group or pack sample' : 'Live capture'}</b>
              </button>
            ))}
          </div>
          {tab === 'paste' && (
            <textarea className="sample-textarea" rows={10} value={s.text} placeholder="Paste events here, or drop a file"
              onPaste={() => { pasted.current = true; }}
              onChange={e => changePaste(e.target.value)}
              onBlur={blurPaste}
              onDragOver={e => e.preventDefault()}
              onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) void readFile(f); }} />
          )}
          {tab === 'upload' && (
            <div>
              <input ref={fileRef} type="file" onChange={e => { const f = e.target.files?.[0]; if (f) void readFile(f); }} />
            </div>
          )}
          {tab === 'existing' && tabs.includes('existing') && (
            <div className="sample-list">
              {busy && <p>Loading…</p>}
              {existing.map(x => (
                <button onMouseDown={keepFocus} key={`${x.packId || ''}/${x.id}`} type="button" className="own-way" onClick={() => void pickExisting(x)}>
                  {x.name || x.id}{x.packId ? ` (${x.packId})` : ''}
                </button>
              ))}
              {!busy && existing.length === 0 && <p>No samples saved in {group}.</p>}
            </div>
          )}
          {tab === 'live-capture' && tabs.includes('live-capture') && (
            <div className="ai-generate-options">
              <label>Live capture settings</label>
              <input type="text" value={cap.filter} onChange={e => setCap({ ...cap, filter: e.target.value })} />
              <input type="text" value={cap.max} onChange={e => setCap({ ...cap, max: Math.min(500, Math.max(1, Number(e.target.value) || 100)) })} />
              <input type="text" value={cap.secs} onChange={e => setCap({ ...cap, secs: Math.min(30, Math.max(1, Number(e.target.value) || 10)) })} />
              <button onMouseDown={keepFocus} className="confirm-btn" onClick={() => void capture()} disabled={busy}>Start capture ({cap.max} events, {cap.secs}s)</button>
            </div>
          )}
          {s.text && tab !== 'paste' && <pre className="sample-preview">{s.text.slice(0, 1200)}</pre>}
          {s.text.trim() && <p className="sample-format-note">Format: {check.formatLabel}
            {check.variant ? ` · matches the ${check.variant.label} variant` : ''}
            {detecting && <span className="sample-detecting" role="status"> · Detecting sourcetype…</span>}
            {!detecting && <button onMouseDown={keepFocus} type="button" className="own-way" onClick={() => void detect(s.text, s.sourceMode, s.sanitised)}>Detect sourcetype</button>}</p>}
          {!detecting && !detected && detectReason && !showUnknown && <p className="gen-tier-note">{detectReason}</p>}
          {check.mismatch && (
            <p className="sample-mismatch" role="status">This looks like <b>{check.mismatch.detected}</b>, not <b>{check.mismatch.picked}</b>.
              {onSwitch && <button onMouseDown={keepFocus} type="button" className="own-way" onClick={() => onSwitch(check.mismatch!.picked, check.mismatch!.detected)}>Switch this source to {check.mismatch.detected}</button>}
            </p>
          )}
          {target.kind === 'proposed' && (
            <p className="sample-mismatch" role="status">This looks like <b>{target.sourcetype}</b>.
              <button onMouseDown={keepFocus} type="button" className="own-way" disabled={busy} onClick={() => void adopt(target.sourcetype)}>{`Use ${target.sourcetype} for this source`}</button>
            </p>
          )}
          {showUnknown && (
            <div className="sample-unknown">
              <p className="sample-mismatch" role="status">No supported source recognised in this sample.</p>
              {detectReason && <p className="gen-tier-note">{detectReason}</p>}
              <input type="text" aria-label="Pick the source for this sample" placeholder="Search every supported source"
                value={query} onChange={e => setQuery(e.target.value)} />
              {results.map(r => (
                <button onMouseDown={keepFocus} key={r.name} type="button" className="own-way" disabled={busy} onClick={() => void adopt(r.name)}>{r.name}</button>
              ))}
            </div>
          )}
          {check.block && <p className="error" role="alert">{check.block.message}</p>}
          {s.sanitised && <p className="sample-sanitised-note">Sanitised sample</p>}
          {error && <p className="error">{error}</p>}
          {notice && <p className="sample-repair-notice">{notice}</p>}
          {saved && !error && <p>Saved</p>}
        </div>
        <div className="modal-footer">
          <button onMouseDown={keepFocus} className="confirm-btn" onClick={() => setSanitiseOpen(true)} disabled={!s.text.trim()}>Sanitize sample</button>
          {target.kind === 'picked' && <button onMouseDown={keepFocus} className="confirm-btn" onClick={() => void save()} disabled={busy || !s.text.trim() || !!check.block}>Save</button>}
        </div>
        <SanitizeWizard
          open={sanitiseOpen}
          onClose={() => setSanitiseOpen(false)}
          runMode={getRunMode()}
          applyMode
          initialRaw={s.text}
          initialSourcetype={sourcetype}
          onApply={(events) => {
            const next = applySanitised(s, events);
            setS(next); setSaved(false); setSanitiseOpen(false);
            void detect(next.text, next.sourceMode, true);
          }}
        />
      </div>
    </div>
  );
}

export default DemoSampleModal;
