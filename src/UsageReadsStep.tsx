// "What reads this data?" step UI (spec 299). State logic: src/usage-reads-step.ts.
// Everything typed or dropped here is parsed in the browser and kept only in wizard state (and so the
// wizard draft): never sent to AI, the pools, score events or logs.
import { useState, type DragEvent } from 'react';
import type { WizardState } from './types';
import { recommendedSplunkQueries } from './usage-intake';
import {
  USAGE_BOXES, USAGE_CLEANUP_ONLY, USAGE_DROP_EMPTY, USAGE_ES_NOTE, USAGE_NAME_CONSUMERS, USAGE_NOTHING_TO_ADD, USAGE_STEP_TITLE,
  addUsageFiles, removeUsageFile, setUsageCleanup, setUsageCleanupOnly, setUsageNothingToAdd, setUsagePaste, usageFileAccepted, usageStepSummary, usageVariants,
  withUsageInputs, type UsageBox, type UsageBoxSpec, type UsageOptimizationState,
} from './usage-reads-step';

type Usage = WizardState['usageOptimization'];

export default function UsageReadsStep({ usage, destFormats, sourcetype, onChange }: {
  usage: Usage;
  destFormats: string[];
  /** The card's sourcetype (the TA's sourcetype when one is chosen). */
  sourcetype: string;
  /** Functional update: always applied to the LATEST state, so files read async never overwrite each other. */
  onChange: (fn: (u: Usage) => UsageOptimizationState) => void;
}) {
  const [rejected, setRejected] = useState<string[]>([]);
  const [copied, setCopied] = useState<number | null>(null);
  const variants = usageVariants(destFormats);
  const sum = usageStepSummary(usage, destFormats);
  const inputs = usage?.inputs;

  async function addFiles(box: UsageBox, list: FileList | null | undefined) {
    const files = Array.from(list || []);
    if (!files.length) return;
    // Read every file first, then apply once.
    const read = await Promise.all(files.map(async f => ({ name: f.name, text: await f.text().catch(() => '') })));
    onChange(u => withUsageInputs(u, addUsageFiles(u?.inputs, box, read).inputs));
    setRejected(read.filter(f => !usageFileAccepted(box, f.name) || !f.text).map(f => f.name));
  }

  function copy(i: number, q: string) {
    void navigator.clipboard?.writeText(q).then(() => setCopied(i), () => setCopied(null));
  }

  const box = (b: UsageBoxSpec) => {
    const files = (inputs?.files || []).map((f, i) => ({ f, i })).filter(x => x.f.box === b.box);
    return (
      <div key={b.box} className="dest-suboption" style={{ marginTop: 8 }}>
        <div className="dest-suboption-head"><strong>{b.label}</strong></div>
        <div style={{ display: 'flex', gap: 12 }}>
          {b.drop && (
            <div onDragOver={e => e.preventDefault()}
              onDrop={(e: DragEvent) => { e.preventDefault(); void addFiles(b.box, e.dataTransfer.files); }}
              style={{ border: '2px dashed #999', padding: 12, textAlign: 'center', flex: 1 }}>
              {b.drop}
              <div><input type="file" multiple accept={b.accept || undefined} aria-label={b.drop}
                onChange={e => { void addFiles(b.box, e.target.files); e.target.value = ''; }} /></div>
              {files.length > 0 && (
                <ul style={{ textAlign: 'left' }}>
                  {files.map(({ f, i }) => (
                    <li key={i}>{f.name} <button type="button" aria-label={`Remove ${f.name}`}
                      onClick={() => onChange(u => withUsageInputs(u, removeUsageFile(u?.inputs, i)))}>×</button></li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <label style={{ flex: 1 }}>{b.paste}
            <textarea rows={6} style={{ width: '100%' }} value={inputs?.paste?.[b.box] ?? ''}
              onChange={e => { const t = e.target.value; onChange(u => withUsageInputs(u, setUsagePaste(u?.inputs, b.box, t))); }} />
          </label>
        </div>
      </div>
    );
  };

  return (
    <div>
      <h2>{USAGE_STEP_TITLE}</h2>
      <p className="step-desc">
        Add what reads this data. The optimized pipeline keeps every key these read, plus what the TA or parser
        itself reads, and checks the result against the destination's own parser. Everything here is read in your
        browser and stays in this wizard (and its draft); it is never sent to AI, shared pools or logs.
      </p>
      {variants.includes('splunk') && (
        <section aria-label="Splunk">
          <h3>Splunk</h3>
          <div className="dest-suboption">
            <div className="dest-suboption-head"><strong>Recommended queries — run these in Splunk, paste the results below</strong></div>
            {recommendedSplunkQueries(sourcetype).map((q, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 }}>
                <code style={{ flex: 1, whiteSpace: 'pre-wrap' }}>{q}</code>
                <button type="button" onClick={() => copy(i, q)}>{copied === i ? 'Copied' : 'Copy'}</button>
              </div>
            ))}
            <p className="field-hint" role="note">{USAGE_ES_NOTE}</p>
          </div>
          {USAGE_BOXES.splunk.map(box)}
        </section>
      )}
      {variants.includes('crowdstrike') && (
        <section aria-label="CrowdStrike">
          <h3>CrowdStrike</h3>
          {USAGE_BOXES.crowdstrike.map(box)}
        </section>
      )}
      {rejected.length > 0 && <div role="alert">Not added (wrong file type or unreadable): {rejected.join(', ')}</div>}
      <p className="step-desc" role="status">
        {sum.queries ? `${sum.queries} consumer quer${sum.queries === 1 ? 'y' : 'ies'} read.` : 'No consumer queries yet.'}
      </p>
      <label style={{ display: 'block' }}>
        <input type="checkbox" checked={!!usage?.nothingToAdd && sum.queries === 0} disabled={sum.queries > 0}
          onChange={e => { const on = e.target.checked; onChange(u => setUsageNothingToAdd(u, on)); }} />
        {' '}{USAGE_NOTHING_TO_ADD}
      </label>
      {sum.note && <p className="field-hint">{sum.note}</p>}
      <div className="dest-suboption" style={{ marginTop: 8 }}>
        <div className="dest-suboption-head"><strong>The pack</strong></div>
        <p className="field-hint">
          The route sends to the {usage?.select === 'optimized' ? 'optimized' : 'original'} pipeline (chosen on the card).
        </p>
        <label style={{ display: 'block' }}
          title="On: the optimized pipeline removes every pair, member or cell whose value is empty, null, N/A or whitespace-only. Off: empty values are kept.">
          <input type="checkbox" checked={usage?.cleanup !== false && !usage?.keepEmptyVals}
            onChange={e => { const on = e.target.checked; onChange(u => setUsageCleanup(u, on)); }} />
          {' '}{USAGE_DROP_EMPTY}
        </label>
        <label style={{ display: 'block' }}
          title="On: no field is dropped, even one nothing reads; only empty values go. A wildcard, unknown command or rex on _raw forces this anyway.">
          <input type="checkbox" checked={!!usage?.cleanupOnly}
            onChange={e => { const on = e.target.checked; onChange(u => setUsageCleanupOnly(u, on)); }} />
          {' '}{USAGE_CLEANUP_ONLY}
        </label>
        <label style={{ display: 'block' }}
          title="Off: the README says &quot;consumer 1&quot;, &quot;consumer 2&quot;. On: it shows the dashboard and saved-search titles. Query text never enters the pack.">
          <input type="checkbox" checked={!!usage?.nameConsumers}
            onChange={e => { const on = e.target.checked; onChange(u => ({ ...(u || { enabled: true }), nameConsumers: on })); }} />
          {' '}{USAGE_NAME_CONSUMERS}
        </label>
        <label style={{ display: 'block' }}>
          GB/day for this source{' '}
          <input type="number" min={0} step="any" value={usage?.gbPerDay ?? ''} placeholder="(optional)"
            title="The README then shows the GB/day the optimized pipeline saves."
            onChange={e => {
              const raw = e.target.value; const n = Number(raw);
              onChange(u => ({ ...(u || { enabled: true }), gbPerDay: raw.trim() && Number.isFinite(n) && n > 0 ? n : undefined }));
            }} />
        </label>
      </div>
    </div>
  );
}
