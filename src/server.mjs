// Duty-desk HTTP service (Node standard library only).
//
// Routes:
//   GET  /                        single-page Chinese duty desk (src/web/index.html)
//   GET  /api/health
//   GET  /api/topology           manifest + desk state + profile ids
//   GET  /api/state               current wiring / receiver state
//   POST /api/state               update wiring / receiver (the desk's current
//                                 device connections that the next round uses)
//   GET  /api/profiles            built-in scenario profiles
//   GET  /api/seed                shipped raw-record analysis
//   GET  /api/rounds              round summaries
//   GET  /api/rounds/:id          full round report
//   POST /api/rounds              start a round {profileId? | quick, zoneOrder,
//                                 wiring, receivers, timeScale, lateCapture, faults}
//   POST /api/rounds/:id/ingest   re-analyze after a late capture lands
//   GET  /api/query?zone=&channel= next-query: channel / clock range / reusable
//                                 clips / what must be re-captured
//   GET  /api/witnesses           evidence witnesses
//   GET  /api/events              SSE live event stream

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EvidenceStore, DEFAULT_STORE_ROOT } from './evidence/store.mjs';
import { loadManifest, loadProfile, listProfileIds } from './domain/topology.mjs';
import { registerDefaultWitnesses } from './domain/default-witnesses.mjs';
import { buildClipLibrary } from './core/synth.mjs';
import { buildNextQuery } from './domain/query.mjs';
import { buildQuickProfile } from './domain/quick-profile.mjs';
import { runRound, ingestRoundCapture } from './bench/runtime.mjs';
import { analyzeSeedBundle } from './bench/seed-evidence.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_INDEX = join(HERE, 'web', 'index.html');

export async function startServer({ port = 8787, host = '127.0.0.1', root = DEFAULT_STORE_ROOT } = {}) {
  const store = new EvidenceStore(root);
  await store.init();
  await registerDefaultWitnesses(store).catch(err => console.warn('witness registration:', err.message));
  const manifest = await loadManifest();
  const clips = await buildClipLibrary();

  const sseClients = new Set();
  const broadcast = event => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try {
        if (res.destroyed || !res.writable) { sseClients.delete(res); continue; }
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;
      if (req.method === 'GET' && pathname === '/') return serveDashboard(res);
      if (pathname.startsWith('/api/')) return await handleApi(req, res, url, { store, manifest, clips, broadcast, sseClients });
      return json(res, 404, { error: 'not found', path: pathname });
    } catch (err) {
      console.error('[server] request handler error:', err);
      if (res.headersSent) {
        try { res.destroy(); } catch { /* already gone */ }
        return;
      }
      return json(res, 500, { error: err.message, stack: err.stack?.split('\n').slice(0, 5) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  server.port = actualPort;
  server.store = store;

  return server;
}

async function serveDashboard(res) {
  const html = await readFile(WEB_INDEX, 'utf8');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

async function handleApi(req, res, url, ctx) {
  const { store, manifest, clips, broadcast, sseClients } = ctx;
  const p = url.pathname;

  if (req.method === 'GET' && p === '/api/health') {
    return json(res, 200, { ok: true, service: 'lounge-audio-verification', time: new Date().toISOString(), node: process.version });
  }

  if (req.method === 'GET' && p === '/api/topology') {
    const state = await store.getState();
    return json(res, 200, { manifest, state, profileIds: await listProfileIds() });
  }

  if (req.method === 'GET' && p === '/api/state') return json(res, 200, await store.getState());

  if (req.method === 'POST' && p === '/api/state') {
    const body = await readJson(req);
    const state = await store.setState(body);
    broadcast({ type: 'state-updated', state });
    return json(res, 200, state);
  }

  if (req.method === 'GET' && p === '/api/profiles') {
    const ids = await listProfileIds();
    const profiles = [];
    for (const id of ids) {
      try { const prof = await loadProfile(id); profiles.push({ id: prof.id, title: prof.title, description: prof.description ?? '', zoneOrder: prof.zoneOrder, lateCapture: !!prof.lateCapture }); }
      catch { profiles.push({ id, title: id, error: true }); }
    }
    return json(res, 200, profiles);
  }

  if (req.method === 'GET' && p === '/api/seed') return json(res, 200, await analyzeSeedBundle());

  if (req.method === 'GET' && p === '/api/witnesses') return json(res, 200, await store.listWitnesses());

  if (req.method === 'GET' && p === '/api/rounds') return json(res, 200, await store.listRounds());

  let m;
  if (req.method === 'GET' && (m = p.match(/^\/api\/rounds\/([^/]+)$/))) {
    const report = await store.getRound(decodeURIComponent(m[1]));
    if (!report) return json(res, 404, { error: 'round not found' });
    return json(res, 200, report);
  }

  if (req.method === 'POST' && (m = p.match(/^\/api\/rounds\/([^/]+)\/ingest$/))) {
    const body = await readJson(req).catch(() => ({}));
    const report = await ingestRoundCapture(store, decodeURIComponent(m[1]), body.zone ?? null, clips);
    broadcast({ type: 'round-ingested', roundId: report.id });
    return json(res, 200, report);
  }

  if (req.method === 'POST' && p === '/api/rounds') {
    const body = await readJson(req);
    let profile;
    if (body.profileId) {
      profile = await loadProfile(body.profileId);
      if (body.zoneOrder?.length) profile.zoneOrder = body.zoneOrder;
      if (body.timeScale != null) profile.timeScale = body.timeScale;
      if (body.lateCapture != null) profile.lateCapture = body.lateCapture;
      // Per-zone wiring/receiver overrides on top of a named profile.
      for (const zid of profile.zoneOrder) {
        const zc = profile.zones[zid];
        if (body.wiring?.[zid]) zc.wiring = body.wiring[zid];
        if (body.receivers?.[zid]) zc.receiver = { ...(zc.receiver ?? {}), id: body.receivers[zid] };
        if (body.faults?.[zid]) Object.assign(zc, body.faults[zid]);
      }
    } else {
      const state = await store.getState();
      profile = buildQuickProfile(manifest, state, {
        zoneOrder: body.zoneOrder,
        wiring: body.wiring,
        receivers: body.receivers,
        faults: body.faults,
        timeScale: body.timeScale ?? 1,
      });
    }
    // Run in background; the client follows SSE + fetches the report.
    const roundId = `round-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const onEvent = e => broadcast({ ...e, roundId: e.roundId ?? roundId });
    runRound(profile, { store, manifest, clips, roundId, timeScale: body.timeScale ?? profile.timeScale ?? 1, lateCapture: !!body.lateCapture || !!profile.lateCapture, onEvent })
      .then(async report => {
        if (report.status === 'awaiting-capture' && body.autoIngestLate) {
          const zid = report.zoneOrder[0];
          await ingestRoundCapture(store, roundId, zid, clips);
          broadcast({ type: 'round-auto-ingested', roundId });
        }
      })
      .catch(err => broadcast({ type: 'round-error', roundId, message: err.message }));
    return json(res, 202, { roundId, profileId: profile.id, status: 'running' });
  }

  if (req.method === 'GET' && p === '/api/query') {
    const zone = url.searchParams.get('zone') ?? undefined;
    const channel = url.searchParams.get('channel') ?? undefined;
    const receiverId = url.searchParams.get('receiver') ?? undefined;
    const state = await store.getState();
    const q = await buildNextQuery(store, manifest, state, { zone, channel, receiverId, clips });
    return json(res, 200, q);
  }

  if (req.method === 'GET' && p === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);
    sseClients.add(res);
    const keepalive = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch { /* closed */ }
    }, 15000);
    keepalive.unref?.();
    const cleanup = () => {
      clearInterval(keepalive);
      sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
    return;
  }

  return json(res, 404, { error: 'unknown api route', method: req.method, path: p });
}

function json(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readJson(req, limitBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(new Error(`invalid JSON: ${err.message}`)); }
    });
    req.on('error', reject);
  });
}
