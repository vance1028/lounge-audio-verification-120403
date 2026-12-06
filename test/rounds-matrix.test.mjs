import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { EvidenceStore } from '../src/evidence/store.mjs';
import { registerDefaultWitnesses } from '../src/domain/default-witnesses.mjs';
import { loadManifest, loadProfile } from '../src/domain/topology.mjs';
import { buildClipLibrary } from '../src/core/synth.mjs';
import { runRound, ingestRoundCapture } from '../src/bench/runtime.mjs';

const TIME_SCALE = 0.05;
let store, manifest, clips, root;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lounge-rounds-'));
  store = new EvidenceStore(root);
  await store.init();
  await registerDefaultWitnesses(store);
  manifest = await loadManifest();
  clips = await buildClipLibrary();
});

async function runProfile(id, opts = {}) {
  const profile = await loadProfile(id);
  const report = await runRound(profile, { store, manifest, clips, timeScale: TIME_SCALE, ...opts });
  return report;
}

function phaseOf(report, zone) {
  return report.phases.find(p => p.zone === zone);
}

test('east-normal：唯一双路匹配 + 一致时钟 → pass 且可交付，WAV 产物落盘', { timeout: 60000 }, async () => {
  const r = await runProfile('east-normal');
  const p = phaseOf(r, 'east');
  assert.equal(p.pairDiagnosis.category, 'pass');
  assert.equal(p.pairDiagnosis.deliverable, true);
  assert.equal(r.acceptance.deliverable, true);
  assert.ok(p.pairDiagnosis.evidenceGate.realCapture);
  const wavs = p.artifacts.filter(a => a.endsWith('.wav'));
  assert.equal(wavs.length, 2, 'stereo-separated writes two mono WAV tracks');
  for (const w of wavs) {
    const buf = await readFile(w);
    assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
    assert.equal(buf.readUInt32LE(24), 8000);
  }
  // Clock maps crossed the separate UDP port and were recorded.
  assert.ok(p.clock.maps.length >= 2);
  assert.ok(p.clock.mapsReceivedOverUdp >= 2);
  assert.ok(p.clock.maps.every(m => m.elapsedUsec[1] - m.elapsedUsec[0] <= 50));
  // Both markers have unique matches on their own label tracks.
  const mL = p.pairDiagnosis.matches.find(m => m.intendedRoute === 'eL');
  const mR = p.pairDiagnosis.matches.find(m => m.intendedRoute === 'eR');
  assert.equal(mL.tracks.eL.unique, true);
  assert.equal(mR.tracks.eR.unique, true);
});

test('east-swapped：交叉强匹配 → swapped，不可交付', { timeout: 60000 }, async () => {
  const r = await runProfile('east-swapped');
  const d = phaseOf(r, 'east').pairDiagnosis;
  assert.equal(d.category, 'swapped');
  assert.equal(d.deliverable, false);
  assert.equal(r.acceptance.deliverable, false);
  assert.ok(d.findings.some(f => f.code === 'WIRING_REVERSED'));
});

test('east-crosstalk：联合系数量化泄漏 → crosstalk', { timeout: 60000 }, async () => {
  const r = await runProfile('east-crosstalk');
  const d = phaseOf(r, 'east').pairDiagnosis;
  assert.equal(d.category, 'crosstalk');
  const eL = d.mixMatrix.eL.coefficients;
  const eR = d.mixMatrix.eR.coefficients;
  assert.ok(Math.abs(eL[1]) >= 0.3, `eL leakage coef=${eL[1]}`);
  assert.ok(Math.abs(eR[0]) >= 0.3, `eR leakage coef=${eR[0]}`);
});

test('east-single：仅 eL 可核实 → single-side 且定位缺失路由 eR', { timeout: 60000 }, async () => {
  const r = await runProfile('east-single');
  const d = phaseOf(r, 'east').pairDiagnosis;
  assert.equal(d.category, 'single-side');
  assert.equal(d.missingRoute, 'eR');
  assert.ok(d.deliverable === false);
});

test('east-gap：中间丢包产生 seq 缺口 → gap', { timeout: 60000 }, async () => {
  const r = await runProfile('east-gap');
  const p = phaseOf(r, 'east');
  const d = p.pairDiagnosis;
  assert.equal(d.category, 'gap');
  const prog = p.transport.streams.find(s => s.kind === 'program');
  assert.ok(prog.tracker.gapFrames >= 10, `gapFrames=${prog.tracker.gapFrames}`);
  assert.ok(d.gaps.length >= 1);
});

test('east-program-missing：整段播报被丢，回执仍在但判定 gap', { timeout: 60000 }, async () => {
  const r = await runProfile('east-program-missing');
  const p = phaseOf(r, 'east');
  const d = p.pairDiagnosis;
  assert.equal(d.category, 'gap');
  assert.ok(d.programChecks[0].delivered === false);
  // Transport receipts exist (sender/link/box counters) yet deliverable false.
  assert.ok(p.transport.receipts.some(x => x.kind === 'sender-accepted'));
  assert.equal(d.deliverable, false);
});

test('east-restart-congestion：重启换 boot 后独立参考仍 pass，播报节拍保留', { timeout: 60000 }, async () => {
  const r = await runProfile('east-restart-congestion');
  const p = phaseOf(r, 'east');
  const d = p.pairDiagnosis;
  assert.equal(d.category, 'pass');
  assert.equal(d.deliverable, true);
  assert.ok(p.deviceEvents.some(e => e.type === 'restart' && e.to === 'b8'));
  const boots = new Set(p.clock.maps.map(m => m.boot));
  assert.ok(boots.has('b8'), `maps boots=${[...boots]}`);
  // b8-style wide interval (100us) still within the firm clock gate (250us).
  assert.ok(p.clock.maps.every(m => m.boot === 'b8'));
  const prog = p.schedule.events.find(e => e.kind === 'program');
  assert.equal(prog.startMs, 112);
  const ref = p.schedule.events.find(e => e.id === 'east-postrestart-L');
  assert.ok(ref.startMs >= 70 && ref.endMs <= 95, `ref slot ${ref.startMs}-${ref.endMs}`);
  assert.ok(r.decision.lines.some(l => l.includes('保住播报节拍')));
});

test('east-clock-untrusted：600us 映射区间 → clock-insufficient', { timeout: 60000 }, async () => {
  const r = await runProfile('east-clock-untrusted');
  const d = phaseOf(r, 'east').pairDiagnosis;
  assert.equal(d.category, 'clock-insufficient');
  assert.equal(d.clockGate.passed, false);
});

test('east-timing-skew：6 样本 eR 偏移 → timing-deviation 且区间超出 ±500us', { timeout: 60000 }, async () => {
  const r = await runProfile('east-timing-skew');
  const d = phaseOf(r, 'east').pairDiagnosis;
  assert.equal(d.category, 'timing-deviation');
  assert.equal(d.deviation.estimateSamples, 6);
  assert.equal(d.deviation.withinTolerance, false);
  const [lo, hi] = d.deviation.intervalUs;
  assert.ok(lo > 500 && hi > 500, `interval=${JSON.stringify(d.deviation.intervalUs)}`);
});

test('west-legacy-pass：mono 逐路探针 + 有效基线见证 → pass-reused', { timeout: 60000 }, async () => {
  const r = await runProfile('west-legacy-pass');
  const p = phaseOf(r, 'west');
  const d = p.pairDiagnosis;
  assert.equal(d.category, 'pass-reused');
  assert.equal(d.deliverable, true);
  assert.ok(d.reuse.some(x => x.witnessId === 'west-baseline-LR' && x.valid && x.granted));
  assert.equal(p.clock.basis, 'legacy-log');
  assert.ok(p.clock.legacyOrigins.length >= 2, 'legacy sampling log has per-route origins');
  // mono writes exactly one track WAV
  assert.equal(p.artifacts.filter(a => a.endsWith('capture-west-mono.wav')).length, 1);
});

test('west-mono-overlap：同快照叠加 → ambiguous 并给出独立机会建议', { timeout: 60000 }, async () => {
  const r = await runProfile('west-mono-overlap');
  const d = phaseOf(r, 'west').pairDiagnosis;
  assert.equal(d.category, 'ambiguous');
  assert.ok(d.actions.some(a => a.includes('逐路') || a.includes('stereo')));
});

test('dual-staged：先西后东两阶段都可交付，轮次 acceptance 通过', { timeout: 90000 }, async () => {
  const r = await runProfile('dual-staged');
  assert.equal(r.zoneOrder.join(','), 'west,east');
  const w = phaseOf(r, 'west').pairDiagnosis;
  const e = phaseOf(r, 'east').pairDiagnosis;
  assert.equal(w.category, 'pass-reused');
  assert.equal(e.category, 'pass');
  assert.equal(r.acceptance.deliverable, true);
  assert.equal(r.phases.length, 2);
});

test('east-late-capture：挂起 → ingest 补析后 pass', { timeout: 60000 }, async () => {
  const profile = await loadProfile('east-late-capture');
  const r0 = await runRound(profile, { store, manifest, clips, timeScale: TIME_SCALE, lateCapture: true });
  assert.equal(r0.status, 'awaiting-capture');
  assert.equal(phaseOf(r0, 'east').pairDiagnosis, null);
  const r1 = await ingestRoundCapture(store, r0.id, 'east', clips);
  const d = phaseOf(r1, 'east').pairDiagnosis;
  assert.equal(d.category, 'pass');
  assert.equal(d.deliverable, true);
  const saved = await store.getRound(r0.id);
  assert.equal(saved.status, 'completed');
});
