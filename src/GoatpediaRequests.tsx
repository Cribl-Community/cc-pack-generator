/**
 * Request a device / Request a change popups on the Goatpedia library screen. The same
 * flows as the Goatpedia site: Continue opens GitHub's pre-filled issue form in a new tab,
 * where the requester signs in and clicks Create (src/goatpedia-requests.ts). Nothing is
 * sent from the app and no token is involved. The privacy check (src/goatpedia-privacy.ts)
 * keeps Continue off while a field holds customer data, credentials or internal details.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { mask, scan, type PrivacyFinding } from './goatpedia-privacy';
import { search, type Entry, type Library } from './goatpedia';
import { DEVICE_FIELDS, MAX_FORM_URL, changeFormUrl, changeParts, deviceFormUrl, type ChangeItem, type DeviceValues } from './goatpedia-requests';

export const REQUEST_DEVICE_LABEL = '＋ Request a device';
export const REQUEST_CHANGE_LABEL = '✎ Request a change';
const CONTINUE = 'Continue on GitHub ↗';

function Shell({ title, sub, wide, onClose, children }: { title: string; sub: ReactNode; wide?: boolean; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="req-modal" role="dialog" aria-modal="true" aria-label={title} onClick={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div className={`req-card${wide ? ' cq-card' : ''}`}>
        <button type="button" className="rq-x" aria-label="Close" onClick={onClose}>×</button>
        <h2>{title}</h2>
        <p className="rq-sub">{sub}</p>
        {children}
      </div>
    </div>
  );
}

function Findings({ findings, extra }: { findings: (PrivacyFinding & { field: string })[]; extra?: ReactNode }) {
  if (!findings.length && !extra) return null;
  return (
    <div className="rq-priv" role="alert">
      {findings.length ? <><b>Remove before you submit</b> (the repository is public):
        <ul>{findings.slice(0, 8).map((f, i) => <li key={i}>{f.field}: {f.label} <code>{mask(f.match)}</code></li>)}</ul></> : null}
      {extra}
    </div>
  );
}

function Opened({ what, onClose }: { what: string; onClose: () => void }) {
  return (
    <div className="rq-done">
      <p><b>GitHub opened in a new tab</b> with your {what} filled in. Sign in there with your GitHub account and click <i>Create</i> to send it.</p>
      <p className="rq-note">No new tab? Your browser may have blocked it: allow pop-ups for Cribl and try again.</p>
      <div className="rq-actions"><button type="button" className="rq-go" onClick={onClose}>Close</button></div>
    </div>
  );
}

const Note = () => (
  <p className="rq-note"><b>Continue opens GitHub</b> in a new tab with this request filled in. Sign in there with your GitHub account and
    click <i>Create</i>; your GitHub name shows on the request, which also keeps robots out. Nothing is sent from 360 Workbench itself.</p>
);

const Consent = ({ ok, onChange }: { ok: boolean; onChange: (v: boolean) => void }) => (
  <label className="rq-ok"><input type="checkbox" checked={ok} onChange={(ev) => onChange(ev.target.checked)} /> This request contains no customer data, credentials or internal details. The repository is public.</label>
);

const openGithub = (url: string) => { window.open(url, '_blank', 'noopener'); };

// ---------- Request a device ----------

export function RequestDevice({ lib, prefill = '', onClose, onOpen }: { lib: Library; prefill?: string; onClose: () => void; onOpen: (id: string) => void }) {
  const [v, setV] = useState<DeviceValues>({ device: prefill });
  const [ok, setOk] = useState(false);
  const [opened, setOpened] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => { first.current?.focus(); }, []);

  const findings = DEVICE_FIELDS.flatMap(([id, label]) => scan(v[id] || '').map((f) => ({ ...f, field: label, id })));
  const dup = useMemo(() => {
    const terms = [v.device || '', ...(v.sourcetypes || '').split(/[\n,]+/)].map((s) => s.trim()).filter((s) => s.length > 2);
    const hits = new Map<string, Entry>();
    for (const t of terms) for (const { e } of search(lib.entries, lib.categories, t).slice(0, 3)) hits.set(e.id, e);
    return [...hits.values()].slice(0, 4);
  }, [v.device, v.sourcetypes, lib]);
  const url = deviceFormUrl(v);
  const tooLong = url.length > MAX_FORM_URL;
  const ready = !!v.device?.trim() && !findings.length && !tooLong && ok;

  return (
    <Shell title="Request a device" sub="Missing a device or sourcetype? Tell us what you know; only the first field is required." onClose={onClose}>
      {opened ? <Opened what="device request" onClose={onClose} /> : (
        <form onSubmit={(ev) => { ev.preventDefault(); if (ready) { openGithub(url); setOpened(true); } }} noValidate>
          <div className="rq-grid">
            {DEVICE_FIELDS.map(([id, label, kind, ph, req]) => {
              const bad = findings.some((f) => f.id === id);
              const common = { value: v[id] || '', className: bad ? 'bad' : '', placeholder: ph || undefined, onChange: (ev: { target: { value: string } }) => setV({ ...v, [id]: ev.target.value }) };
              return (
                <label key={id} className={`rq-f${id === 'device' ? ' wide' : ''}`}>
                  <span>{label}{req ? <> <b>*</b></> : null}</span>
                  {kind === 'textarea' ? <textarea rows={id === 'sample' ? 3 : 2} {...common} />
                    : kind === 'select' ? (
                      <select {...common}>
                        <option value="">Not sure</option>
                        {Object.values(lib.categories).map((c) => <option key={c.label}>{c.label}</option>)}
                      </select>
                    ) : <input ref={id === 'device' ? first : undefined} autoComplete="off" {...common} />}
                </label>
              );
            })}
          </div>
          {dup.length ? (
            <div className="rq-dup">Already in Goatpedia? {dup.map((e, i) => (
              <span key={e.id}>{i ? ' · ' : ''}<a href="#" onClick={(ev) => { ev.preventDefault(); onClose(); onOpen(e.id); }}>{e.name}</a></span>
            ))}</div>
          ) : null}
          <Findings findings={findings} extra={tooLong ? <p><b>Too long for GitHub's form.</b> Shorten the sample or the notes.</p> : undefined} />
          <Consent ok={ok} onChange={setOk} />
          <Note />
          <div className="rq-actions">
            <button type="button" className="rq-cancel" onClick={onClose}>Cancel</button>
            <button type="submit" className="rq-go" disabled={!ready}>{CONTINUE}</button>
          </div>
        </form>
      )}
    </Shell>
  );
}

// ---------- Request a change ----------

export function RequestChange({ entry, onClose }: { entry: Entry; onClose: () => void }) {
  const parts = useMemo(() => changeParts(entry), [entry]);
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState<Record<string, { wrong: string; right: string }>>({});
  const [sources, setSources] = useState('');
  const [ok, setOk] = useState(false);
  const [opened, setOpened] = useState(false);

  const order = parts.flatMap((g) => g.items);
  const items: ChangeItem[] = order.filter((p) => picked.includes(p)).map((part) => ({ part, wrong: text[part]?.wrong || '', right: text[part]?.right || '' }));
  const findings = [
    ...items.flatMap((x) => [
      ...scan(x.wrong).map((f) => ({ ...f, field: `${x.part} (what is wrong)` })),
      ...scan(x.right || '').map((f) => ({ ...f, field: `${x.part} (should be)` })),
    ]),
    ...scan(sources).map((f) => ({ ...f, field: 'Sources' })),
  ];
  const missing = items.some((x) => !x.wrong.trim());
  const url = items.length ? changeFormUrl(entry, items, sources) : '';
  const tooLong = url.length > MAX_FORM_URL;
  const ready = items.length > 0 && !missing && !findings.length && !tooLong && ok;
  const toggle = (p: string) => setPicked(picked.includes(p) ? picked.filter((x) => x !== p) : [...picked, p]);
  const edit = (p: string, k: 'wrong' | 'right', val: string) => setText({ ...text, [p]: { wrong: text[p]?.wrong || '', right: text[p]?.right || '', [k]: val } });

  return (
    <Shell wide title="Request a change" sub={<>Something not right in <b>{entry.name}</b>? Tick every part that needs a change, then say what is wrong. What it should be is optional but helps.</>} onClose={onClose}>
      {opened ? <Opened what="change request" onClose={onClose} /> : (
        <form onSubmit={(ev) => { ev.preventDefault(); if (ready) { openGithub(url); setOpened(true); } }} noValidate>
          <div className="cq-parts">
            {parts.map((g) => (
              <div className="cq-g" key={g.group}><b>{g.group}</b>
                {g.items.map((it) => <label className="cq-p" key={it}><input type="checkbox" checked={picked.includes(it)} onChange={() => toggle(it)} /> {it.replace(/^[^›]+› /, '')}</label>)}
              </div>
            ))}
          </div>
          <div className="cq-blocks">
            {items.length ? items.map((x) => (
              <div className="cq-b" key={x.part}>
                <h4>{x.part}</h4>
                <label className="rq-f"><span>What is not correct <b>*</b></span><textarea rows={2} value={x.wrong} className={scan(x.wrong).length ? 'bad' : ''} onChange={(ev) => edit(x.part, 'wrong', ev.target.value)} /></label>
                <label className="rq-f"><span>What it should be (optional)</span><textarea rows={2} value={x.right} className={scan(x.right || '').length ? 'bad' : ''} onChange={(ev) => edit(x.part, 'right', ev.target.value)} /></label>
              </div>
            )) : <p className="cq-none">Tick one or more parts above.</p>}
          </div>
          <label className="rq-f wide cq-src"><span>Sources</span><textarea rows={2} value={sources} placeholder="Links that show the right content (vendor docs, advisories), one per line" onChange={(ev) => setSources(ev.target.value)} /></label>
          <Findings findings={findings} extra={tooLong ? <p><b>Too long for one request.</b> Shorten the text, or send the rest as a second request.</p> : undefined} />
          <Consent ok={ok} onChange={setOk} />
          <Note />
          <div className="rq-actions">
            <button type="button" className="rq-cancel" onClick={onClose}>Cancel</button>
            <button type="submit" className="rq-go" disabled={!ready}>{CONTINUE}</button>
          </div>
        </form>
      )}
    </Shell>
  );
}
