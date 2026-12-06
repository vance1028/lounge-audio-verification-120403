import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import test, { after } from 'node:test';
import { loadProfile } from '../src/domain/topology.mjs';
import { runRoundInProcesses } from '../src/bench/process-runtime.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');

function reservePort() {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.bind(0, '127.0.0.1');
    s.on('listening', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

test('真实子进程链路：sender/link/box/capture/collector 五个独立进程完成 east-normal 判定 pass', { timeout: 90000 }, async () => {
  const profile = await loadProfile('east-normal');
  const out = await runRoundInProcesses(profile, { timeScale: 0.05, durationMs: 4000 });
  assert.equal(out.diagnosis.category, 'pass', `stderr:\n${out.stderr}\n` + JSON.stringify(out.diagnosis.findings, null, 2));
  assert.equal(out.diagnosis.deliverable, true);
  assert.ok(out.boxEvidence.maps.length >= 2, 'box reported clock maps over UDP to collector process');
  assert.ok(out.collectorMaps >= 2, 'collector process received maps');
  assert.equal(out.linkStats.dropped, 0);
  assert.ok(out.sender.sent > 100, `sender sent ${out.sender.sent}`);
  // Capture WAVs were written by the independent capture process.
  assert.ok(out.capture.tracks.length === 2);
  for (const t of out.capture.tracks) assert.ok(t.samplesLength > 1000);
});

test('独立服务进程：npm start 等价的 CLI serve 可启动、看板与 API 可用并跑完一轮', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lounge-srvproc-'));
  const port = await reservePort();
  const child = spawn(process.execPath, [CLI, 'serve', '--port', String(port), '--host', '127.0.0.1', '--root', root], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  child.stdout.on('data', () => {});
  after(() => { try { child.kill('SIGTERM'); } catch { /* noop */ } });

  const base = `http://127.0.0.1:${port}`;
  try {
    // Wait for health.
    let healthy = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + '/api/health');
        if (r.ok) { healthy = true; break; }
      } catch { /* starting */ }
      await new Promise(r => setTimeout(r, 250));
    }
    assert.ok(healthy, `server never became healthy; stderr=${stderr}`);

    const dash = await fetch(base + '/');
    assert.equal(dash.status, 200);
    assert.ok((await dash.text()).includes('值班台'));

    const started = await (await fetch(base + '/api/rounds', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: 'east-normal', timeScale: 0.05 }),
    })).json();
    assert.ok(started.roundId);

    let report = null;
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 500));
      const r = await fetch(base + `/api/rounds/${started.roundId}`);
      report = await r.json();
      if (['completed', 'failed'].includes(report.status)) break;
    }
    assert.equal(report.status, 'completed', report.error?.message ?? stderr);
    const phase = report.phases.find(p => p.zone === 'east');
    assert.equal(phase.pairDiagnosis.category, 'pass', JSON.stringify(phase.pairDiagnosis.findings));
  } finally {
    try { child.kill('SIGTERM'); } catch { /* noop */ }
  }
});
