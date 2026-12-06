import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import test from 'node:test';
import { once } from 'node:events';
import { BoxAgent } from '../src/agents/box.mjs';
import { encodeRtp, decodeRtp, SAMPLES_PER_PACKET } from '../src/core/rtp.mjs';
import { decodeTap } from '../src/core/tap.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function rtpPacket({ seq, ts, ssrc, fill = 100 }) {
  const samples = new Int16Array(SAMPLES_PER_PACKET).fill(fill + seq);
  return encodeRtp({ seq, ts, ssrc, samples });
}

test('同一端口交错的两个 SSRC：参考流局部缺帧/晚到不阻塞播报流实时送出', { timeout: 10000 }, async t => {
  const tapSink = createSocket('udp4');
  await new Promise((resolve, reject) => {
    tapSink.once('listening', resolve);
    tapSink.once('error', reject);
    tapSink.bind(0, '127.0.0.1');
  });
  const tapsByRoute = { L: 0, R: 0 };
  const tapRoutes = [];
  tapSink.on('message', buf => {
    try {
      const tap = decodeTap(buf);
      tapsByRoute[tap.route] = (tapsByRoute[tap.route] ?? 0) + 1;
      tapRoutes.push(tap.route);
    } catch { /* ignore */ }
  });
  t.after(async () => { await new Promise(r => tapSink.close(r)); });

  const box = new BoxAgent({
    zoneId: 't', outputs: ['L', 'R'], kind: 'rtp-map', boot: 'b7',
    mapWidthUs: 4, playoutDelaySamples: 0, timeScale: 1, reorderWaitMs: 12,
    ssrcRoutes: { 1001: ['L'], 2002: ['R'] },
  });
  await box.start();
  box.setTapTarget('127.0.0.1', tapSink.address().port);
  t.after(async () => { await box.close(); });

  const programSsrc = 1001;
  const refSsrc = 2002;

  // Program stream: 8 contiguous packets (32 samples) sent first/complete.
  for (let i = 0; i < 8; i++) box.ingestPacket(decodeRtp(rtpPacket({ seq: i, ts: i * 4, ssrc: programSsrc, fill: 1000 })));

  // Reference stream: only seq0 and seq3 arrive (seq1/2 missing -> local hole).
  box.ingestPacket(decodeRtp(rtpPacket({ seq: 0, ts: 1000, ssrc: refSsrc, fill: 500 })));
  box.ingestPacket(decodeRtp(rtpPacket({ seq: 3, ts: 1012, ssrc: refSsrc, fill: 500 })));

  const progState = box.streams.get(`b7:${programSsrc}`);
  const refState = box.streams.get(`b7:${refSsrc}`);
  // Program already fully released on its own timeline, independent of the
  // reference hole and its pending reorder timer.
  assert.equal(progState.emittedFrames, 8);
  assert.equal(progState.gapOutputFrames, 0);
  assert.equal(refState.emittedFrames, 1); // only seq0 released so far
  assert.ok(refState.waitTimer);

  // Let the reference reorder wait expire: the two missing spans are filled
  // with silence and the buffered seq3 is released; the program stream untouched.
  await sleep(40);
  await box.drain();
  assert.equal(refState.gapOutputFrames, 2, 'two missing reference packets filled as gaps');
  assert.equal(refState.emittedFrames, 2, 'real reference frames seq0 and seq3 released');
  assert.equal(progState.emittedFrames, 8);
  assert.equal(progState.gapOutputFrames, 0);

  // A genuinely late duplicate/old frame is counted and dropped, never blocking.
  box.ingestPacket(decodeRtp(rtpPacket({ seq: 1, ts: 1004, ssrc: refSsrc, fill: 501 })));
  assert.equal(refState.late, 1);
  assert.equal(progState.emittedFrames, 8);

  // Give UDP taps a moment to arrive at the sink.
  await sleep(50);
  assert.ok(tapsByRoute.L >= 8, `program taps on L: ${tapsByRoute.L}`);
  assert.ok(tapsByRoute.R >= 3, `reference taps (1 real + 2 gap) on R: ${tapsByRoute.R}`);
  assert.ok(box.maps.some(m => m.ssrc === programSsrc && m.outputRoute === 'L'));
  assert.ok(box.maps.some(m => m.ssrc === refSsrc && m.outputRoute === 'R'));
});
