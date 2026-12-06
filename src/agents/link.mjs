// Independent network-link instrument: a real UDP relay between the simulated
// sender and the candidate control box. It applies the bench's network
// conditions -- fixed latency, jitter, seeded loss, deterministic local
// reordering and congestion delay -- as actual datagram scheduling.
//
// The link never inspects audio content; it only reads the RTP header fields
// needed for deterministic impairment keys.

import { createSocket } from 'node:dgram';
import { decodeRtp } from '../core/rtp.mjs';
import { seededRandom } from '../core/scenario.mjs';

export class LinkAgent {
  constructor({ host = '127.0.0.1', port = 0, cfg = {}, scenarioClock = null, log = () => {} } = {}) {
    this.host = host;
    this.cfg = normalizeCfg(cfg);
    if (Array.isArray(this.cfg.dropKeys)) this.cfg.dropKeys = new Set(this.cfg.dropKeys);
    this.clock = scenarioClock;
    this.log = log;
    this.socket = createSocket('udp4');
    this.boundPort = null;
    this.upstream = null; // { host, port } of the box
    this.stats = { received: 0, forwarded: 0, dropped: 0, delayed: 0, reordered: 0, congestionHits: 0 };
    this.rng = seededRandom(this.cfg.seed ?? 20261206);
    this.timers = new Set();
    this.closed = false;
    this.socket.on('message', (buf, rinfo) => this._onFromSender(buf, rinfo));
    this.socket.on('error', err => this.log(`link socket error: ${err.message}`));
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.socket.once('listening', resolve);
      this.socket.once('error', reject);
      this.socket.bind(this.cfg.port ?? this.port ?? 0, this.host);
    });
    this.boundPort = this.socket.address().port;
    return this;
  }

  /** Set the box address that forwarded packets are sent to. */
  setUpstream(host, port) {
    this.upstream = { host, port };
  }

  get address() {
    return { host: this.host, port: this.boundPort };
  }

  _onFromSender(buf) {
    this.stats.received++;
    let hdr = null;
    try { hdr = decodeRtp(buf); } catch { /* non-RTP control? forward raw */ }
    const key = hdr ? `${hdr.ssrc}:${hdr.seq}` : null;

    // Deterministic drop keys (e.g. a chosen middle chunk of a program).
    if (key && this.cfg.dropKeys?.has?.(key)) {
      this.stats.dropped++;
      this.log(`link drop ${key}`);
      return;
    }
    if (this.rng() < this.cfg.lossRate) {
      this.stats.dropped++;
      this.log(`link random-loss ${key}`);
      return;
    }

    let delayMs = this.cfg.delayUs / 1000;
    if (this.cfg.jitterUs > 0) delayMs += (this.rng() * 2 - 1) * (this.cfg.jitterUs / 1000);

    // Congestion window adds delay while the scenario clock is inside it.
    const cong = this.cfg.congestion;
    if (cong && this.clock) {
      const now = this.clock.nowMs();
      if (now >= cong.startMs && now < cong.endMs) {
        delayMs += cong.addedDelayUs / 1000;
        this.stats.congestionHits++;
      }
    }

    // Deterministic local reorder: every third sequence (seq % 3 === 2) gets
    // an extra hold, so arrival order within a batch becomes n, n+2, n+1
    // (the same pattern as the seeded v6 records seqs 22,24,23).
    let reorderHoldMs = 0;
    if (this.cfg.reorder?.enabled && hdr) {
      const rule = this.cfg.reorder.rule ?? 'seq-mod3-late';
      if (rule === 'seq-mod3-late' && hdr.seq % 3 === 2) {
        reorderHoldMs = this.cfg.reorder.windowMs ?? 6;
        this.stats.reordered++;
      }
    }

    const totalMs = Math.max(0, delayMs + reorderHoldMs) * (this.clock?.timeScale ?? 1);
    if (totalMs > 0.05) this.stats.delayed++;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.closed || !this.upstream) return;
      this.socket.send(buf, this.upstream.port, this.upstream.host, err => {
        if (err) this.log(`link forward error: ${err.message}`);
        else this.stats.forwarded++;
      });
    }, totalMs);
    this.timers.add(timer);
    if (totalMs > 0) timer.unref?.();
  }

  /** Wait until all scheduled forwards have left the link. */
  async drain({ timeoutMs = 4000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (this.timers.size > 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5));
    }
  }

  async close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    await new Promise(resolve => this.socket.close(resolve));
  }
}

function normalizeCfg(cfg) {
  return {
    port: 0,
    delayUs: 0,
    jitterUs: 0,
    lossRate: 0,
    seed: 20261206,
    dropKeys: null,
    reorder: { enabled: false, windowMs: 6 },
    congestion: null,
    ...cfg,
  };
}
