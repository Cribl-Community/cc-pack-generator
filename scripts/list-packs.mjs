import { CRIBL_ORG, getToken } from './cribl-auth.mjs';
import { taEntriesFromPackArchive } from '../src/splunk-ta-intake.ts';

export async function handleListGroups(req, res) {
  try {
    const token = await getToken();
    const resp = await fetch(`${CRIBL_ORG}/api/v1/master/groups`, {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    const data = await resp.json();
    // Best-effort connected-worker count per group so the live-capture picker can hide
    // groups with no workers (capture would return nothing there).
    const counts = {};
    try {
      const wResp = await fetch(`${CRIBL_ORG}/api/v1/master/workers`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      const wData = await wResp.json();
      for (const w of wData.items || []) {
        const g = w.group || 'unknown';
        counts[g] = (counts[g] || 0) + 1;
      }
    } catch { /* leave counts empty → groups show as 0 workers */ }
    const groups = (data.items || []).map(g => ({
      id: g.id,
      name: g.name || g.id,
      description: g.description || '',
      type: g.type || 'stream',
      workerCount: counts[g.id] || 0,
      // where the group runs, for the Architecture board's "this Cribl org"
      ...(g.isFleet ? { isFleet: true } : {}),
      ...(g.isSearch ? { isSearch: true } : {}),
      ...(g.onPrem ? { onPrem: true } : {}),
      ...(g.cloud ? { cloud: g.cloud } : {}),
      ...(g.inherits ? { inherits: g.inherits } : {}),
    }));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ groups }));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: err.message || 'Failed to list groups' }));
  }
}

export async function handleListPacks(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const group = url.searchParams.get('group');

  if (!group) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Missing ?group= parameter' }));
    return;
  }

  try {
    const token = await getToken();
    const resp = await fetch(`${CRIBL_ORG}/api/v1/m/${group}/packs`, {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    const data = await resp.json();
    const packs = (data.items || []).map(p => ({
      id: p.id,
      displayName: p.displayName || p.id,
      version: p.version || '1.0.0',
    }));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ packs }));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: err.message || 'Failed to list packs' }));
  }
}

export async function handleListPackPipelines(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const group = url.searchParams.get('group');
  const pack = url.searchParams.get('pack');
  if (!group || !pack) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Missing ?group= and ?pack=' }));
    return;
  }
  try {
    const token = await getToken();
    const resp = await fetch(`${CRIBL_ORG}/api/v1/m/${group}/p/${pack}/pipelines`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await resp.json();
    const pipelines = (data.items || []).map(p => ({
      id: p.id,
      description: p.conf?.description || p.description || '',
    }));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ pipelines }));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: err.message || 'Failed to list pipelines' }));
  }
}

/**
 * Rebuild / upgrade: the Splunk TA a deployed pack keeps under
 * data/destination-formats/splunk-ta/<app-id>/, read from the pack export. Answers
 * `{ entries }` (only the TA files, never the rest of the pack); `entries: []` = no TA.
 */
export async function handleGetPackTa(req, res, deps = {}) {
  const url = new URL(req.url, 'http://localhost');
  const group = url.searchParams.get('group');
  const pack = url.searchParams.get('pack');
  const send = (code, body) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  };
  if (!group || !pack) { send(400, { error: 'Missing ?group= and ?pack=' }); return; }
  try {
    const doFetch = deps.fetch || fetch;
    const token = deps.token ?? await getToken();
    const org = deps.org ?? CRIBL_ORG;
    const resp = await doFetch(`${org}/api/v1/m/${encodeURIComponent(group)}/packs/${encodeURIComponent(pack.toLowerCase())}/export?mode=merge`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) { send(resp.status === 404 ? 404 : 502, { error: `Pack export answered ${resp.status}` }); return; }
    const entries = await taEntriesFromPackArchive(new Uint8Array(await resp.arrayBuffer()));
    send(200, { entries });
  } catch (err) {
    send(500, { error: err.message || 'Failed to read the pack TA' });
  }
}

export async function handleGetPackPipeline(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const group = url.searchParams.get('group');
  const pack = url.searchParams.get('pack');
  const pipeline = url.searchParams.get('pipeline');
  if (!group || !pack || !pipeline) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Missing ?group=, ?pack=, and ?pipeline=' }));
    return;
  }
  try {
    const token = await getToken();
    const resp = await fetch(`${CRIBL_ORG}/api/v1/m/${group}/p/${pack}/pipelines/${pipeline}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await resp.json();
    const item = (data.items || [])[0];
    if (!item) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: `Pipeline ${pipeline} not found` }));
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ pipeline: { id: item.id, conf: item.conf } }));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: err.message || 'Failed to get pipeline' }));
  }
}
