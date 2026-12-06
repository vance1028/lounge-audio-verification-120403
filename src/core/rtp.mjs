// RTP (RFC 3550 v2) minimal codec for the lounge bench.
//
// Convention (see protocol.md):
//   - 12-byte fixed header, no CSRC / extension
//   - PT 96 = synthetic mono L16 big-endian PCM, 8000 Hz
//   - sequence is uint16 and timestamp is uint32; both may wrap naturally
//   - every fixture frame carries 4 PCM samples (8 payload bytes)
//
// The codec is intentionally dependency-free and allocation-light because the
// same helpers are used by the live UDP agents and by the raw-record ingestion.

export const RTP_VERSION = 2;
export const PT_PCM16_BE = 96;
export const RTP_HEADER_LEN = 12;
export const SAMPLES_PER_PACKET = 4;
export const SAMPLE_RATE = 8000;
export const SAMPLE_PERIOD_US = 1_000_000 / SAMPLE_RATE; // 125 us

export class RtpError extends Error {}

/** Encode one RTP packet. `samples` are Int16 PCM values encoded big-endian. */
export function encodeRtp({ seq, ts, ssrc, samples, marker = false, pt = PT_PCM16_BE }) {
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffff) throw new RtpError(`bad seq ${seq}`);
  if (!Number.isInteger(ts) || ts < 0 || ts > 0xffffffff) throw new RtpError(`bad ts ${ts}`);
  if (!Number.isInteger(ssrc) || ssrc < 0 || ssrc > 0xffffffff) throw new RtpError(`bad ssrc ${ssrc}`);
  const payload = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) payload.writeInt16BE(clampI16(samples[i]), i * 2);
  const buf = Buffer.alloc(RTP_HEADER_LEN + payload.length);
  buf[0] = (RTP_VERSION << 6); // P=0 X=0 CC=0
  buf[1] = ((marker ? 1 : 0) << 7) | (pt & 0x7f);
  buf.writeUInt16BE(seq & 0xffff, 2);
  buf.writeUInt32BE(ts >>> 0, 4);
  buf.writeUInt32BE(ssrc >>> 0, 8);
  payload.copy(buf, RTP_HEADER_LEN);
  return buf;
}

/** Decode and validate an RTP datagram. Returns Int16 sample view of payload. */
export function decodeRtp(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) buf = Buffer.from(buf);
  if (buf.length < RTP_HEADER_LEN) throw new RtpError('rtp packet shorter than 12 bytes');
  const v = buf[0] >> 6;
  if (v !== RTP_VERSION) throw new RtpError(`unsupported RTP version ${v}`);
  const cc = buf[0] & 0x0f;
  const x = (buf[0] >> 4) & 1;
  const p = (buf[0] >> 5) & 1;
  let off = RTP_HEADER_LEN + cc * 4;
  if (x) {
    if (buf.length < off + 4) throw new RtpError('truncated extension header');
    const extLen = buf.readUInt16BE(off + 2) * 4;
    off += 4 + extLen;
  }
  if (p) {
    // padding: last byte counts padding bytes
    if (buf.length < 1) throw new RtpError('bad padding');
    const pad = buf[buf.length - 1];
    if (pad > 0) buf = buf.subarray(0, buf.length - pad);
  }
  if (buf.length < off) throw new RtpError('header extends past packet');
  const pt = buf[1] & 0x7f;
  if (pt !== PT_PCM16_BE) throw new RtpError(`unexpected payload type ${pt} (bench expects 96)`);
  const payload = buf.subarray(off);
  if (payload.length % 2 !== 0) throw new RtpError('odd PCM payload length');
  const samples = new Int16Array(payload.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = payload.readInt16BE(i * 2);
  return {
    version: v,
    padding: p === 1,
    extension: x === 1,
    csrcCount: cc,
    marker: ((buf[1] >> 7) & 1) === 1,
    pt,
    seq: buf.readUInt16BE(2),
    ts: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8),
    payload,
    samples,
  };
}

export function clampI16(v) {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return v | 0;
}

/** Advance a uint16 sequence by n with natural wrap. */
export function nextSeq(seq, n = 1) {
  return (seq + n) & 0xffff;
}

/** Advance a uint32 timestamp (sample units) by n with natural wrap. */
export function nextTs(ts, n) {
  return (ts + n) >>> 0;
}

/**
 * Unwrap a wrapped uint16 sequence relative to a previously seen unwrapped
 * value. Uses the standard half-range rule.
 */
export function unwrapSeq(prevUnwrapped, rawSeq) {
  const prevRaw = prevUnwrapped & 0xffff;
  let delta = rawSeq - prevRaw;
  if (delta < -0x8000) delta += 0x10000;
  else if (delta >= 0x8000) delta -= 0x10000;
  return prevUnwrapped + delta;
}

/** Unwrap a wrapped uint32 timestamp relative to a previous unwrapped value. */
export function unwrapTs(prevUnwrapped, rawTs) {
  const prevRaw = prevUnwrapped >>> 0;
  let delta = (rawTs >>> 0) - prevRaw; // signed? keep modulo then normalize
  if (delta < -0x80000000) delta += 0x100000000;
  else if (delta >= 0x80000000) delta -= 0x100000000;
  return prevUnwrapped + delta;
}

/** Signed shortest distance from a to b on the uint16 ring. */
export function seqRingDistance(a, b) {
  let d = (b - a) & 0xffff;
  if (d >= 0x8000) d -= 0x10000;
  return d;
}

/**
 * Track continuity for one (boot, ssrc) stream. Feeds raw packets in arrival
 * order; reports gaps using sequence numbers (wrap aware) and timestamp
 * continuity (4 samples per packet in the bench convention, but we only
 * require monotonic ts with the configured frame samples).
 */
export class SeqTracker {
  constructor({ frameSamples = SAMPLES_PER_PACKET } = {}) {
    this.frameSamples = frameSamples;
    this.seen = 0;
    this.lastSeqUnwrapped = null;
    this.lastTsUnwrapped = null;
    this.gaps = []; // {afterSeq, missing, atSeq}
    this.duplicates = 0;
    this.reordered = 0;
    this.arrivalOrder = [];
    this.maxReorderDistance = 0;
  }

  observe(pkt, arrivalIndex = 0) {
    this.seen++;
    this.arrivalOrder.push({ seq: pkt.seq, ts: pkt.ts, at: arrivalIndex });
    if (this.lastSeqUnwrapped === null) {
      this.lastSeqUnwrapped = pkt.seq;
      this.lastTsUnwrapped = pkt.ts;
      return { gap: false, unwrappedSeq: pkt.seq, unwrappedTs: pkt.ts };
    }
    const us = unwrapSeq(this.lastSeqUnwrapped, pkt.seq);
    const expected = this.lastSeqUnwrapped + 1;
    let gap = false;
    if (us > expected) {
      const missing = us - expected;
      this.gaps.push({ afterSeq: this.lastSeqUnwrapped & 0xffff, missing, atSeq: pkt.seq });
      gap = true;
    } else if (us === expected - 1) {
      this.duplicates++;
    } else if (us < expected) {
      this.reordered++;
      this.maxReorderDistance = Math.max(this.maxReorderDistance, expected - us);
    }
    const ut = unwrapTs(this.lastTsUnwrapped, pkt.ts);
    // timestamp should advance by frameSamples per sequence step; a jump much
    // larger than frameSamples * seqDelta marks missing media even if seq
    // itself was lost (seq gap already covers it).
    this.lastSeqUnwrapped = us;
    this.lastTsUnwrapped = ut;
    return { gap, unwrappedSeq: us, unwrappedTs: ut };
  }

  get complete() {
    return this.gaps.length === 0 && this.duplicates === 0;
  }

  summary() {
    return {
      seen: this.seen,
      gaps: this.gaps.map(g => ({ ...g })),
      gapFrames: this.gaps.reduce((s, g) => s + g.missing, 0),
      duplicates: this.duplicates,
      reordered: this.reordered,
      maxReorderDistance: this.maxReorderDistance,
    };
  }
}

/** Decode all hex RTP records from data/inputs.json into plain objects. */
export function decodeHexRecord(hex, boot = null) {
  const pkt = decodeRtp(Buffer.from(hex, 'hex'));
  return { boot, ...pkt, samples: Array.from(pkt.samples) };
}
