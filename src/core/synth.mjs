// Synthetic audio source library. Everything here is bench-only synthetic
// PCM: the seeded reference clips (assets/*.wav) plus deterministic generated
// markers and a speech-like "cabin announcement" waveform (no real voice).

import { readFile } from 'node:fs/promises';
import { readWavFile } from './wav.mjs';
import { SAMPLE_RATE } from './rtp.mjs';

/** Deterministic PRNG (mulberry32) so scenarios are reproducible. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Load a seeded source asset as Float64/Int16 samples plus provenance. */
export async function loadAssetClip(relPath, { root = null } = {}) {
  const url = root
    ? new URL(relPath.replace(/^\//, ''), root.endsWith('/') ? root : root + '/')
    : new URL('../../' + relPath, import.meta.url);
  const wav = await readWavFile(url);
  return {
    id: relPath.split('/').pop().replace(/\.wav$/, ''),
    path: relPath,
    sampleRate: wav.sampleRate,
    samples: wav.samples, // Int16Array
    source: 'asset',
  };
}

/**
 * Generate a short distinctive marker: a few sinusoidal pips with a known
 * pattern. Used for per-route / per-zone probes so neighboring zones and
 * channels can be told apart even in a mix.
 */
export function makeMarker({ id, freq = 1200, durationMs = 12, seed = 1, pattern = 'pips' } = {}) {
  const n = Math.round((durationMs / 1000) * SAMPLE_RATE);
  const out = new Int16Array(n);
  const rnd = mulberry32(seed);
  const phases = [0, 1.7, 3.1];
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    let env = 0;
    let v = 0;
    if (pattern === 'pips') {
      // three 3ms pips with gaps
      const pip = Math.floor(t / 0.004);
      const within = t % 0.004;
      if (pip < 3 && within < 0.0032) {
        env = Math.sin(Math.PI * within / 0.0032); // raised-cosine pip
        v = Math.sin(2 * Math.PI * freq * t + phases[pip]);
      }
    } else if (pattern === 'chirp') {
      const f0 = freq * 0.6, f1 = freq * 1.6;
      const f = f0 + (f1 - f0) * (i / n);
      const phase = 2 * Math.PI * (f0 * t + 0.5 * (f1 - f0) * t * t / (n / SAMPLE_RATE));
      env = Math.sin(Math.PI * i / n) ** 0.7;
      v = Math.sin(phase);
    } else {
      env = Math.sin(Math.PI * i / n);
      v = Math.sin(2 * Math.PI * freq * t) * 0.8 + Math.sin(2 * Math.PI * freq * 1.5 * t) * 0.2;
    }
    const jitter = 0.94 + rnd() * 0.06;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * env * 9000 * jitter)));
  }
  return { id, samples: out, sampleRate: SAMPLE_RATE, source: 'synthetic-marker', freq, durationMs };
}

/**
 * Generate a speech-like cabin announcement segment: syllable amplitude
 * envelope over harmonic formants with slow pitch drift. It is clearly not
 * real speech and carries a deterministic segment identity via the seed.
 * The returned clip includes a short lead-in silence so onset math is stable.
 */
export function makeAnnouncement({ id, durationMs = 60, seed = 7, leadMs = 4 } = {}) {
  const lead = Math.round((leadMs / 1000) * SAMPLE_RATE);
  const body = Math.round((durationMs / 1000) * SAMPLE_RATE);
  const n = lead + body + 8;
  const out = new Int16Array(n);
  const rnd = mulberry32(seed * 7919 + 13);
  const syllables = 5 + (seed % 4);
  const sylLen = body / syllables;
  const f0base = 130 + (seed % 5) * 12;
  for (let i = 0; i < n; i++) {
    if (i < lead) { out[i] = 0; continue; }
    const j = i - lead;
    const syl = Math.min(syllables - 1, Math.floor(j / sylLen));
    const u = (j % sylLen) / sylLen;
    // syllable envelope: attack + decay, with a couple of intra-syllable bumps
    const env = Math.pow(Math.sin(Math.PI * Math.min(1, u * 1.05)), 0.8) * (0.75 + 0.25 * Math.sin(2 * Math.PI * u * 2));
    const f0 = f0base * (1 + 0.06 * Math.sin(2 * Math.PI * syl / syllables + seed));
    const t = j / SAMPLE_RATE;
    let v = 0;
    // glottal-ish harmonics shaped by two formants
    for (let h = 1; h <= 8; h++) {
      const fh = f0 * h;
      const formant = Math.exp(-((fh - 700 - (seed % 3) * 120) ** 2) / (2 * 220 ** 2))
        + 0.6 * Math.exp(-((fh - 1200 - (seed % 4) * 90) ** 2) / (2 * 300 ** 2));
      v += Math.sin(2 * Math.PI * fh * t + rnd() * 0.0) * (1 / h) * (0.35 + formant);
    }
    v /= 2.6;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * env * 12000)));
  }
  return { id, samples: out, sampleRate: SAMPLE_RATE, source: 'synthetic-announcement', durationMs: (n / SAMPLE_RATE) * 1000 };
}

/** Clip registry used by profiles: seeded assets plus generated clips. */
export async function buildClipLibrary({ assetRoot } = {}) {
  const [chirp, ping] = await Promise.all([
    loadAssetClip('assets/chirp.wav', assetRoot ? { root: assetRoot } : {}),
    loadAssetClip('assets/ping.wav', assetRoot ? { root: assetRoot } : {}),
  ]);
  const lib = new Map();
  lib.set('chirp', chirp);
  lib.set('ping', ping);
  // Distinct route markers per zone (deterministic).
  const markerDefs = [
    ['m-wL', { id: 'm-wL', freq: 980, seed: 11, durationMs: 12, pattern: 'pips' }],
    ['m-wR', { id: 'm-wR', freq: 1420, seed: 23, durationMs: 12, pattern: 'pips' }],
    ['m-eL', { id: 'm-eL', freq: 1060, seed: 37, durationMs: 12, pattern: 'pips' }],
    ['m-eR', { id: 'm-eR', freq: 1560, seed: 51, durationMs: 12, pattern: 'pips' }],
    ['chirp-mark', { id: 'chirp-mark', freq: 1100, seed: 5, durationMs: 10, pattern: 'chirp' }],
  ];
  for (const [key, def] of markerDefs) lib.set(key, makeMarker(def));
  for (const seed of [1, 2, 3]) {
    const a = makeAnnouncement({ id: `ann-${seed}`, seed, durationMs: 70 });
    lib.set(`ann-${seed}`, a);
  }
  return lib;
}

/** Read a raw file as Buffer (used by evidence hashing). */
export async function readBytes(path) {
  return readFile(path);
}
