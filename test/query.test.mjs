import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { EvidenceStore } from '../src/evidence/store.mjs';
import { registerDefaultWitnesses } from '../src/domain/default-witnesses.mjs';
import { loadManifest, loadProfile } from '../src/domain/topology.mjs';
import { buildClipLibrary } from '../src/core/synth.mjs';
import { runRound, ingestRoundCapture } from '../src/bench/runtime.mjs';
import { buildNextQuery } from '../src/domain/query.mjs';
import { buildQuickProfile } from '../src/domain/quick-profile.mjs';

let store, manifest, clips, root;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lounge-query-'));
  store = new EvidenceStore(root);
  await store.init();
  await registerDefaultWitnesses(store);
  manifest = await loadManifest();
  clips = await buildClipLibrary();
});

test('合格轮次后查询：两通道 verified、时钟可用、无需重采、片段可复用', { timeout: 60000 }, async () => {
  const profile = await loadProfile('east-normal');
  await runRound(profile, { store, manifest, clips, timeScale: 0.05 });
  const state = await store.getState();
  const q = await buildNextQuery(store, manifest, state, { zone: 'east', clips });
  assert.equal(q.channels.length, 2);
  assert.ok(q.channels.every(c => c.status === 'verified'), q.channels.map(c => c.status).join(','));
  assert.equal(q.clockTrust.commonTimeUsable, true);
  assert.ok(q.reusableClips.some(c => c.clipId === 'chirp' && c.cleanWitness?.score > 0.99));
  assert.ok(q.recaptureNeeded.length === 0, JSON.stringify(q.recaptureNeeded));
});

test('更换接收机 r4→r5 后查询：精确定位两通道需重新回采', { timeout: 90000 }, async () => {
  await store.setState({ receivers: { east: 'r5' } });
  const state = await store.getState();
  const q = await buildNextQuery(store, manifest, state, { zone: 'east', clips });
  assert.equal(q.currentReceiver, 'r5');
  assert.ok(q.channels.every(c => c.status === 'stale-receiver'));
  const recap = q.recaptureNeeded.filter(r => r.scope === 'capture' && r.channel);
  assert.deepEqual(recap.map(r => r.channel).sort(), ['eL', 'eR']);
  assert.ok(recap.every(r => r.reason.includes('r4') && r.reason.includes('r5')));

  // A fresh quick round built from the new state uses r5 and clears the list.
  const quick = buildQuickProfile(manifest, state, { zoneOrder: ['east'], timeScale: 0.05 });
  assert.equal(quick.zones.east.receiver.id, 'r5');
  await runRound(quick, { store, manifest, clips, timeScale: 0.05 });
  const q2 = await buildNextQuery(store, manifest, await store.getState(), { zone: 'east', clips });
  assert.ok(q2.channels.every(c => c.status === 'verified'), q2.channels.map(c => `${c.channel}:${c.status}`).join(','));
  assert.equal(q2.recaptureNeeded.length, 0);
});

test('西区复用基线：查询返回可复用见证且通道 verified', { timeout: 60000 }, async () => {
  const profile = await loadProfile('west-legacy-pass');
  await runRound(profile, { store, manifest, clips, timeScale: 0.05 });
  const q = await buildNextQuery(store, manifest, await store.getState(), { zone: 'west', clips });
  assert.ok(q.reusableWitnesses.some(w => w.id === 'west-baseline-LR'));
  assert.ok(q.channels.every(c => c.status === 'verified'), q.channels.map(c => c.status).join(','));
  assert.equal(q.verdictHint.category, 'pass-reused');
});

test('迟到回采挂起时查询列出待补采；ingest 后清除', { timeout: 60000 }, async () => {
  const profile = await loadProfile('east-late-capture');
  const r = await runRound(profile, { store, manifest, clips, timeScale: 0.05, lateCapture: true });
  let q = await buildNextQuery(store, manifest, await store.getState(), { zone: 'east', clips });
  assert.ok(q.recaptureNeeded.some(x => x.scope === 'capture' && x.reason.includes('迟到')));
  await ingestRoundCapture(store, r.id, 'east', clips);
  q = await buildNextQuery(store, manifest, await store.getState(), { zone: 'east', clips });
  assert.equal(q.verdictHint.category, 'pass');
  assert.ok(!q.recaptureNeeded.some(x => x.scope === 'capture' && x.reason.includes('迟到')));
});

test('指定不存在的通道抛错', async () => {
  const state = await store.getState();
  await assert.rejects(
    () => buildNextQuery(store, manifest, state, { zone: 'east', channel: 'nope', clips }),
    /no channel/
  );
});
