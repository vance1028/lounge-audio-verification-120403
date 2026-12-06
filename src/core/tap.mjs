// Local output-tap framing between the candidate control box and the capture
// simulator. This is NOT RTP: it carries the box's *rendered* route PCM so
// the capture end can simulate the acoustic path and record WAV evidence.
//
// Fixed 40-byte little-endian header followed by PCM16 little-endian samples:
//   0..1   magic 'LT' (0x4c 0x54)
//   2      version (1)
//   3      header length (40)
//   4..11  route id, ASCII NUL padded (e.g. eL / wR)
//   12..19 boot id, ASCII NUL padded (e.g. b7 / d2)
//   20..23 ssrc u32 LE
//   24..27 sampleAt u32 LE (raw RTP timestamp of the first carried sample)
//   28..29 seq u16 LE
//   30..31 sample count u16 LE
//   32..33 renderShiftSamples u16 LE (box playout + per-route output skew)
//   34..39 reserved (zero)
//   40..   PCM16 LE samples

export const TAP_MAGIC = 0x4c54;
export const TAP_VERSION = 1;
export const TAP_HEADER_LEN = 40;

export class TapError extends Error {}

function writeFixedAscii(buf, off, len, value) {
  const s = String(value ?? '');
  const bytes = Buffer.from(s, 'ascii');
  if (bytes.length > len) throw new TapError(`field "${s}" longer than ${len} bytes`);
  buf.fill(0, off, off + len);
  bytes.copy(buf, off);
}

function readFixedAscii(buf, off, len) {
  return buf.subarray(off, off + len).toString('ascii').replace(/\0+$/, '');
}

export function encodeTap({ route, boot, ssrc, sampleAt, seq, samples, renderShiftSamples = 0 }) {
  if (!Array.isArray(samples) && !(samples instanceof Int16Array)) throw new TapError('samples must be Int16Array/array');
  const n = samples.length;
  if (n > 0xffff) throw new TapError('too many tap samples');
  const buf = Buffer.alloc(TAP_HEADER_LEN + n * 2);
  buf.writeUInt16LE(TAP_MAGIC, 0);
  buf[2] = TAP_VERSION;
  buf[3] = TAP_HEADER_LEN;
  writeFixedAscii(buf, 4, 8, route);
  writeFixedAscii(buf, 12, 8, boot);
  buf.writeUInt32LE(ssrc >>> 0, 20);
  buf.writeUInt32LE(sampleAt >>> 0, 24);
  buf.writeUInt16LE(seq & 0xffff, 28);
  buf.writeUInt16LE(n, 30);
  buf.writeUInt16LE(renderShiftSamples & 0xffff, 32);
  for (let i = 0; i < n; i++) buf.writeInt16LE(samples[i] | 0, TAP_HEADER_LEN + i * 2);
  return buf;
}

export function decodeTap(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) buf = Buffer.from(buf);
  if (buf.length < TAP_HEADER_LEN) throw new TapError('tap packet too short');
  if (buf.readUInt16LE(0) !== TAP_MAGIC) throw new TapError('bad tap magic');
  if (buf[2] !== TAP_VERSION) throw new TapError(`unsupported tap version ${buf[2]}`);
  const n = buf.readUInt16LE(30);
  if (buf.length < TAP_HEADER_LEN + n * 2) throw new TapError('tap payload truncated');
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(TAP_HEADER_LEN + i * 2);
  return {
    route: readFixedAscii(buf, 4, 8),
    boot: readFixedAscii(buf, 12, 8),
    ssrc: buf.readUInt32LE(20),
    sampleAt: buf.readUInt32LE(24),
    seq: buf.readUInt16LE(28),
    renderShiftSamples: buf.readUInt16LE(32),
    samples,
  };
}
