// Deploy-target picker (spec 362 D). No CSS import: styles live in FlowDestination.css.
import { useState } from 'react';
import { deployTargetStatus, type DeployGroup, type Health } from './deploy-target';

export interface DeployTargetPickerProps {
  groups: DeployGroup[]; health: Health; criblAi: boolean;
  value: string;
  onChange: (id: string) => void;
  /** The group list is still loading: say so, never "No worker group has a live worker." */
  loading?: boolean;
  /** The group list failed to load: show why, with a Retry (the flow has no Group step to go back to). */
  error?: string;
  onRetry?: () => void;
}

export function DeployTargetPicker(p: DeployTargetPickerProps) {
  const [open, setOpen] = useState(false);
  const groups = p.groups.filter((g) => g.type === 'stream' || g.type === 'edge');
  const rows = groups.map((g) => ({ g, s: deployTargetStatus({ group: g.id, health: p.health, criblAi: p.criblAi }) }));
  const label = (g: DeployGroup) => g.name || g.id;
  const selectableLive = rows.filter((r) => r.s.selectable && r.s.live >= 1);
  const chosen = rows.find((r) => r.g.id === p.value);
  const collapsed = !open && selectableLive.length === 1 && selectableLive[0].g.id === p.value;
  const blocked = rows.filter((r) => !r.s.selectable);
  const shown = blocked.slice(0, 3);
  const anySelectable = rows.some((r) => r.s.selectable);

  const opts = (type: string) => rows.filter((r) => r.g.type === type).map((r) => (
    <option key={r.g.id} value={r.g.id} disabled={!r.s.selectable}>{`${label(r.g)} · ${r.s.liveLabel}`}</option>
  ));
  const stream = opts('stream');
  const edge = opts('edge');

  // No groups yet: a failed load or a load in progress is not a worker-health verdict.
  if (rows.length === 0 && p.error) {
    return (
      <div className="fd-target">
        <div className="fd-target-error" role="alert">
          <span>Could not load worker groups: {p.error}</span>{' '}
          {p.onRetry && <button type="button" className="pk-btn" onClick={() => p.onRetry?.()}>Retry</button>}
        </div>
      </div>
    );
  }
  if (rows.length === 0 && p.loading) {
    return (
      <div className="fd-target">
        <div className="fd-target-loading" role="status">Loading worker groups…</div>
      </div>
    );
  }

  return (
    <div className="fd-target">
      {collapsed && chosen ? (
        <div className="fd-target-row">
          <span className="fd-target-name">{label(chosen.g)}</span>
          <span className="fd-target-live">{chosen.s.liveLabel}</span>
          <button type="button" className="pk-link" onClick={() => setOpen(true)}>change</button>
        </div>
      ) : (
        <select aria-label="Deploy to" value={p.value} onChange={(e) => p.onChange(e.target.value)}>
          {p.value === '' && <option value="" disabled>Choose a worker group…</option>}
          {stream.length > 0 && <optgroup label="Stream">{stream}</optgroup>}
          {edge.length > 0 && <optgroup label="Edge (Fleet)">{edge}</optgroup>}
        </select>
      )}
      {p.value === '' && !anySelectable && (
        <div className="fd-target-empty">
          <span>No worker group has a live worker.</span>{' '}
          {rows[0]?.s.reason && <span>{rows[0].s.reason}</span>}
        </div>
      )}
      {chosen && chosen.s.selectable && chosen.s.note && <div className="fd-target-note">{chosen.s.note}</div>}
      {blocked.length > 0 && (
        <ul className="fd-target-reasons">
          {shown.map((r) => <li key={r.g.id}>{label(r.g)}: {r.s.reason}</li>)}
          {blocked.length > 3 && <li>{`…and ${blocked.length - 3} more`}</li>}
        </ul>
      )}
    </div>
  );
}
