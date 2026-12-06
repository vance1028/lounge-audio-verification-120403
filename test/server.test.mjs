import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { startServer } from '../src/server.mjs';

let server, base, root;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lounge-server-'));
  server = await startServer({ port: 0, host: '127.0.0.1', root });
  base = `http://127.0.0.1:${server.port}`;
});

after(async () => {
  await new Promise(r => server.close(r));
});

async function get(pathname, { raw = false } = {}) {
  const res = await fetch(base + pathname);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: raw ? text : JSON.parse(text) };
}

async function post(pathname, payload) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) };
}

test('健康检查、看板 HTML、拓扑与剖面列表', async () => {
  const h = await get('/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);

  const dash = await get('/', { raw: true });
  assert.equal(dash.status, 200);
  assert.match(dash.headers.get('content-type'), /text\/html/);
  assert.ok(dash.body.includes('酒廊音频接线与分区交付'));
  assert.ok(dash.body.includes('/api/events'));

  const topo = await get('/api/topology');
  assert.equal(topo.body.manifest.zones.map(z => z.id).join(','), 'west,east');
  assert.ok(topo.body.profileIds.includes('east-normal'));

  const profiles = await get('/api/profiles');
  assert.ok(profiles.body.some(p => p.id === 'east-swapped'));

  const seed = await get('/api/seed');
  assert.equal(seed.body.rtp.wrapPair.seqWrap, true);
  assert.ok(seed.body.audio[0].best.score > 0.99);
});

test('状态更新：值班台把东区连线设为 swapped', async () => {
  const r = await post('/api/state', { wiring: { east: 'swapped' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.wiring.east, 'swapped');
  const s = await get('/api/state');
  assert.equal(s.body.wiring.east, 'swapped');
});

test('POST /api/rounds 跑 east-swapped 并可轮询到 swapped 报告', { timeout: 60000 }, async () => {
  const started = await post('/api/rounds', { profileId: 'east-swapped', timeScale: 0.05 });
  assert.equal(started.status, 202);
  assert.ok(started.body.roundId);
  const id = started.body.roundId;

  let report = null;
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 500));
    const r = await get(`/api/rounds/${id}`);
    report = r.body;
    if (['completed', 'failed'].includes(report.status)) break;
  }
  assert.ok(report, 'round poll timed out');
  assert.equal(report.status, 'completed', report.error?.message);
  const phase = report.phases.find(p => p.zone === 'east');
  assert.equal(phase.pairDiagnosis.category, 'swapped');
  assert.equal(phase.pairDiagnosis.deliverable, false);

  const q = await get('/api/query?zone=east');
  assert.equal(q.body.verdictHint.category, 'swapped');
  assert.ok(q.body.recaptureNeeded.some(r => r.scope === 'wiring'));

  const rounds = await get('/api/rounds');
  assert.ok(rounds.body.some(r => r.id === id));
});

test('即时 quick 轮次按当前状态（east=swapped）生成并诊断', { timeout: 60000 }, async () => {
  const started = await post('/api/rounds', { zoneOrder: ['east'], timeScale: 0.05 });
  assert.equal(started.status, 202);
  const id = started.body.roundId;
  let report = null;
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 500));
    const r = await get(`/api/rounds/${id}`);
    report = r.body;
    if (['completed', 'failed'].includes(report.status)) break;
  }
  assert.equal(report.status, 'completed', report.error?.message);
  const phase = report.phases.find(p => p.zone === 'east');
  assert.equal(phase.profileId ?? report.profileId, report.profileId);
  assert.equal(phase.wiring, 'swapped');
  assert.equal(phase.pairDiagnosis.category, 'swapped');
});

test('SSE 事件端点返回 event-stream 并先发送 connected', async () => {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { req.destroy(); reject(new Error('SSE timeout')); }, 5000);
    const req = http.get(`${base}/api/events`, res => {
      assert.match(res.headers['content-type'], /text\/event-stream/);
      let buf = '';
      res.on('data', d => {
        buf += d.toString();
        if (buf.includes('"type":"connected"')) {
          clearTimeout(timer);
          res.destroy();
          resolve(buf);
        }
      });
      res.on('error', () => { clearTimeout(timer); resolve(); });
    });
    req.on('error', () => { clearTimeout(timer); resolve(); });
  });
});

test('未知 API 路由 404', async () => {
  const r = await get('/api/nope');
  assert.equal(r.status, 404);
});
