// Pure deploy-target rules (spec 362). No React, no I/O.
import { groupPickBlock } from './batch-runtime';

export interface DeployGroup { id: string; name?: string; type: string }
export type Health = Record<string, { total: number; healthy: number }> | null | undefined;

export interface DeployTargetStatus {
  selectable: boolean;
  live: number;
  total: number;
  liveLabel: string;
  reason: string | null;
  note: string | null;
}

export function deployTargetStatus(o: { group: string; health: Health; criblAi: boolean }): DeployTargetStatus {
  const reason = groupPickBlock({ group: o.group, background: false, criblAi: o.criblAi, health: o.health });
  const selectable = reason === null;
  const gh = o.health ? o.health[o.group] : undefined;
  const live = gh ? gh.healthy : 0;
  const total = gh ? gh.total : 0;
  let liveLabel: string;
  if (!o.health) liveLabel = 'Checking workers…';
  else if (!gh || total === 0) liveLabel = 'No workers';
  else liveLabel = `${live} of ${total} worker${total === 1 ? '' : 's'} live`;
  const note = selectable && o.health && live === 0
    ? 'No live worker: the pack is committed now and goes live when a worker connects.'
    : null;
  return { selectable, live, total, liveLabel, reason, note };
}

export function defaultDeployTarget(o: { groups: DeployGroup[]; health: Health; criblAi: boolean; lastUsed?: string | null }): string | null {
  const groups = o.groups.filter((g) => g.type === 'stream' || g.type === 'edge');
  const st = (id: string) => deployTargetStatus({ group: id, health: o.health, criblAi: o.criblAi });
  const last = o.lastUsed ? groups.find((g) => g.id === o.lastUsed) : undefined;
  if (last) {
    const s = st(last.id);
    if (s.selectable && s.live >= 1) return last.id;
  }
  for (const type of ['stream', 'edge']) {
    const cands = groups
      .filter((g) => g.type === type)
      .map((g) => ({ id: g.id, s: st(g.id) }))
      .filter((c) => c.s.selectable && c.s.live >= 1)
      .sort((a, b) => b.s.live - a.s.live || a.id.localeCompare(b.id));
    if (cands.length) return cands[0].id;
  }
  if (last && st(last.id).selectable) return last.id;
  if (!o.health) {
    const streams = groups.filter((g) => g.type === 'stream');
    if (streams.length === 1 && st(streams[0].id).selectable) return streams[0].id;
  }
  return null;
}

export function captureBlock(o: { group: string; health: Health }): string | null {
  if (!o.health) return null;
  const gh = o.health[o.group];
  if (gh && gh.healthy >= 1) return null;
  return 'Live capture needs a live worker in this group. Saved samples still work.';
}
