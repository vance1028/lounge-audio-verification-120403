import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  encodeRtp, decodeRtp, unwrapSeq, unwrapTs, SeqTracker,
  SAMPLES_PER_PACKET, PT_PCM16_BE,
} from '../src/core/rtp.mjs';
import { encodeTap, decodeTap } from '../src/core/tap.mjs';
import { readWav, writeWav } from '../src/core/wav.mjs';
import {
  interval, subtractIntervals, intervalWithin, resolveMapSample, MediaClock,
} from '../src/core/clock.mjs';

test('RTP 编解码往返：12 字节头、PT96、大端 PCM', () => {
  const samples = Int16Array.from([20, -3, 17, -36]);
  const buf = encodeRtp({ seq: 65535, ts: 0xffffff98, ssrc: 0x5ac20b27, samples, marker: true });
  assert.equal(buf.length, 12 + 8);
  assert.equal(buf[0] & 0xc0, 0x80); // V2
  assert.equal(buf[1] & 0x7f, PT_PCM16_BE);
  assert.equal((buf[1] & 0x80) !== 0, true); // marker
  assert.equal(buf.readUInt16BE(2), 65535);
  assert.equal(buf.readUInt32BE(4), 0xffffff98);
  assert.equal(buf.readUInt32BE(8), 0x5ac20b27);
  const dec = decodeRtp(buf);
  assert.deepEqual(Array.from(dec.samples), [20, -3, 17, -36]);
});

test('序号/时间戳自然回绕解绕', () => {
  assert.equal(unwrapSeq(65535, 0), 65536);
  assert.equal(unwrapSeq(65534, 0), 65536); // one gap? 65534 -> raw0 delta +2
  assert.equal(unwrapTs(0xffffff9c, 0xffffffa0), 0xffffffa0);
  assert.equal(unwrapTs(0xffffffff, 0x00000003), 0x100000003);
});

test('种子 b7/b8/v6 十六进制记录的关键事实', async () => {
  const d = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'));
  const pkts = d.rtp.map(r => decodeRtp(Buffer.from(r.hex, 'hex')));
  // b7 wrap pair
  assert.equal(pkts[0].seq, 65535);
  assert.equal(pkts[1].seq, 0);
  assert.equal((pkts[1].ts - pkts[0].ts) >>> 0, 4);
  assert.equal(pkts[0].ssrc, pkts[1].ssrc);
  // b8 restart reuse aligns with clockMap sampleAt=3
  assert.equal(pkts[2].boot, undefined); // decodeRtp has no boot field
  assert.equal(pkts[2].seq, 0);
  assert.equal(pkts[2].ts, d.clockMaps[1].sampleAt);
  // v6 arrival reorder 22,24,23
  assert.deepEqual([pkts[3].seq, pkts[4].seq, pkts[5].seq], [22, 24, 23]);
  assert.deepEqual([pkts[3].ts, pkts[4].ts, pkts[5].ts], [3, 11, 7]);
  // two interleaved SSRCs
  assert.notEqual(pkts[0].ssrc, pkts[3].ssrc);

  // SeqTracker in TRUE seq order sees no gaps/reorder.
  const ordered = new SeqTracker();
  for (const p of [pkts[3], pkts[5], pkts[4]]) ordered.observe(p); // 22,23,24
  assert.equal(ordered.summary().gapFrames, 0);
  assert.equal(ordered.summary().reordered, 0);
  // Arrival order 22,24,23: the naive arrival tracker records the late 23 as a
  // reorder event (and may briefly book a provisional hole); the box reassembly
  // layer is what waits and resolves it before verdict.
  const arrival = new SeqTracker();
  for (const p of [pkts[3], pkts[4], pkts[5]]) arrival.observe(p);
  assert.ok(arrival.summary().reordered >= 1);
  assert.deepEqual(arrival.arrivalOrder.map(a => a.seq), [22, 24, 23]);
});

test('SeqTracker 报告真实序号缺口', () => {
  const t = new SeqTracker();
  const mk = seq => encodeRtp({ seq, ts: seq * 4, ssrc: 1, samples: new Int16Array(SAMPLES_PER_PACKET) });
  t.observe(decodeRtp(mk(0)));
  t.observe(decodeRtp(mk(1)));
  t.observe(decodeRtp(mk(5))); // missing 2,3,4
  const s = t.summary();
  assert.equal(s.gapFrames, 3);
  assert.equal(s.gaps[0].afterSeq, 1);
});

test('TAP 抽头协议往返携带路由/boot/渲染偏移', () => {
  const samples = Int16Array.from([100, -200, 300, -400]);
  const buf = encodeTap({ route: 'eR', boot: 'b8', ssrc: 7, sampleAt: 3, seq: 0, samples, renderShiftSamples: 22 });
  const tap = decodeTap(buf);
  assert.equal(tap.route, 'eR');
  assert.equal(tap.boot, 'b8');
  assert.equal(tap.ssrc, 7);
  assert.equal(tap.renderShiftSamples, 22);
  assert.deepEqual(Array.from(tap.samples), [100, -200, 300, -400]);
});

test('WAV 写读往返为 8kHz 单声道 PCM16', () => {
  const samples = Int16Array.from([0, 1234, -5678, 32767, -32768]);
  const wav = writeWav(samples, { sampleRate: 8000 });
  const parsed = readWav(wav);
  assert.equal(parsed.sampleRate, 8000);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.bitsPerSample, 16);
  assert.deepEqual(Array.from(parsed.samples), Array.from(samples));
});

test('时钟区间运算与 wrap map 解析', () => {
  const a = interval(1000, 1004);
  const b = interval(2000, 2100);
  const d = subtractIntervals(b, a); // tB - tA conservative
  assert.deepEqual(d, [996, 1100]);
  assert.equal(intervalWithin([-200, 200], 500), true);
  assert.equal(intervalWithin([-600, 100], 500), false);
  const mc = new MediaClock({ originBenchUs: 1000000 });
  assert.equal(mc.sampleToBenchUs(8), 1001000);
  // b7 map sampleAt=0xFFFFFFF8 resolved near reference ts 0xFFFFFF98
  const map = { sampleAt: 4294967288 };
  const resolved = resolveMapSample(map, 0xffffff98 + 96); // reference near FFFFFFF8
  assert.ok(Math.abs(resolved - 0xfffffff8) <= 1);
});
