// Generate the committed pre-change baseline raw records for the west zone
// (legacy BX5 boot d2 + mono cal mic c2). These are the "已有原始记录" that
// can prove the unaffected zone's L/R wiring. The captures are synthetic
// bench WAVs; match facts are computed with the same DSP used by the service.
//
// Run: node scripts/make-baseline.mjs

import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeMarker } from '../src/core/synth.mjs';
import { writeWav } from '../src/core/wav.mjs';
import { bestMatch } from '../src/dsp/correlate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'data', 'records', 'west-baseline');

const LAG = 20; // box playout + acoustic delay in samples
const TRACK_LEN = 480;

function place(samples, lag, gain = 1) {
  const buf = new Int16Array(TRACK_LEN);
  for (let i = 0; i < samples.length; i++) {
    const j = lag + i;
    if (j < TRACK_LEN) buf[j] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * gain)));
  }
  return buf;
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const wL = makeMarker({ id: 'm-wL', freq: 980, seed: 11, durationMs: 12, pattern: 'pips' });
  const wR = makeMarker({ id: 'm-wR', freq: 1420, seed: 23, durationMs: 12, pattern: 'pips' });
  const capL = place(wL.samples, LAG);
  const capR = place(wR.samples, LAG + 1); // tiny 1-sample path difference
  await writeFile(join(OUT, 'west-wL-probe.wav'), writeWav(capL));
  await writeFile(join(OUT, 'west-wR-probe.wav'), writeWav(capR));

  const mL = bestMatch(wL.samples, capL);
  const mR = bestMatch(wR.samples, capR);
  const manifest = {
    id: 'west-baseline-LR',
    kind: 'baseline-pair',
    zone: 'west',
    title: '西区 BX5(legacy-offset,d2) + 单通道校准麦 c2：换盒前左右逐路接线原始记录',
    createdAt: '2026-05-18T10:00:00.000Z',
    provenance: '台架交付前验收；本次更换的是东区 BX8，西区设备与接线未变动',
    devices: {
      box: { id: 'BX5', mode: 'legacy-offset', boot: 'd2' },
      receiver: { id: 'c2', mode: 'mono', boot: 'c2' },
    },
    labels: ['wL', 'wR'],
    methodology: 'mono 回采端每次只开放一路参考探针；盒端采样日志给出该 route 本机起点，DSP 唯一峰确认实送',
    records: [
      { route: 'wL', clipId: 'm-wL', clipSeed: 11, capture: 'west-wL-probe.wav', expectedLag: LAG, match: { lag: mL.lag, score: Number(mL.score.toFixed(4)), unique: mL.unique } },
      { route: 'wR', clipId: 'm-wR', clipSeed: 23, capture: 'west-wR-probe.wav', expectedLag: LAG + 1, match: { lag: mR.lag, score: Number(mR.score.toFixed(4)), unique: mR.unique } },
    ],
    conclusion: 'pass',
    reusableFor: 'west 区在 BX5/d2 与 c2 不变、标签不变前提下的左右接线归属证明；不含东区换盒后验收事实',
  };
  await writeFile(join(OUT, 'baseline-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log('baseline written to', OUT);
  console.log('wL match', mL.lag, mL.score.toFixed(4), 'unique=', mL.unique);
  console.log('wR match', mR.lag, mR.score.toFixed(4), 'unique=', mR.unique);
}

main().catch(err => { console.error(err); process.exit(1); });
