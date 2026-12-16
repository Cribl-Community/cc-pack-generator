// Custom Parser modal: step 1 reads the parser file (drop or paste), step 2 checks it against the sample.
import { useMemo, useState, type DragEvent } from 'react';
import { checkSampleAgainstParser, type NgsiemParser } from './ngsiem-parser';
import { ngsiemModalState, ngsiemModes, NGSIEM_ACCEPT } from './ngsiem-parser-modal';

export default function NgsiemParserModal({ onClose, onDone, sampleLines, initial }: {
  onClose: () => void; onDone: (p: NgsiemParser) => void; sampleLines?: string[]; initial?: NgsiemParser | null;
}) {
  const [step, setStep] = useState<1 | 2>(initial ? 2 : 1);
  const [fileName, setFileName] = useState<string | null>(null);
  const [text, setText] = useState('');
  const st = useMemo(() => ngsiemModalState({ text, fileName }), [text, fileName]);
  const parser = st.parser ?? initial ?? null;
  const check = useMemo(() => (step === 2 && parser ? checkSampleAgainstParser(parser, sampleLines ?? []) : null), [step, parser, sampleLines]);

  async function readFile(f: File) {
    setFileName(f.name);
    try { setText(await f.text()); } catch { setText(''); }
  }
  function onDrop(e: DragEvent) {
    e.preventDefault();
    const f = e.dataTransfer.files?.[0];
    if (f) void readFile(f);
  }

  return (
    <div className="fd-modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="fd-modal" role="dialog" aria-modal="true" aria-labelledby="ngsiem-modal-title">
        <div className="fd-modal-h">
          <h3 id="ngsiem-modal-title">Custom Parser — step {step} of 2</h3>
          <button type="button" className="x" aria-label="Close" onClick={onClose}>×</button>
        </div>
        {step === 1 ? (
          <div>
            <div style={{ display: 'flex', gap: 12 }}>
              <div onDragOver={e => e.preventDefault()} onDrop={onDrop} style={{ border: '2px dashed #999', padding: 16, textAlign: 'center', flex: 1 }}>
                Drop a parser file (.json, .yaml or .yml)
                <div><input type="file" accept={NGSIEM_ACCEPT} onChange={e => { const f = e.target.files?.[0]; if (f) void readFile(f); }} /></div>
              </div>
              <label style={{ flex: 1 }}>Or paste the parser
                <textarea rows={8} value={text} style={{ width: '100%' }} onChange={e => { setFileName(null); setText(e.target.value); }} />
              </label>
            </div>
            {st.error && <div role="alert">{st.error}</div>}
            <div>
              <button type="button" onClick={onClose}>Cancel</button>
              <button type="button" disabled={!st.nextEnabled} onClick={() => setStep(2)}>Next</button>
            </div>
          </div>
        ) : (
          <div>
            {check && (
              <table aria-label="Sample vs parser">
                <tbody>
                  <tr><td>Test cases</td><td>{check.testCases.summary}</td></tr>
                  {check.columns && <tr><td>CSV columns</td><td>{check.columns.sample} in sample · {check.columns.parser} in parser {check.columns.match ? '✓' : '✗'}</td></tr>}
                  <tr><td>Timestamps parsed</td><td>{check.timestamps.label}</td></tr>
                  <tr><td>Required fields</td><td>{check.required.map(r => `${r.field} ${r.present ? '✓' : '✗'}`).join(', ') || '—'}</td></tr>
                  <tr><td>Functions understood</td><td>{check.functions.understood.join(', ') || '—'}</td></tr>
                  <tr><td>Not emulated</td><td>{check.functions.notEmulated.join(', ') || '—'}</td></tr>
                </tbody>
              </table>
            )}
            {check?.failed.message && <p role="status">{check.failed.message}</p>}
            <h4>Mode</h4>
            {ngsiemModes().map(m => (
              <label key={m.label} style={{ display: 'block', opacity: m.enabled ? 1 : 0.6 }}>
                <input type="radio" name="ngsiem-mode" checked={m.selected} disabled={!m.enabled} readOnly /> {m.label}{m.note ? ` — ${m.note}` : ''}
              </label>
            ))}
            <div>
              <button type="button" onClick={() => setStep(1)}>Back</button>
              <button type="button" disabled={!parser} onClick={() => parser && onDone(parser)}>Done</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
