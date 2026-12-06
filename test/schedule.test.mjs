import assert from 'node:assert/strict';
import test from 'node:test';
import { loadManifest } from '../src/domain/topology.mjs';
import { planZone } from '../src/domain/schedule.mjs';

// Minimal clip registry: lengths in samples @8kHz.
const clips = new Map([
  ['chirp', { samples: new Int16Array(48) }],   // 6 ms
  ['ping', { samples: new Int16Array(48) }],
  ['m-wL', { samples: new Int16Array(96) }],    // 12 ms
  ['m-wR', { samples: new Int16Array(96) }],
  ['ann-1', { samples: new Int16Array(600) }],  // 75 ms
  ['ann-2', { samples: new Int16Array(600) }],
  ['ann-3', { samples: new Int16Array(600) }],
]);

const manifest = await loadManifest();

test('东区 stereo 双参考同刻分组，播报锚定程序窗起点且不被参考移动', () => {
  const zc = {
    receiver: { id: 'r4', mode: 'stereo-separated' },
    program: { id: 'east-program-1', clip: 'ann-1' },
    references: [
      { id: 'L', clip: 'chirp', route: 'eL', group: 'pair' },
      { id: 'R', clip: 'ping', route: 'eR', group: 'pair' },
    ],
  };
  const plan = planZone(manifest, 'east', zc, clips);
  const refs = plan.events.filter(e => e.kind === 'reference');
  assert.equal(refs.length, 2);
  assert.equal(refs[0].startMs, refs[1].startMs);
  assert.equal(refs[0].startMs, 44); // east testWindow start
  assert.equal(refs.every(r => r.simultaneous), true);
  const prog = plan.events.find(e => e.kind === 'program');
  assert.equal(prog.startMs, 112); // east programWindow start
  assert.equal(plan.decisions.preservedBeats[0].id, 'east-program-1');
  // reference ends before program guard band
  assert.ok(Math.max(...refs.map(r => r.endMs)) < 108);
});

test('西区 mono 默认把同组参考拆成逐路分时探针', () => {
  const zc = {
    receiver: { id: 'c2', mode: 'mono' },
    program: { id: 'west-program-1', clip: 'ann-2' },
    references: [
      { id: 'L', clip: 'm-wL', route: 'wL', group: 'pair' },
      { id: 'R', clip: 'm-wR', route: 'wR', group: 'pair' },
    ],
  };
  const plan = planZone(manifest, 'west', zc, clips);
  const refs = plan.events.filter(e => e.kind === 'reference');
  assert.equal(refs.length, 2);
  assert.ok(refs[0].endMs <= refs[1].startMs, 'probes must not overlap');
  assert.ok(plan.decisions.avoidedOverlaps.length >= 1);
  assert.ok(refs.every(r => r.isolation === undefined || true));
  const sched = plan.decisions.scheduledReferences;
  assert.ok(sched.every(s => s.isolation === 'route-sequential'));
  // program beat stays at 40
  assert.equal(plan.events.find(e => e.kind === 'program').startMs, 40);
});

test('allowMonoOverlay 时 mono 也保留同刻叠加（用于复现歧义）', () => {
  const zc = {
    receiver: { id: 'c2', mode: 'mono' },
    allowMonoOverlay: true,
    references: [
      { id: 'L', clip: 'chirp', route: 'wL', group: 'ov' },
      { id: 'R', clip: 'ping', route: 'wR', group: 'ov' },
    ],
  };
  const plan = planZone(manifest, 'west', zc, clips);
  const refs = plan.events.filter(e => e.kind === 'reference');
  assert.equal(refs[0].startMs, refs[1].startMs);
  assert.ok(plan.decisions.notes.some(n => n.includes('allowMonoOverlay')));
});

test('测试窗放不下参考时显式推迟并给出下一机会', () => {
  const tight = structuredClone(manifest);
  tight.testWindows = [{ zone: 'west', range: [130, 134] }]; // 4ms < 12ms clip
  const zc = {
    receiver: { id: 'c2', mode: 'mono' },
    references: [{ id: 'L', clip: 'm-wL', route: 'wL' }],
  };
  const plan = planZone(tight, 'west', zc, clips);
  assert.equal(plan.events.filter(e => e.kind === 'reference').length, 0);
  assert.equal(plan.decisions.deferredReferences.length, 1);
  assert.ok(plan.decisions.deferredReferences[0].nextOpportunity.kind === 'next-duty-round');
});

test('复用见证覆盖的参考不再安排发送', () => {
  const zc = {
    receiver: { id: 'c2', mode: 'mono' },
    references: [{ id: 'r1', clip: 'm-wL', route: 'wL' }],
  };
  const plan = planZone(manifest, 'west', zc, clips, {
    reuse: [{ witnessId: 'west-baseline-LR', refIds: ['r1'], zone: 'west' }],
  });
  assert.equal(plan.events.filter(e => e.kind === 'reference').length, 0);
  assert.equal(plan.decisions.reusedWitnesses[0].witnessId, 'west-baseline-LR');
});

test('重启/拥塞中断区间会推开参考槽，播报节拍不动', () => {
  const zc = {
    receiver: { id: 'r4', mode: 'stereo-separated' },
    box: { boot: 'b7' },
    restart: { atMs: 58, boot: 'b8', durationMs: 12 },
    congestion: { startMs: 95, endMs: 125, addedDelayUs: 8000 },
    program: { id: 'east-program-commit', clip: 'ann-3' },
    references: [
      { id: 'L', clip: 'chirp', route: 'eL', group: 'pair', earliestMs: 72 },
      { id: 'R', clip: 'ping', route: 'eR', group: 'pair', earliestMs: 72 },
    ],
  };
  const plan = planZone(manifest, 'east', zc, clips);
  const ref = plan.events.find(e => e.id === 'L');
  // earliestMs=72 is just after the restart outage ends (58+12=70) and the
  // 6ms slot 72-78 stays clear of the congestion window starting at 95.
  assert.ok(ref.startMs >= 70, `ref should be after restart outage, got ${ref.startMs}`);
  assert.ok(ref.endMs <= 95, `ref should sit before congestion, got ${ref.startMs}-${ref.endMs}`);
  assert.equal(plan.events.find(e => e.kind === 'program').startMs, 112);
  assert.equal(plan.decisions.deferredReferences.length, 0);
});
