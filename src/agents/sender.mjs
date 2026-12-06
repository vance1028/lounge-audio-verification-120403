// Independent simulated sender. Loads synthetic reference/program clips and
// packetizes them into RTP (PT96 L16 BE, 4 samples/packet) with per-stream
// sequence and timestamp state. Multiple streams (program + L/R references,
// distinct SSRCs) are interleaved on the SAME destination UDP port, matching
// the bench convention that two streams may share a port.

import { createSocket } from 'node:dgram';
import { encodeRtp, SAMPLES_PER_PACKET } from '../core/rtp.mjs';

export class SenderAgent {
  constructor({ host = '127.0.0.1', target = null } = {}) {
    this.host = host;
    this.target = target; // {host,port}
    this.socket = createSocket('udp4');
    this.sent = 0;
    this.sendErrors = 0;
  }

  async start() {
    // Explicit bind so the socket has a stable local endpoint and errors surface.
    await new Promise((resolve, reject) => {
      this.socket.once('listening', resolve);
      this.socket.once('error', reject);
      this.socket.bind(0, this.host);
    });
    return this;
  }

  get address() {
    return { host: this.host, port: this.socket.address().port };
  }

  setTarget(host, port) {
    this.target = { host, port };
  }

  sendBuffer(buf) {
    if (!this.target) throw new Error('sender target not set');
    this.socket.send(buf, this.target.port, this.target.host, err => {
      if (err) this.sendErrors++;
    });
    this.sent++;
  }

  /**
   * Build the ordered send timeline for a planned zone.
   * Returns actions: { atMs, kind:'send', buf, meta } and restart actions are
   * supplied separately by the runtime from profile faults.
   */
  static buildFrames(plan, clips, assignments) {
    const frames = [];
    for (const ev of plan.events) {
      const clip = clips.get(ev.clipId);
      if (!clip) throw new Error(`no clip ${ev.clipId} for event ${ev.id}`);
      const a = assignments[ev.id] ?? {};
      const ssrc = a.ssrc ?? hashSsrc(ev.id);
      const seqBase = a.seqBase ?? 0;
      const firstCoord = Math.round(ev.startMs * 8);
      const tsBase = a.tsBase ?? firstCoord; // raw uint32 first timestamp
      const samples = clip.samples;
      const packets = Math.ceil(samples.length / SAMPLES_PER_PACKET);
      for (let i = 0; i < packets; i++) {
        const chunk = samples.subarray ? samples.subarray(i * SAMPLES_PER_PACKET, Math.min(samples.length, (i + 1) * SAMPLES_PER_PACKET))
          : samples.slice(i * SAMPLES_PER_PACKET, (i + 1) * SAMPLES_PER_PACKET);
        const padded = new Int16Array(SAMPLES_PER_PACKET);
        padded.set(chunk);
        const seq = (seqBase + i) & 0xffff;
        const ts = (tsBase + i * SAMPLES_PER_PACKET) >>> 0;
        const buf = encodeRtp({ seq, ts, ssrc, samples: padded, marker: i === 0 });
        frames.push({
          atMs: ev.startMs + i * (SAMPLES_PER_PACKET / 8), // 0.5 ms per 4 samples
          eventId: ev.id, kind: ev.kind, route: ev.route, group: ev.group,
          ssrc, seq, ts, buf, packetIndex: i, eventOrder: frames.length,
        });
      }
    }
    // Same-media-time packets from interleaved streams are ordered packet i of
    // every event before packet i+1, so two SSRCs interleave on one port.
    frames.sort((a, b) =>
      a.atMs - b.atMs ||
      a.packetIndex - b.packetIndex ||
      a.eventOrder - b.eventOrder
    );
    return frames;
  }

  async close() {
    await new Promise(resolve => this.socket.close(resolve));
  }
}

/** Stable 32-bit SSRC from an event id (bench-only synthetic assignment). */
export function hashSsrc(id) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
