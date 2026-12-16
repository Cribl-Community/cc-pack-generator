// Splunk TA modal, laid out as the approved mockup (docs/destination-upload-format-mockup-2026-11-26.html,
// screens 2 and 3). Step 1 collects the TA: one drop zone (click to browse), the file slots, and paste
// boxes folded away. Step 2 shows what was read and asks for the sourcetype, source, index and mode.
import { useState, useMemo, useEffect, useRef, type ChangeEvent, type DragEvent } from 'react';
import { readTaArchive, looseTaFiles, looseTaPath, taPasteFile, mergeTaFiles, walkDropEntries, type DropEntry, type DroppedFile, type TaPasteKind } from './splunk-ta-intake';
import {
  readTa, rankTaSourcetypes, taSourcetypeDefinition, definitionCounts, splunkTaDestConfig, cleanSplunkIndex, taRankVerdict,
  taSourceCandidates, taSourceExpression, taBreakingWarning, taPreparseEnabled, offeredTaMode, type TaFile, type TaKey, type TaSourcetypeDefinition,
} from './splunk-ta';
import {
  taSlotState, taNextEnabled, taPasteNeedsConfirm, isZipName, isTaArchiveName, TA_ZIP_MESSAGE,
  taPickerLabel, taCoverageString, TA_MODE_SPLUNK, TA_MODE_EXTRACT, TA_MODE_FULL, initialTaSourcetype, type TaMode, type TaSelection,
  TA_RANK_TIED_TEXT, TA_RANK_NONE_TEXT, TA_SOURCE_FROM_EVENT_LABEL, TA_SOURCE_LEAVE_LABEL,
} from './splunk-ta-modal';
import { translateIndexTime, type IndexTimeState } from './splunk-ta-index-time';
import { searchTimeFor, type SearchTimeState } from './splunk-ta-search-time';
import { FLOW_BETA_TITLE } from './flow-builder';
import './SplunkTaModal.css';

const BOXES: { kind: TaPasteKind; label: string; required?: boolean }[] = [
  { kind: 'props', label: 'props.conf', required: true },
  { kind: 'transforms', label: 'transforms.conf' },
  { kind: 'eventtypes', label: 'eventtypes.conf' },
  { kind: 'tags', label: 'tags.conf' },
];

/** Show "KEY = value:" from a TA warning as code. */
function withCode(text: string) {
  const m = /^(.*?)((?:SHOULD_LINEMERGE|LINE_BREAKER) = .*?)(: .*)$/.exec(text);
  return m ? <>{m[1]}<code>{m[2]}</code>{m[3]}</> : text;
}

const ST_LABEL: Record<SearchTimeState, string> = { applied: 'in the pack', manual: 'by hand', unsupported: 'not possible', missing: 'missing' };
const ST_CLASS: Record<SearchTimeState, string> = { applied: '', manual: 'warn', unsupported: 'skip', missing: 'warn' };
const STATE_LABEL: Record<IndexTimeState, string> = { applied: 'in the pack', manual: 'by hand', unsupported: 'not possible' };
const STATE_CLASS: Record<IndexTimeState, string> = { applied: '', manual: 'warn', unsupported: 'skip' };

const ACCEPTS = ['.spl', '.tgz', '.tar.gz', '.tar', 'props.conf', 'transforms.conf', '*.csv'];
const FROM_EVENT = '\u0000event';

/** One row of "What the TA defines": a count, one example key, and where it runs in this mode. */
function definitionRows(def: TaSourcetypeDefinition, mode: TaMode = 'splunk') {
  const st = (inPackFor: TaMode[]) => (inPackFor.includes(mode) ? 'This pack' : 'Splunk, at search time');
  const c = definitionCounts(def);
  const all = [...def.indexTime, ...def.searchTime, ...def.meta, ...def.other];
  const ex = (pred: (k: TaKey) => boolean) => {
    const k = all.find(pred);
    return k ? `${k.key} = ${k.value}` : '';
  };
  const pre = (...ps: string[]) => (k: TaKey) => k.cls !== null && ps.includes(k.prefix.toUpperCase());
  const idxT = pre('TRANSFORMS', 'SEDCMD');
  return [
    { label: 'Line breaking / timestamp', n: c.breakingAndTime, ex: ex(k => def.indexTime.includes(k) && !idxT(k) && k.key !== 'INGEST_EVAL'), where: 'This pack + Source' },
    { label: 'EXTRACT / REPORT', n: c.extractions, ex: ex(pre('EXTRACT', 'REPORT')), where: st(['extract', 'full']) },
    { label: 'FIELDALIAS', n: c.aliases, ex: ex(pre('FIELDALIAS')), where: st(['full']) },
    { label: 'EVAL', n: c.evals, ex: ex(pre('EVAL')), where: st(['full']) },
    { label: 'LOOKUP', n: c.lookups, ex: ex(pre('LOOKUP')), where: st(['full']) },
    { label: 'Eventtypes / tags (CIM)', n: c.eventtypes, ex: def.eventtypes[0] ? `${def.eventtypes[0].name}${def.eventtypes[0].tags.length ? ` → ${def.eventtypes[0].tags.join(', ')}` : ''}` : '', where: st(['full']) },
    { label: 'TRANSFORMS / SEDCMD (index-time)', n: c.indexTimeTransforms, ex: ex(k => idxT(k) || k.key === 'INGEST_EVAL'), where: 'This pack' },
  ];
}

function TaStep2({ files, sampleLines, initial, preferred, initialSource, initialIndexTimeOff, initialMode, initialOutput, onBack, onDone }: {
  files: TaFile[]; sampleLines: string[]; initial?: string; preferred?: string; initialSource?: { source?: string; sourceFromEvent?: boolean }; initialIndexTimeOff?: string[]; initialMode?: string; initialOutput?: string;
  onBack: () => void; onDone: (s: TaSelection) => void;
}) {
  const inv = useMemo(() => readTa(files), [files]);
  const ranks = useMemo(() => {
    const r = rankTaSourcetypes(inv, sampleLines);
    const have = new Set(r.map(x => x.sourcetype));
    return [...r, ...inv.sourcetypes.filter(s => !have.has(s)).map(s => ({ sourcetype: s, matched: 0, total: sampleLines.length, fieldsPerEvent: 0, specific: 0, generic: false }))];
  }, [inv, sampleLines]);
  const verdict = useMemo(() => taRankVerdict(ranks), [ranks]);
  // A sourcetype already picked here wins; then the source's own sourcetype when the TA defines it
  // and it fits the sample (several stanzas often fit a sample equally well); then the best match.
  const [sel, setSel] = useState(() => initialTaSourcetype(ranks, initial, preferred));
  const def = useMemo(() => (sel ? taSourcetypeDefinition(inv, sel) : null), [inv, sel]);
  const cfg = useMemo(() => (def ? splunkTaDestConfig(def) : null), [def]);
  const [index, setIndex] = useState('');
  useEffect(() => { setIndex(cfg?.index ?? ''); }, [cfg]);
  const rank = ranks.find(r => r.sourcetype === sel);
  const overridden = new Set(inv.files.filter(f => f.overriddenBy).map(f => f.path));
  // Source (spec 104): Splunk applies [source::…] stanzas by this value. '' = leave the input's source.
  const fromEventOk = !!(sel && taSourceExpression(sel));
  const sourceCands = useMemo(() => (sel ? taSourceCandidates(inv, sel) : []), [inv, sel]);
  const [srcPick, setSrcPick] = useState<string>(initialSource?.sourceFromEvent ? FROM_EVENT : initialSource?.source ?? FROM_EVENT);
  useEffect(() => {
    setSrcPick(cur => (cur === FROM_EVENT && !fromEventOk) || (cur !== FROM_EVENT && cur !== '' && !sourceCands.includes(cur)) ? (fromEventOk ? FROM_EVENT : '') : cur);
  }, [fromEventOk, sourceCands]);
  const fixed = srcPick !== FROM_EVENT && srcPick !== '';
  const lastFixed = useRef<string>('');
  const breaking = def ? taBreakingWarning(def) : null;
  // Spec 300: the TA's index-time work the pack does; each setting can be switched off here.
  const [off, setOff] = useState<string[]>(initialIndexTimeOff ?? []);
  // Spec 301: how the pack uses the TA, and (for the Cribl pre-parse modes) what it translates.
  const [mode, setMode] = useState<TaMode>(offeredTaMode(initialMode));
  const preparse = taPreparseEnabled();
  // No default: the user weighs licence (JSON) against indexer disk (indexed fields).
  const [output, setOutput] = useState<'indexed' | 'json' | null>(initialOutput === 'json' || initialOutput === 'indexed' ? initialOutput : null);
  const searchTime = useMemo(() => (def && mode !== 'splunk' ? searchTimeFor(def, files, inv.app?.id || 'ta', mode, output ?? 'json') : null), [def, mode, files, inv, output]);
  const indexTime = useMemo(() => (def ? translateIndexTime(def, { off }) : null), [def, off]);
  const toggle = (key: string) => setOff(cur => (cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key]));
  const appName = inv.app?.label || inv.app?.id || 'Splunk TA';
  const matchedAny = ranks.some(r => r.matched > 0);

  function finish() {
    if (!def || !cfg) return;
    const idx = cleanSplunkIndex(index);
    onDone({
      files, sourcetype: cfg.sourcetype, ...(idx ? { index: idx } : {}), indexTimeKeys: cfg.indexTimeKeys,
      name: inv.app?.label || inv.app?.id || null, version: inv.app?.version || null,
      matched: rank?.matched ?? 0, total: rank?.total ?? sampleLines.length, missingLookups: inv.missingLookups.length,
      ...(srcPick === FROM_EVENT && fromEventOk ? { sourceFromEvent: true } : srcPick && srcPick !== FROM_EVENT ? { source: srcPick } : {}),
      ...(off.length ? { indexTimeOff: off.filter(k => def.indexTime.some(x => x.key === k)) } : {}),
      mode,
      ...(mode !== 'splunk' && output ? { output } : {}),
    });
  }

  const srcSummary = srcPick === FROM_EVENT && fromEventOk ? 'source per event' : srcPick ? `source ${srcPick}` : null;
  return (
    <>
      <div className="ta-mb">
        <div className="ta-filebar">
          <span aria-hidden="true">✅</span>
          <span className="ta-fn">{appName}</span>
          {inv.app?.version ? <span>v{inv.app.version}</span> : null}
          <span className="ta-dim">· {inv.files.length} file{inv.files.length === 1 ? '' : 's'} read · {inv.sourcetypes.length} sourcetype{inv.sourcetypes.length === 1 ? '' : 's'}</span>
          <button type="button" className="ta-btn ta-link" onClick={onBack}>Change files</button>
        </div>
        <div className="ta-cols">
          <div className="ta-col-l">
            <h5>Files read</h5>
            <ul className="ta-tree" aria-label="Files read">
              {inv.files.map(f => (
                <li key={f.path} className="ok">✓ {f.path}{f.layer === 'local' ? <span className="ta-dim"> (overrides default/)</span> : ''}{overridden.has(f.path) ? <span className="ta-dim"> (overridden by local/)</span> : ''}</li>
              ))}
              {inv.missingLookups.map(l => <li key={`m-${l}`} className="warn">⚠ lookups/{l} <span>referenced, not in the TA</span></li>)}
              {inv.ignored.slice(0, 6).map(p => <li key={`i-${p}`} className="skip">{p} — ignored</li>)}
              {inv.ignored.length > 6 ? <li className="skip">… and {inv.ignored.length - 6} more ignored</li> : null}
            </ul>

            <label className="ta-field-label" htmlFor="ta-st">Sourcetype for this source</label>
            <select id="ta-st" className="ta-input" value={sel} onChange={e => setSel(e.target.value)}>
              {ranks.map(r => <option key={r.sourcetype} value={r.sourcetype}>{taPickerLabel(r)}</option>)}
            </select>
            {rank && rank.matched > 0 ? (
              <div className="ta-match">✓ {taCoverageString(rank.matched, rank.total, inv.missingLookups.length)} match the <code>{sel}</code> extractions</div>
            ) : sampleLines.length && !matchedAny ? null : sampleLines.length ? (
              <div className="ta-match ta-match-no">No sample event matches <code>{sel}</code></div>
            ) : (
              <div className="ta-match ta-dim">No sample to check against</div>
            )}
            {verdict.verdict === 'tied' && <div className="ta-warnbox" role="status">⚠ {TA_RANK_TIED_TEXT} <b>{(verdict.tied || []).join(', ')}</b></div>}
            {verdict.verdict === 'none' && <div className="ta-warnbox" role="status">⚠ {TA_RANK_NONE_TEXT}</div>}

            {(fromEventOk || sourceCands.length > 0) && (
              <>
                <div className="ta-field-label">Source</div>
                <div className="ta-hint">Splunk applies the TA's <code>[source::…]</code> settings by the event's source.</div>
                <div className="ta-radios" role="radiogroup" aria-label="Source">
                  {fromEventOk && (
                    <label className={srcPick === FROM_EVENT ? 'on' : ''}><input type="radio" name="ta-src" checked={srcPick === FROM_EVENT} onChange={() => setSrcPick(FROM_EVENT)} /> {TA_SOURCE_FROM_EVENT_LABEL}</label>
                  )}
                  {sourceCands.length ? (
                    <label className={fixed ? 'on' : ''}>
                      <input type="radio" name="ta-src" checked={fixed} onChange={() => setSrcPick(lastFixed.current || sourceCands[0])} /> A fixed source
                      <select className="ta-input ta-src-pick" aria-label="Fixed source" value={fixed ? srcPick : lastFixed.current || sourceCands[0]}
                        onChange={e => { lastFixed.current = e.target.value; setSrcPick(e.target.value); }} onClick={e => e.stopPropagation()}>
                        {sourceCands.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </label>
                  ) : null}
                  <label className={srcPick === '' ? 'on' : ''}><input type="radio" name="ta-src" checked={srcPick === ''} onChange={() => setSrcPick('')} /> {TA_SOURCE_LEAVE_LABEL}</label>
                </div>
              </>
            )}

            <label className="ta-field-label" htmlFor="ta-index">Index</label>
            <input id="ta-index" className="ta-input" type="text" value={index} placeholder="Leave empty to keep the event's index" onChange={e => setIndex(e.target.value)} />
            {cfg?.index ? <div className="ta-hint">From the TA's eventtypes.</div> : null}
          </div>

          <div className="ta-col-r">
            <h5>What the TA defines for <code>{sel || '—'}</code></h5>
            {def ? (
              <table className="ta-table" aria-label="Definition">
                <thead><tr><th>Setting</th><th className="n">#</th><th>Example</th><th>Runs in</th></tr></thead>
                <tbody>
                  {definitionRows(def, mode).map(r => (
                    <tr key={r.label} className={r.n ? '' : 'zero'}>
                      <td>{r.label}</td>
                      <td className="n">{r.n}</td>
                      <td className="ta-mono" title={r.ex}>{r.ex || '—'}</td>
                      <td>{r.n ? <span className="ta-st">{r.where}</span> : <span className="ta-st skip">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}

            {indexTime && indexTime.items.length ? (
              <>
                <div className="ta-field-label">Index-time work done in this pack</div>
                <div className="ta-hint">Splunk does these where it parses the data (a heavy forwarder or the indexers); this pack does them in Cribl instead. Untick one to leave it to Splunk.</div>
                <ul className="ta-itime" aria-label="Index-time work">
                  {indexTime.items.map(i => {
                    const isOff = off.includes(i.key);
                    return (
                      <li key={i.key} className={isOff ? 'off' : i.state}>
                        <label><input type="checkbox" checked={!isOff} disabled={!isOff && i.state !== 'applied'} onChange={() => toggle(i.key)} /> <code>{i.key}</code></label>
                        <span className={`ta-st ${isOff ? 'skip' : STATE_CLASS[i.state]}`}>{isOff ? 'off' : STATE_LABEL[i.state]}</span>
                        <span className="ta-itime-note" title={i.note}>{i.note}</span>
                      </li>
                    );
                  })}
                </ul>
                {indexTime.breaker ? <div className="ta-hint">Event breaking ships as ruleset <code>{indexTime.breaker.name}</code> ({indexTime.breaker.eventBreakerRegex}); attach it to the Cribl Source that receives this data.</div> : null}
              </>
            ) : null}

            {preparse ? (<>
            <div className="ta-field-label">How should the pack use the TA?</div>
            <div className="ta-mode ta-mode3" role="radiogroup" aria-label="Mode">
              <label className={mode === 'splunk' ? 'on' : ''}><input type="radio" name="ta-mode" checked={mode === 'splunk'} onChange={() => setMode('splunk')} /><b>{TA_MODE_SPLUNK}</b>
                The pack does the TA's index-time work above and sends <code>_raw</code> with the TA's sourcetype{srcSummary ? ` and ${srcSummary}` : ''}. The TA on your Splunk side extracts the fields, as it always has.</label>
              <label className={mode === 'extract' ? 'on' : ''}><input type="radio" name="ta-mode" checked={mode === 'extract'} onChange={() => setMode('extract')} /><b>{TA_MODE_EXTRACT}</b>
                The pack runs the TA's extractions and sends them with the event. The TA on your search head adds its aliases, evals, lookups and tags; the README has the small props.conf change it needs.</label>
              <label className={mode === 'full' ? 'on' : ''}><input type="radio" name="ta-mode" checked={mode === 'full'} onChange={() => setMode('full')} /><b>{TA_MODE_FULL}</b>
                The pack does everything the TA does at search time, in Splunk's order, and sends the TA's field names with the event. No TA is needed on the Splunk side.</label>
            </div>
            {mode !== 'splunk' ? (
              <div className="ta-output" role="radiogroup" aria-label="How the fields reach Splunk">
                <span className="ta-field-label">Send the TA fields as</span>
                <label className={output === 'indexed' ? 'on' : ''}><input type="radio" name="ta-output" checked={output === 'indexed'} onChange={() => setOutput('indexed')} /><b>Indexed fields</b> next to the original <code>_raw</code>. Splunk's licence counts the same bytes as without the pack, and Splunk still reads the timestamp from <code>_raw</code>.</label>
                <label className={output === 'json' ? 'on' : ''}><input type="radio" name="ta-output" checked={output === 'json'} onChange={() => setOutput('json')} /><b>JSON in <code>_raw</code></b>. Every field is in the event text; the licence counts the JSON, often twice the original size.</label>
              </div>
            ) : null}
            </>) : (
              <div className="ta-splunk-only">
                <div className="ta-field-label">How the pack uses the TA</div>
                <p>The pack does the TA's index-time work above and sends <code>_raw</code> unchanged with the TA's sourcetype{srcSummary ? ` and ${srcSummary}` : ''}. The TA on your Splunk search head extracts the fields at search time, as it always has, so nothing is extracted twice and the licence and indexer disk stay as they are.</p>
              </div>
            )}
            {searchTime ? (
              <>
                <div className="ta-field-label">Search-time work done in this pack</div>
                <div className="ta-hint">Each TA line and what the pack does with it. Lines marked <i>by hand</i> are listed in the pack README to finish by hand.</div>
                <ul className="ta-itime" aria-label="Search-time work">
                  {searchTime.items.map(i => (
                    <li key={i.key} className={i.state}>
                      <span><code>{i.key}</code></span>
                      <span className={`ta-st ${ST_CLASS[i.state]}`}>{ST_LABEL[i.state]}</span>
                      <span className="ta-itime-note" title={i.note}>{i.note}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {inv.missingLookups.length ? (
              <div className="ta-warnbox">⚠ <b>{inv.missingLookups.length} lookup{inv.missingLookups.length === 1 ? ' is' : 's are'} missing</b>: {inv.missingLookups.map(l => <code key={l}>{l}</code>)}. Splunk still needs {inv.missingLookups.length === 1 ? 'it' : 'them'} on the search head; the pack is not affected.</div>
            ) : null}
            {breaking ? <div className="ta-warnbox" role="status">⚠ {withCode(breaking)}</div> : null}
            <div className="ta-okbox">Send it to Splunk on a <b>Splunk HEC</b> destination, URL ending in <code>/services/collector/event?auto_extract_timestamp=true</code>, with <b>System fields</b> set to none. The pack README repeats this.{indexTime && indexTime.items.some(i => i.state === 'applied' && !off.includes(i.key) && /^(TRANSFORMS|SEDCMD)-/.test(i.key)) ? <> If this TA is also installed on your indexers or heavy forwarders, Splunk runs the TRANSFORMS and SEDCMD above a second time; the README says what to change on that HEC token or TA copy.</> : null}</div>
          </div>
        </div>
      </div>
      <div className="ta-mf">
        <span className="ta-sum">Destination format: <b>Splunk TA — {appName}{inv.app?.version ? ` ${inv.app.version}` : ''}{sel ? ` · ${sel}` : ''}</b></span>
        <button type="button" className="ta-btn" onClick={onBack}>← Back</button>
        <button type="button" className="ta-btn ta-pri" disabled={!sel || (mode !== 'splunk' && !output)} title={mode !== 'splunk' && !output ? 'Choose how the TA fields reach Splunk' : undefined} onClick={finish}>Use this TA</button>
      </div>
    </>
  );
}

export default function SplunkTaModal({ onClose, onDone, initialFiles, initialStep, initialSourcetype, sourceSourcetype, initialSource, initialIndexTimeOff, initialMode, initialOutput, sampleLines }: {
  onClose: () => void; onDone: (sel: TaSelection) => void;
  initialFiles?: TaFile[]; initialStep?: 1 | 2; initialSourcetype?: string; sourceSourcetype?: string; initialSource?: { source?: string; sourceFromEvent?: boolean }; initialIndexTimeOff?: string[]; initialMode?: string; initialOutput?: string; sampleLines?: string[];
}) {
  const [step, setStep] = useState<1 | 2>(initialStep ?? 1);
  const [files, setFiles] = useState<TaFile[]>(initialFiles ?? []);
  const [msg, setMsg] = useState('');
  const [text, setText] = useState<Record<string, string>>({});
  const [local, setLocal] = useState<Record<string, boolean>>({});
  const [lookups, setLookups] = useState<{ name: string; text: string }[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const pickFiles = useRef<HTMLInputElement>(null);
  const slots = taSlotState(files);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);

  function add(incoming: TaFile[]) {
    const clash = incoming.filter(f => taPasteNeedsConfirm(files, f));
    if (clash.length && !window.confirm(`Replace ${clash.map(f => f.path).join(', ')} with the new content?`)) return false;
    setFiles(cur => mergeTaFiles(cur, incoming).files);
    return true;
  }

  // Read what was dropped or picked. Only TA archives and files that map to a TA path are read:
  // bin/, appserver/, static/ … are never opened. A file that cannot be read says so, never throws.
  async function intake(dropped: DroppedFile[]) {
    const loose: { name: string; text: string }[] = [];
    let unreadable = 0;
    let archives = 0;
    setBusy(true);
    try {
      for (const { path, file } of dropped) {
        const base = path.split('/').pop() || path;
        if (isZipName(base)) { setMsg(TA_ZIP_MESSAGE); continue; }
        try {
          if (isTaArchiveName(base)) { if (add((await readTaArchive(new Uint8Array(await file.arrayBuffer()))).files)) archives++; }
          else if (looseTaPath(path)) loose.push({ name: path, text: await file.text() });
        } catch (err) {
          if (isTaArchiveName(base)) setMsg(String((err as Error).message || err)); else unreadable++;
        }
      }
    } finally { setBusy(false); }
    if (loose.length) add(looseTaFiles(loose));
    else if (dropped.length && !unreadable && !archives) setMsg((m) => m || 'Nothing in that drop is a TA file (props.conf, transforms.conf, eventtypes.conf, tags.conf, app.conf or a lookups/*.csv).');
    if (unreadable) setMsg(`${unreadable} file${unreadable === 1 ? '' : 's'} could not be read.`);
  }

  async function onDrop(e: DragEvent) {
    e.preventDefault();
    setOver(false);
    setMsg('');
    // Entries must be taken synchronously, before any await: the DataTransfer is emptied after the event.
    const entries = Array.from(e.dataTransfer.items || [])
      .map((it) => (it.webkitGetAsEntry?.() ?? null) as unknown as DropEntry | null)
      .filter((x): x is DropEntry => !!x);
    const files = Array.from(e.dataTransfer.files);
    let dropped: DroppedFile[];
    if (entries.length) {
      try { dropped = await walkDropEntries(entries); } catch (err) { setMsg(`Could not read that drop: ${String((err as Error).message || err)}`); return; }
    } else {
      dropped = files.map((f) => ({ path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, file: f }));
    }
    await intake(dropped);
  }

  async function onPick(e: ChangeEvent<HTMLInputElement>) {
    setMsg('');
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await intake(files.map((f) => ({ path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, file: f })));
  }

  function paste(kind: TaPasteKind, value: string, name?: string) {
    if (!value.trim()) return;
    const file = taPasteFile(kind, value, { local: !!local[kind], name });
    if (add([file]) && kind !== 'lookup') setText(t => ({ ...t, [kind]: value }));
  }

  const SLOTS: { ok: boolean; fn: string; opt: string }[] = [
    { ok: slots.props, fn: 'props.conf', opt: 'required' },
    { ok: slots.transforms, fn: 'transforms.conf', opt: 'recommended' },
    { ok: slots.lookups, fn: 'lookups/*.csv', opt: 'optional' },
    { ok: slots.eventtypesTags, fn: 'eventtypes.conf + tags.conf', opt: 'optional · CIM tags' },
  ];
  const sts = taNextEnabled(files) ? readTa(files).sourcetypes.length : 0;

  return (
    <div className="fd-modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`fd-modal ta-modal${step === 2 ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby="ta-modal-title">
        <div className="ta-mh">
          <h3 id="ta-modal-title"><span className="ta-sys" aria-hidden="true">S</span>Splunk — use your TA as the format<span className="fd-beta-badge" title={FLOW_BETA_TITLE}>Beta</span></h3>
          <p>Step {step} of 2 · {step === 1 ? 'Add the Splunk add-on that parses this data in Splunk.' : 'Check what was read and pick the sourcetype for this source.'}</p>
          <button type="button" className="x" aria-label="Close" onClick={onClose}>×</button>
        </div>
        {step === 1 ? (
          <>
            <div className="ta-mb">
              <div className={`ta-drop${over ? ' over' : ''}`} role="button" tabIndex={0}
                onClick={() => pickFiles.current?.click()}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickFiles.current?.click(); } }}
                onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={onDrop}>
                <div className="ta-big" aria-hidden="true">📦</div>
                <h4>{busy ? 'Reading…' : 'Drop the Splunk TA here, or click to browse'}</h4>
                <p>The whole add-on, the unpacked folder, or loose .conf / .csv files · nothing is sent outside your Cribl org</p>
                <div className="ta-accepts">{ACCEPTS.map(a => <span key={a}>{a}</span>)}</div>
                <input ref={pickFiles} type="file" multiple hidden accept=".spl,.tgz,.gz,.tar,.conf,.csv,.meta" onChange={onPick} />
              </div>
              <div className="ta-or">
                or <label className="ta-btn ta-link">choose a TA folder…
                  {/* webkitdirectory is not in React's typings; files keep their folder-relative path. */}
                  <input type="file" multiple hidden onChange={onPick} {...{ webkitdirectory: '', directory: '' }} />
                </label>
              </div>
              {msg && <div className="ta-warnbox" role="alert">{msg}</div>}
              <div className="ta-or">The add-on is read for these files:</div>
              <ul className="ta-slots" aria-label="Slots">
                {SLOTS.map(s => (
                  <li key={s.fn} className={s.ok ? 'ok' : ''}><span aria-hidden="true">{s.ok ? '✅' : '⬜'}</span><span className="ta-fn">{s.fn}</span><span className="ta-opt">{s.ok ? 'present' : s.opt}</span></li>
                ))}
              </ul>
              <p className="ta-hint">The <code>local/</code> folder overrides <code>default/</code>, as in Splunk. Python, modular inputs, dashboards and <code>bin/</code> are ignored.</p>
              <details className="ta-paste">
                <summary>Paste the files instead</summary>
                {BOXES.map(b => (
                  <div className="ta-pbox" key={b.kind}>
                    <div className="ta-pbox-h">
                      <span className="ta-fn">{b.label}</span>{b.required ? <span className="ta-opt">required</span> : null}
                      <label className="ta-local"><input type="checkbox" checked={!!local[b.kind]} onChange={e => setLocal(l => ({ ...l, [b.kind]: e.target.checked }))} /> this is local/</label>
                    </div>
                    <textarea className="ta-input ta-mono" value={text[b.kind] || ''} rows={4} placeholder={b.kind === "props" ? `[sourcetype]\nKEY = value` : `[stanza]\nKEY = value`}
                      onChange={e => setText(t => ({ ...t, [b.kind]: e.target.value }))}
                      onBlur={e => paste(b.kind, e.target.value)} />
                  </div>
                ))}
                {lookups.map((l, i) => (
                  <div className="ta-pbox" key={i}>
                    <input className="ta-input" placeholder="lookup file name, e.g. app_categories.csv" value={l.name}
                      onChange={e => setLookups(ls => ls.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} />
                    <textarea className="ta-input ta-mono" rows={3} placeholder="CSV" value={l.text}
                      onChange={e => setLookups(ls => ls.map((x, j) => j === i ? { ...x, text: e.target.value } : x))}
                      onBlur={e => l.name.trim() && paste('lookup', e.target.value, l.name)} />
                  </div>
                ))}
                <button type="button" className="ta-btn" onClick={() => setLookups(ls => [...ls, { name: '', text: '' }])}>+ Add lookup</button>
              </details>
            </div>
            <div className="ta-mf">
              <span className="ta-sum">{sts ? <>✓ {sts} sourcetype{sts === 1 ? '' : 's'} found</> : files.length ? 'props.conf with at least one sourcetype stanza is needed' : 'Only props.conf is required'}</span>
              <button type="button" className="ta-btn" onClick={onClose}>Cancel</button>
              <button type="button" className="ta-btn ta-pri" disabled={!taNextEnabled(files)} onClick={() => setStep(2)}>Read TA →</button>
            </div>
          </>
        ) : (
          <TaStep2 files={files} sampleLines={sampleLines ?? []} initial={initialSourcetype} preferred={sourceSourcetype} initialSource={initialSource} initialIndexTimeOff={initialIndexTimeOff} initialMode={initialMode} initialOutput={initialOutput} onBack={() => setStep(1)} onDone={onDone} />
        )}
      </div>
    </div>
  );
}
