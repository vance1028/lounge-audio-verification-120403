// Minimal RIFF/WAVE PCM16 helpers. Capture artifacts are standard mono
// (or per-track mono) 16-bit little-endian WAV at 8 kHz, matching the
// equipment notes in protocol.md.

import { readFile, writeFile } from 'node:fs/promises';
import { SAMPLE_RATE } from './rtp.mjs';

export class WavError extends Error {}

/**
 * Parse a WAV buffer. Supports PCM format 1, 16-bit, mono or stereo
 * (stereo is accepted for convenience; bench captures are written mono per
 * isolated track).
 */
export function readWav(buf) {
  if (Buffer.isBuffer(buf) === false && buf instanceof Uint8Array) buf = Buffer.from(buf);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new WavError('not a RIFF file');
  }
  if (buf.toString('ascii', 8, 12) !== 'WAVE') throw new WavError('not a WAVE file');
  let off = 12;
  let audioFormat = null;
  let channels = null;
  let sampleRate = null;
  let bitsPerSample = null;
  let dataOffset = -1;
  let dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      dataOffset = body;
      dataLen = size;
      break;
    }
    off = body + size + (size & 1); // chunks are word-aligned
  }
  if (dataOffset < 0) throw new WavError('no data chunk');
  if (audioFormat !== 1) throw new WavError(`unsupported WAV format ${audioFormat} (PCM only)`);
  if (bitsPerSample !== 16) throw new WavError(`unsupported bit depth ${bitsPerSample}`);
  const available = Math.min(dataLen, buf.length - dataOffset);
  const frames = Math.floor(available / (2 * channels));
  const samples = new Int16Array(frames * channels);
  for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOffset + i * 2);
  return { audioFormat, channels, sampleRate, bitsPerSample, samples, dataOffset };
}

export async function readWavFile(path) {
  return readWav(await readFile(path));
}

/** Encode mono Int16 PCM into a standard 44-byte-header WAV buffer. */
export function writeWav(samples, { sampleRate = SAMPLE_RATE } = {}) {
  const n = samples.length;
  const dataSize = n * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(clamp(samples[i]), 44 + i * 2);
  return buf;
}

export async function writeWavFile(path, samples, opts) {
  await writeFile(path, writeWav(samples, opts));
  return path;
}

export function clamp(v) {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return v | 0;
}

/** Rough SHA-free byte length helper for evidence manifests. */
export function pcmDurationMs(sampleCount, sampleRate = SAMPLE_RATE) {
  return (sampleCount / sampleRate) * 1000;
}
