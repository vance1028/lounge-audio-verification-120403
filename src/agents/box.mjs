// Candidate control box agent.
//
// Two device generations share the RTP input path but differ in observability:
//   kind 'rtp-map'     (new, e.g. BX8 boots b7/b8): receives RTP with seq +
//                      timestamp, reorders per stream, renders to output routes
//                      and reports {boot,ssrc,sampleAt,elapsedUsec,outputRoute}
//                      clock maps to a separate UDP port.
//   kind 'legacy-offset' (old, e.g. BX5 boot d2): no clock-map protocol; it
//                      writes a sampling log with the local origin (start
//                      event + local sample number) per route. Sequence numbers
//                      are reused after a restart, which is why state is keyed
//                      by (boot, ssrc).
//
// Independence guarantee inside the bench: each (boot, ssrc) stream has its
// own reassembly pump. A reordered or late reference frame only delays its
// own stream; the accepted program stream is released on its own timeline and
// is never blocked by reference traffic interleaved on the same UDP port.

import { createSocket } from 'node:dgram';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeRtp, SeqTracker, SAMPLES_PER_PACKET } from '../core/rtp.mjs';
import { encodeTap } from '../core/tap.mjs';
import { makeClockMap } from '../core/clock.mjs';

const SLEEP = ms => new Promise(r => setTimeout(r, ms));

export class BoxAgent {
  constructor(spec = {}) {
    this.spec = spec;
    this.zoneId = spec.zoneId ?? 'zone';
    this.outputs = spec.outputs ?? ['L', 'R'];
    this.kind = spec.kind ?? 'rtp-map';
    this.boot = spec.boot ?? 'b7';
    this.mapWidthUs = spec.mapWidthUs ?? 4;
    this.playoutDelaySamples = spec.playoutDelaySamples ?? 16;
    this.routeSkewSamples = spec.routeSkewSamples ?? {};
    this.ssrcRoutes = spec.ssrcRoutes ?? {};
    this.originBenchUs = spec.originBenchUs ?? 0;
    this.timeScale = spec.timeScale ?? 1;
    this.reorderWaitMs = spec.reorderWaitMs ?? 18;
    this.artifactDir = spec.artifactDir ?? null;
    this.mapTarget = spec.mapTarget ?? null; // {host,port}
    this.tapTarget = spec.tapTarget ?? null; // {host,port}

    this.socket = createSocket('udp4');
    this.boundPort = null;
    this.streams = new Map(); // `${boot}:${ssrc}` -> state
    this.maps = [];
    this.events = [];
    this.rtpRecords = [];
    this.legacyRecords = [];
    this.stats = { packets: 0, decodeErrors: 0, tapsSent: 0, mapsSent: 0, lateFrames: 0, gapOutputFrames: 0, restarts: 0 };
    this.timers = new Set();
    this.senderDone = false;
    this.closed = false;

    this.rtpLogPath = this.artifactDir ? join(this.artifactDir, `rtp-${this.zoneId}.jsonl`) : null;
    this.legacyLogPath = this.artifactDir ? join(this.artifactDir, `legacy-samples-${this.zoneId}.jsonl`) : null;

    this.socket.on('message', buf => this.handleBuffer(buf));
    this.socket.on('error', err => this.events.push({ type: 'socket-error', message: err.message }));
  }

  async start() {
    if (this.artifactDir) await mkdir(this.artifactDir, { recursive: true });
    await new Promise((resolve, reject) => {
      this.socket.once('listening', resolve);
      this.socket.once('error', reject);
      this.socket.bind(0, '127.0.0.1');
    });
    this.boundPort = this.socket.address().port;
    return this;
  }

  get address() {
    return { host: '127.0.0.1', port: this.boundPort };
  }

  setTapTarget(host, port) { this.tapTarget = { host, port }; }
  setMapTarget(host, port) { this.mapTarget = { host, port }; }

  /** Simulate a device restart: new boot epoch, sequence reuse allowed. */
  handleRestart(newBoot) {
    const from = this.boot;
    this.boot = newBoot;
    this.stats.restarts++;
    const ev = { type: 'restart', from, to: newBoot, atUs: Number(process.hrtime.bigint() / 1000n) };
    this.events.push(ev);
    if (this.kind === 'legacy-offset') this._legacyAppend({ type: 'device-restart', boot: newBoot, from });
    return ev;
  }

  markSenderDone() { this.senderDone = true; }

  handleBuffer(buf) {
    let pkt;
    try {
      pkt = decodeRtp(buf);
    } catch (err) {
      this.stats.decodeErrors++;
      this.events.push({ type: 'decode-error', message: err.message });
      return;
    }
    this.ingestPacket(pkt);
  }

  /** Direct entry used by unit tests and by the UDP path. */
  ingestPacket(pkt) {
    this.stats.packets++;
    const key = `${this.boot}:${pkt.ssrc}`;
    let state = this.streams.get(key);
    if (!state) {
      const routes = this.ssrcRoutes[pkt.ssrc] ?? [this.outputs[0]];
      state = {
        key, boot: this.boot, ssrc: pkt.ssrc, routes,
        tracker: new SeqTracker({ frameSamples: SAMPLES_PER_PACKET }),
        frames: new Map(),
        nextTs: null,
        firstRawTs: pkt.ts,
        firstUnwrappedTs: pkt.ts,
        waitTimer: null,
        waitHeadTs: null,
        anchorRoutes: new Set(),
        originRoutes: new Set(),
        localSample: new Map(routes.map(r => [r, 0])),
        emittedFrames: 0,
        late: 0,
        gapOutputFrames: 0,
      };
      this.streams.set(key, state);
      this.events.push({ type: 'stream-open', boot: this.boot, ssrc: pkt.ssrc, routes });
    }
    const res = state.tracker.observe(pkt);
    this.rtpRecords.push({ boot: this.boot, ssrc: pkt.ssrc, seq: pkt.seq, ts: pkt.ts, marker: pkt.marker });
    if (this.rtpLogPath) void appendFile(this.rtpLogPath, JSON.stringify({ boot: this.boot, ssrc: pkt.ssrc, seq: pkt.seq, ts: pkt.ts }) + '\n').catch(() => {});

    if (state.nextTs !== null && res.unwrappedTs < state.nextTs) {
      // Late frame: its playout slot already passed; never block output.
      state.late++;
      this.stats.lateFrames++;
      this.events.push({ type: 'late-frame', boot: this.boot, ssrc: pkt.ssrc, seq: pkt.seq, ts: pkt.ts, at: state.nextTs });
      return;
    }
    state.frames.set(res.unwrappedTs, { pkt, samples: pkt.samples });
    if (state.nextTs === null) {
      state.nextTs = res.unwrappedTs;
      state.firstUnwrappedTs = res.unwrappedTs;
    }
    this._pump(state);
  }

  _pump(state) {
    let guard = 0;
    while (guard++ < 100000) {
      const frame = state.frames.get(state.nextTs);
      if (!frame) {
        this._armWait(state);
        return;
      }
      state.frames.delete(state.nextTs);
      this._emitFrame(state, frame);
      state.nextTs += SAMPLES_PER_PACKET;
    }
  }

  _armWait(state) {
    // Give EVERY distinct missing head its own full reorder window. A single
    // shared timer would be anchored to the first hole of a burst; as the pump
    // advances through contiguous frames to later holes, those later heads
    // would inherit an almost-expired deadline and get silence-filled just
    // before their reordered packet arrives.
    if (state.waitTimer && state.waitHeadTs === state.nextTs) return;
    if (state.waitTimer) {
      clearTimeout(state.waitTimer);
      this.timers.delete(state.waitTimer);
      state.waitTimer = null;
    }
    const waitMs = Math.max(1, this.reorderWaitMs * this.timeScale);
    const headTs = state.nextTs;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      state.waitTimer = null;
      if (this.closed) return;
      this._onWaitElapsed(state);
    }, waitMs);
    timer.unref?.();
    state.waitTimer = timer;
    state.waitHeadTs = headTs;
    this.timers.add(timer);
  }

  _onWaitElapsed(state) {
    const future = [...state.frames.keys()].filter(t => t > state.nextTs).sort((a, b) => a - b);
    if (future.length === 0) {
      // No recoverable frame; if the sender finished this stream, settle.
      if (this.senderDone) this.events.push({ type: 'stream-settle', boot: state.boot, ssrc: state.ssrc, emittedFrames: state.emittedFrames, late: state.late });
      return;
    }
    const nextAvail = future[0];
    // Fill the missing span with silence gap frames so the output timeline
    // keeps its beat instead of stalling.
    while (state.nextTs < nextAvail) {
      this._emitGap(state, state.nextTs);
      state.nextTs += SAMPLES_PER_PACKET;
    }
    this._pump(state);
  }

  _renderShift(route) {
    return this.playoutDelaySamples + (this.routeSkewSamples[route] ?? 0);
  }

  _emitFrame(state, frame) {
    const { pkt, samples } = frame;
    state.emittedFrames++;
    for (const route of state.routes) {
      const shift = this._renderShift(route);
      this._sendTap(route, state.ssrc, pkt.ts, pkt.seq, samples, shift);

      if (this.kind === 'rtp-map' && !state.anchorRoutes.has(route)) {
        state.anchorRoutes.add(route);
        const center = this.originBenchUs + (state.firstUnwrappedTs + shift) * 125;
        const w = this.mapWidthUs;
        const map = makeClockMap({
          boot: state.boot,
          ssrc: state.ssrc,
          sampleAt: state.firstRawTs,
          elapsedUsec: [Math.round(center - w / 2), Math.round(center + w / 2)],
          outputRoute: route,
        });
        this.maps.push(map);
        this.stats.mapsSent++;
        if (this.mapTarget) {
          const payload = Buffer.from(JSON.stringify(map));
          this.socket.send(payload, this.mapTarget.port, this.mapTarget.host);
        }
        this.events.push({ type: 'clock-map', boot: state.boot, ssrc: state.ssrc, route, sampleAt: map.sampleAt, elapsedUsec: map.elapsedUsec });
      }

      if (this.kind === 'legacy-offset' && !state.originRoutes.has(route)) {
        state.originRoutes.add(route);
        const rec = { type: 'origin', boot: state.boot, route, ssrc: state.ssrc, localSample: 0, sampleAt: state.firstRawTs };
        this.legacyRecords.push(rec);
        this._legacyAppend(rec);
      }
      if (this.kind === 'legacy-offset') {
        const localSample = state.localSample.get(route) ?? 0;
        const rec = { type: 'sample', boot: state.boot, route, ssrc: state.ssrc, seq: pkt.seq, sampleAt: pkt.ts, localSample };
        this.legacyRecords.push(rec);
        this._legacyAppend(rec);
        state.localSample.set(route, localSample + samples.length);
      }
    }
  }

  _emitGap(state, unwrappedTs) {
    state.gapOutputFrames++;
    this.stats.gapOutputFrames++;
    const zeros = new Int16Array(SAMPLES_PER_PACKET);
    for (const route of state.routes) {
      this._sendTap(route, state.ssrc, unwrappedTs >>> 0, 0, zeros, this._renderShift(route));
    }
    this.events.push({ type: 'output-gap', boot: state.boot, ssrc: state.ssrc, atUnwrappedTs: unwrappedTs });
  }

  _sendTap(route, ssrc, sampleAt, seq, samples, renderShift) {
    if (!this.tapTarget) return;
    const tap = encodeTap({ route, boot: this.boot, ssrc, sampleAt, seq, samples, renderShiftSamples: renderShift });
    this.socket.send(tap, this.tapTarget.port, this.tapTarget.host, err => {
      if (!err) this.stats.tapsSent++;
    });
  }

  _legacyAppend(rec) {
    if (this.legacyLogPath) void appendFile(this.legacyLogPath, JSON.stringify(rec) + '\n').catch(() => {});
  }

  /** Wait for reassembly timers to drain (bounded; never hangs the round). */
  async drain({ timeoutMs = 2500 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (this.timers.size > 0 && Date.now() < deadline) await SLEEP(5);
    // Give any final timer callback a tick to settle.
    await SLEEP(Math.min(40, Math.max(1, this.reorderWaitMs * this.timeScale + 2)));
  }

  evidence() {
    return {
      kind: this.kind,
      boot: this.boot,
      maps: this.maps,
      events: this.events,
      stats: { ...this.stats },
      legacyRecords: this.legacyRecords,
      legacyLogPath: this.legacyLogPath,
      rtpLogPath: this.rtpLogPath,
      streams: [...this.streams.values()].map(s => ({
        key: s.key, boot: s.boot, ssrc: s.ssrc, routes: s.routes,
        tracker: s.tracker.summary(),
        emittedFrames: s.emittedFrames, late: s.late, gapOutputFrames: s.gapOutputFrames,
      })),
    };
  }

  async close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    await new Promise(resolve => this.socket.close(resolve));
  }
}
