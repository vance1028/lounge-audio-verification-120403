// Capture / calibration-mic agent.
//
// Receives rendered route taps from the candidate box over UDP and simulates
// the zone's calibration receiver:
//   mode 'stereo-separated' (east, boot r4): one synchronous mono WAV track
//       per labeled output (eL / eR), so the two reference signals can be
//       isolated at the same time.
//   mode 'mono' (west, boot c2): a single mixed track; route attribution is
//       only possible through time-separated probes or reusable records.
//
// The physical path is a deterministic sample-domain mix: per-route acoustic
// delay + gain, the current wiring matrix (identity / reversed / crosstalk /
// one-dead), optional neighbor bleed and tiny dither. Outputs are standard
// RIFF PCM16 LE mono WAV files plus a capture JSON carrying frameAt
// uncertainty intervals on the shared bench clock.

import { createSocket } from 'node:dgram';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeTap } from '../core/tap.mjs';
import { writeWav } from '../core/wav.mjs';
import { rms } from '../dsp/correlate.mjs';
import { seededRandom } from '../core/scenario.mjs';

export class CaptureAgent {
  constructor(spec = {}) {
    this.spec = spec;
    this.zoneId = spec.zoneId ?? 'zone';
    this.outputs = spec.outputs ?? ['L', 'R'];
    this.receiver = spec.receiver ?? { id: 'cal', mode: 'mono', boot: null };
    this.timelineSamples = spec.timelineSamples ?? 3200;
    this.originBenchUs = spec.originBenchUs ?? 0;
    this.clockWidthUs = spec.clockWidthUs ?? 20;
    this.acousticDelaySamples = spec.acousticDelaySamples ?? {};
    this.noiseAmp = spec.noiseAmp ?? 1;
    this.artifactDir = spec.artifactDir ?? null;
    this.matrix = spec.matrix ?? buildWiringMatrix(spec);

    this.socket = createSocket('udp4');
    this.boundPort = null;
    this.receivedTaps = 0;
    this.placements = 0;
    this.decodeErrors = 0;
    this.extraMixes = [];
    this.tracks = this._buildTracks();
    this.finalized = false;
    this.evidenceData = null;

    this.socket.on('message', buf => this._onMessage(buf));
    this.socket.on('error', () => {});
  }

  _buildTracks() {
    const ids = this.receiver.mode === 'stereo-separated' ? this.outputs : ['mono'];
    const frameAt = [
      Math.round(this.originBenchUs - this.clockWidthUs / 2),
      Math.round(this.originBenchUs + this.clockWidthUs / 2),
    ];
    return ids.map(id => ({ id, samples: new Int16Array(this.timelineSamples), frameAt }));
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

  /** Add an external mix (e.g. adjacent-zone bleed) at a media coordinate. */
  addExternalMix({ samples, atCoord = 0, into = null, gain = 1, delaySamples = 0 }) {
    this.extraMixes.push({ samples, atCoord: atCoord + delaySamples, into, gain });
  }

  _onMessage(buf) {
    let tap;
    try {
      tap = decodeTap(buf);
    } catch {
      this.decodeErrors++;
      return;
    }
    this.receivedTaps++;
    this._placeTap(tap);
  }

  /** Place a decoded tap into the track buffers (also used by direct tests). */
  _placeTap(tap) {
    // Live runs share one 8 kHz coordinate origin (scenario ms * 8). The tap
    // carries the box render shift; acoustic delay is added per route.
    const coord = (tap.sampleAt >>> 0) + (tap.renderShiftSamples ?? 0);
    const delay = this.acousticDelaySamples[tap.route] ?? 2;
    const base = coord + delay;
    const mix = this.matrix[tap.route] ?? this._fallbackMatrix(tap.route);
    for (const [trackId, coef] of Object.entries(mix)) {
      const track = this.tracks.find(t => t.id === trackId);
      if (!track || coef === 0) continue;
      for (let i = 0; i < tap.samples.length; i++) {
        const idx = base + i;
        if (idx < 0 || idx >= track.samples.length) continue;
        track.samples[idx] = clampI16(track.samples[idx] + tap.samples[i] * coef);
        this.placements++;
      }
    }
  }

  _fallbackMatrix(route) {
    if (this.receiver.mode === 'mono') return { mono: 1 };
    return { [route]: 1 };
  }

  /**
   * Finalize: apply deterministic dither + external mixes, write WAV files
   * and capture metadata, return the evidence bundle used by the analyzer.
   */
  async finalize() {
    if (this.finalized) return this.evidenceData;
    this.finalized = true;

    // External mixes (neighbor bleed etc.).
    for (const em of this.extraMixes) {
      const targetIds = em.into ?? this.tracks.map(t => t.id);
      for (const tid of targetIds) {
        const track = this.tracks.find(t => t.id === tid);
        if (!track) continue;
        for (let i = 0; i < em.samples.length; i++) {
          const idx = em.atCoord + i;
          if (idx >= 0 && idx < track.samples.length) {
            track.samples[idx] = clampI16(track.samples[idx] + em.samples[i] * em.gain);
          }
        }
      }
    }

    // Deterministic low-level dither so scores are not artificially perfect.
    const rnd = seededRandom(0xc0ffee ^ this.zoneId.length * 97);
    if (this.noiseAmp > 0) {
      for (const tr of this.tracks) {
        for (let i = 0; i < tr.samples.length; i++) {
          tr.samples[i] = clampI16(tr.samples[i] + (rnd() * 2 - 1) * this.noiseAmp);
        }
      }
    }

    const trackMeta = [];
    for (const tr of this.tracks) {
      let wavPath = null;
      const file = `capture-${this.zoneId}-${tr.id}.wav`;
      if (this.artifactDir) {
        wavPath = join(this.artifactDir, file);
        await writeFile(wavPath, writeWav(tr.samples, { sampleRate: 8000 }));
      }
      trackMeta.push({
        id: tr.id,
        file,
        wavPath,
        samples: tr.samples.length,
        rms: Math.round(rms(tr.samples) * 100) / 100,
        frameAt: tr.frameAt,
      });
    }

    const meta = {
      kind: 'capture-session',
      zone: this.zoneId,
      receiver: { id: this.receiver.id, mode: this.receiver.mode, boot: this.receiver.boot ?? null },
      receivedTaps: this.receivedTaps,
      placements: this.placements,
      decodeErrors: this.decodeErrors,
      timelineSamples: this.timelineSamples,
      originBenchUs: this.originBenchUs,
      tracks: trackMeta.map(({ samples, ...m }) => m),
      finalizedAtIso: new Date().toISOString(),
    };
    if (this.artifactDir) {
      await writeFile(join(this.artifactDir, `capture-${this.zoneId}.json`), JSON.stringify(meta, null, 2));
    }

    this.evidenceData = {
      receiver: meta.receiver,
      state: 'complete',
      meta,
      tracks: this.tracks.map(tr => ({ id: tr.id, samples: tr.samples, frameAt: tr.frameAt })),
    };
    return this.evidenceData;
  }

  async close() {
    await new Promise(resolve => this.socket.close(resolve));
  }
}

export function buildWiringMatrix(spec) {
  const outputs = spec.outputs ?? ['L', 'R'];
  const wiring = spec.wiring ?? 'normal';
  const g = spec.crosstalkGain ?? 0.4;
  if (spec.matrix) return spec.matrix;
  if (spec.receiver?.mode === 'mono') {
    const m = {};
    for (const r of outputs) m[r] = { mono: 1 };
    return m;
  }
  const [a, b] = outputs;
  switch (wiring) {
    case 'swapped':
      return { [a]: { [b]: 1 }, [b]: { [a]: 1 } };
    case 'crosstalk':
      return { [a]: { [a]: 1, [b]: g }, [b]: { [b]: 1, [a]: g } };
    case 'single-dead': {
      const dead = spec.deadRoute ?? b;
      const m = {};
      for (const r of outputs) m[r] = r === dead ? {} : { [r]: 1 };
      return m;
    }
    case 'normal':
    default:
      return { [a]: { [a]: 1 }, [b]: { [b]: 1 } };
  }
}

function clampI16(v) {
  const x = Math.round(v);
  if (x > 32767) return 32767;
  if (x < -32768) return -32768;
  return x;
}
