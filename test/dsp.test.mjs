import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readWav } from '../src/core/wav.mjs';
import { bestMatch, crossCorrelate, findPeaks, explainMix, analyzeCoverage, rms } from '../src/dsp/correlate.mjs';

const readAsset = async name => readWav(await readFile(new URL(`../assets/${name}`, import.meta.url)));

test('chirp 对干净延迟回采：lag=17、r>0.99 且唯一峰', async () => {
  const chirp = (await readAsset('chirp.wav')).samples;
  const cap = (await readAsset('delayed-chirp.wav')).samples;
  const m = bestMatch(chirp, cap);
  assert.equal(m.lag, 17);
  assert.ok(m.score > 0.99, `score=${m.score}`);
  assert.equal(m.unique, true);
  assert.equal(m.verdict, 'unique');
});

test('ping 对单通道叠加 combined：最佳峰不强且存在竞争峰（歧义结构）', async () => {
  const ping = (await readAsset('ping.wav')).samples;
  const comb = (await readAsset('combined.wav')).samples;
  const m = bestMatch(ping, comb);
  assert.ok(m.score < 0.78, `expected degraded score, got ${m.score}`);
  assert.equal(m.unique, false);
  assert.ok(m.peaks.length >= 2);
  const corr = crossCorrelate(ping, comb);
  const peaks = findPeaks(corr, { minScore: 0.3 });
  assert.ok(peaks.some(p => p.lag === 30 || p.lag === 29));
  assert.ok(peaks.length >= 3);
});

test('chirp 在 combined 中仍能找到 17 样本峰，但分数被叠加拉低', async () => {
  const chirp = (await readAsset('chirp.wav')).samples;
  const comb = (await readAsset('combined.wav')).samples;
  const m = bestMatch(chirp, comb);
  assert.equal(m.lag, 17);
  assert.ok(m.score > 0.8);
});

test('analyzeCoverage 能定位合成缺孔', () => {
  const src = Int16Array.from({ length: 64 }, (_, i) => Math.round(8000 * Math.sin(i / 3)));
  const target = new Int16Array(200);
  const lag = 10;
  target.set(src, lag);
  // punch a hole in source samples 24..40 (aligned target indices 34..50)
  for (let i = 24; i < 40; i++) target[lag + i] = 0;
  const cov = analyzeCoverage(src, target, lag, { chunk: 8 });
  assert.ok(cov.coverage < 1);
  assert.ok(cov.missingChunks.length >= 1);
  assert.ok(cov.missingChunks.some(c => c.startSample >= 24 && c.endSample <= 40));
});

test('explainMix 从已知双源混合恢复系数（含 0.4 串音）', () => {
  const a = Int16Array.from({ length: 48 }, (_, i) => Math.round(9000 * Math.sin(2 * Math.PI * 1100 * i / 8000)));
  const b = Int16Array.from({ length: 48 }, (_, i) => Math.round(9000 * Math.sin(2 * Math.PI * 1500 * i / 8000 + 1)));
  const track = new Int16Array(200);
  const lagA = 20, lagB = 20;
  for (let i = 0; i < 48; i++) {
    track[lagA + i] += a[i];
    track[lagB + i] += Math.round(0.4 * b[i]);
  }
  const ex = explainMix(track, [a, b], [lagA, lagB]);
  assert.ok(Math.abs(ex.coefficients[0] - 1) < 0.05, `coefA=${ex.coefficients[0]}`);
  assert.ok(Math.abs(ex.coefficients[1] - 0.4) < 0.05, `coefB=${ex.coefficients[1]}`);
  assert.ok(ex.residualRatio < 0.02);
  assert.ok(rms(track) > 1000);
});

test('完全不相关信号最佳分数低', () => {
  const a = Int16Array.from({ length: 64 }, (_, i) => (i % 2 ? 3000 : -3000));
  const b = Int16Array.from({ length: 64 }, (_, i) => Math.round(5000 * Math.sin(i * 1.7)));
  const m = bestMatch(a, b);
  assert.ok(m.score < 0.5);
});
