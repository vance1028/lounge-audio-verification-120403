// Bench reference clock and uncertainty intervals.
//
// protocol.md: capture.frameAt and the control box clock maps both reference
// the same bench reference clock, expressed as uncertainty intervals in
// microseconds. A single exact timestamp would overstate what a synthetic
// bench can prove; every timing fact therefore carries [lo, hi].

export const US_PER_SAMPLE_8K = 125;

/** A closed-ish half-open uncertainty interval [lo, hi] in bench microseconds. */
export function interval(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
    throw new Error(`bad interval [${lo}, ${hi}]`);
  }
  return [lo, hi];
}

export const iLo = iv => iv[0];
export const iHi = iv => iv[1];
export const iMid = iv => (iv[0] + iv[1]) / 2;
export const iWidth = iv => iv[1] - iv[0];

export function addIntervals(a, b) {
  return [a[0] + b[0], a[1] + b[1]];
}

/**
 * Conservative interval for tA - tB: minimum uses A.lo - B.hi,
 * maximum uses A.hi - B.lo.
 */
export function subtractIntervals(a, b) {
  return [a[0] - b[1], a[1] - b[0]];
}

/** Shift an interval by a signed sample offset at 8 kHz (125 us/sample). */
export function shiftBySamples(iv, samples) {
  const d = samples * US_PER_SAMPLE_8K;
  return [iv[0] + d, iv[1] + d];
}

export function intervalsOverlap(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

export function intervalContains(iv, x) {
  return iv[0] <= x && x <= iv[1];
}

/** True when the whole interval fits inside [-tol, tol]. */
export function intervalWithin(iv, tolUs) {
  return iv[0] >= -tolUs && iv[1] <= tolUs;
}

/** Merge overlapping/adjacent intervals; keep disjoint ones separate. */
export function mergeIntervals(ivs) {
  const sorted = ivs.map(i => [...i]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push([...iv]);
  }
  return out;
}

/**
 * Monotonic bench clock. In live runs it is anchored to process hrtime but
 * read through this object so agents never call Date/performance directly
 * (keeps evidence reproducible and tests deterministic).
 */
export class BenchClock {
  constructor({ nowUs = null } = {}) {
    this.epochUs = 0;
    this._now = nowUs ?? (() => Number(process.hrtime.bigint() / 1000n));
  }

  /** Current bench time in microseconds since an arbitrary anchor. */
  nowUs() {
    return this._now();
  }

  /** Interval around a measurement with symmetric (or given) uncertainty. */
  around(centerUs, widthUs = 0) {
    const w = Math.max(0, widthUs) / 2;
    return [Math.round(centerUs - w), Math.round(centerUs + w)];
  }
}

/**
 * Maps the shared 8 kHz media sample timeline to bench microseconds.
 *
 * media sample `s` (unwrapped, may be negative relative to session origin)
 * corresponds to bench time `originBenchUs + s * 125`.
 *
 * The mapping itself is exact arithmetic; uncertainty comes from the reported
 * intervals (clock maps / frameAt), not from the rate conversion.
 */
export class MediaClock {
  constructor({ originBenchUs = 0, rateUsPerSample = US_PER_SAMPLE_8K } = {}) {
    this.originBenchUs = originBenchUs;
    this.rate = rateUsPerSample;
  }

  sampleToBenchUs(sample) {
    return this.originBenchUs + sample * this.rate;
  }

  /** Interval for a sample position given a timing uncertainty width. */
  sampleInterval(sample, widthUs = 0) {
    const c = this.sampleToBenchUs(sample);
    return [Math.round(c - widthUs / 2), Math.round(c + widthUs / 2)];
  }

  benchToSample(benchUs) {
    return (benchUs - this.originBenchUs) / this.rate;
  }
}

/**
 * A clock-map report exactly as agreed in protocol.md:
 *   { kind:'clock-map', boot, ssrc, sampleAt, elapsedUsec:[lo,hi],
 *     outputRoute, sentAtUs? }
 * `sampleAt` is the raw uint32 RTP timestamp of the anchored sample;
 * `elapsedUsec` is the bench-clock interval at which that sample left the
 * named output route.
 */
export function makeClockMap({ boot, ssrc, sampleAt, elapsedUsec, outputRoute, sentAtUs = null }) {
  return {
    kind: 'clock-map',
    boot,
    ssrc: ssrc >>> 0,
    sampleAt: sampleAt >>> 0,
    elapsedUsec: interval(elapsedUsec[0], elapsedUsec[1]),
    outputRoute,
    ...(sentAtUs !== null ? { sentAtUs } : {}),
  };
}

/**
 * Resolve a raw wrapped clock-map sampleAt against an unwrapped media
 * timeline anchor. We pick the representation nearest to `referenceSample`
 * (an unwrapped sample number) so wrap-around maps (b7 sampleAt=0xFFFFFFF8)
 * align with records at ts 0xFFFFFF98/9C.
 */
export function resolveMapSample(map, referenceSample) {
  const raw = map.sampleAt >>> 0;
  const ref = Math.round(referenceSample);
  // Candidate unwrapped values congruent to raw mod 2^32.
  const base = ref - (((ref - raw) % 0x100000000) + 0x100000000) % 0x100000000;
  let best = base;
  for (const cand of [base - 0x100000000, base, base + 0x100000000]) {
    if (Math.abs(cand - ref) < Math.abs(best - ref)) best = cand;
  }
  return best;
}
