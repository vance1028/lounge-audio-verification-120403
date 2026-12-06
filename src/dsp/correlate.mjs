// Sample-domain matching for synthetic reference clips.
//
// The bench signals are tiny (tens to a few hundred samples at 8 kHz), so
// direct normalized cross-correlation is fast enough and exact; no native
// dependencies. Every match carries its lag convention explicitly:
//
//   lag k means source sample i aligns with target sample (i + k),
//   i.e. source[0] -> target[k]. A positive lag is a later arrival.

export const MATCH_STRONG = 0.78; // accepted unique verification match
export const MATCH_WEAK = 0.45; // above noise but not signable alone
export const PEAK_MARGIN = 0.12; // best vs next distinct peak
export const PEAK_EXCLUSION = 3; // samples treated as the same peak neighborhood

export function toFloat(x) {
  if (x instanceof Float64Array) return x;
  if (x instanceof Int16Array || x instanceof Int32Array) return Float64Array.from(x);
  return Float64Array.from(x);
}

function mean(x) {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i];
  return x.length ? s / x.length : 0;
}

/**
 * Normalized cross-correlation of source against target over all feasible
 * lags. Returns array of { lag, score } sorted by lag.
 */
export function crossCorrelate(sourceIn, targetIn) {
  const a = toFloat(sourceIn);
  const b = toFloat(targetIn);
  const ma = mean(a);
  const mb = mean(b);
  const ac = new Float64Array(a.length);
  const bc = new Float64Array(b.length);
  let na = 0;
  for (let i = 0; i < a.length; i++) { ac[i] = a[i] - ma; na += ac[i] * ac[i]; }
  let nbAll = 0;
  for (let j = 0; j < b.length; j++) { bc[j] = b[j] - mb; nbAll += bc[j] * bc[j]; }
  const out = [];
  const minK = -(a.length - 1);
  const maxK = b.length - 1;
  for (let k = minK; k <= maxK; k++) {
    let cov = 0;
    let nb = 0;
    const i0 = Math.max(0, -k);
    const i1 = Math.min(a.length, b.length - k);
    for (let i = i0; i < i1; i++) {
      const j = i + k;
      cov += ac[i] * bc[j];
      nb += bc[j] * bc[j];
    }
    const denom = Math.sqrt(na * nb);
    out.push({ lag: k, score: denom > 1e-9 ? cov / denom : 0 });
  }
  return out;
}

/** Local maxima above `minScore`, excluding neighbors within `radius`. */
export function findPeaks(corr, { minScore = 0.2, radius = PEAK_EXCLUSION } = {}) {
  const candidates = [];
  for (let i = 1; i < corr.length - 1; i++) {
    if (corr[i].score < minScore) continue;
    if (corr[i].score > corr[i - 1].score && corr[i].score >= corr[i + 1].score) {
      candidates.push({ ...corr[i] });
    }
  }
  candidates.sort((p, q) => q.score - p.score);
  const kept = [];
  for (const p of candidates) {
    if (kept.some(q => Math.abs(q.lag - p.lag) <= radius)) continue;
    kept.push(p);
  }
  return kept;
}

/**
 * Best match with least-squares gain estimate over the aligned overlap and a
 * list of competing peaks. `unique` means one dominant peak that clears both
 * the strong threshold and the margin over the next distinct peak.
 */
export function bestMatch(source, target, opts = {}) {
  const corr = crossCorrelate(source, target);
  const best = corr.reduce((m, c) => (c.score > m.score ? c : m), corr[0]);
  const peaks = findPeaks(corr, { minScore: opts.peakMin ?? 0.25 });
  const top = peaks[0] ?? best;
  const competitors = peaks.slice(1, 6);
  const second = competitors[0]?.score ?? 0;
  const score = top.score;
  const margin = score - second;

  // Least-squares amplitude gain of source explaining target at this lag.
  const a = toFloat(source);
  const b = toFloat(target);
  const k = top.lag;
  let xy = 0, xx = 0;
  const i0 = Math.max(0, -k);
  const i1 = Math.min(a.length, b.length - k);
  for (let i = i0; i < i1; i++) {
    xy += a[i] * b[i + k];
    xx += a[i] * a[i];
  }
  const gain = xx > 0 ? xy / xx : 0;

  const strong = score >= (opts.strong ?? MATCH_STRONG);
  const unique = strong && margin >= (opts.margin ?? PEAK_MARGIN);
  return {
    lag: top.lag,
    score,
    gain,
    strong,
    unique,
    margin,
    secondScore: second,
    peaks: peaks.map(p => ({ lag: p.lag, score: p.score })),
    verdict: unique ? 'unique' : strong ? 'dominant-but-competing' : score >= MATCH_WEAK ? 'weak' : 'none',
  };
}

/**
 * Explain a mix as a sum of known sources at chosen lags and estimate each
 * coefficient by non-negative-ish least squares (normal equations, small N).
 * Used to quantify crosstalk/leakage coefficients in a capture track.
 */
export function explainMix(track, sources, lagBySource) {
  const y = toFloat(track);
  const n = y.length;
  const cols = sources.map((s, idx) => {
    const a = toFloat(s);
    const k = lagBySource[idx] ?? 0;
    const col = new Float64Array(n);
    for (let i = 0; i < a.length; i++) {
      const j = i + k;
      if (j >= 0 && j < n) col[j] = a[i];
    }
    return col;
  });
  const m = cols.length;
  // Normal equations A^T A x = A^T y
  const ATA = Array.from({ length: m }, () => new Float64Array(m));
  const ATy = new Float64Array(m);
  for (let c = 0; c < m; c++) {
    for (let r = 0; r < n; r++) {
      ATy[c] += cols[c][r] * y[r];
      for (let d = 0; d < m; d++) ATA[c][d] += cols[c][r] * cols[d][r];
    }
  }
  const coef = solveLinear(ATA, ATy);
  let residual = 0, energy = 0;
  for (let r = 0; r < n; r++) {
    let hat = 0;
    for (let c = 0; c < m; c++) hat += coef[c] * cols[c][r];
    const e = y[r] - hat;
    residual += e * e;
    energy += y[r] * y[r];
  }
  return {
    coefficients: coef.map(v => Math.round(v * 1000) / 1000),
    residualRatio: energy > 0 ? Math.sqrt(residual / energy) : 0,
  };
}

/** Tiny Gaussian elimination for m <= 8 systems. */
function solveLinear(A, b) {
  const m = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < m; col++) {
    let piv = col;
    for (let r = col + 1; r < m; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return new Array(m).fill(0);
    [M[col], M[piv]] = [M[piv], M[col]];
    const pv = M[col][col];
    for (let j = col; j <= m; j++) M[col][j] /= pv;
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let j = col; j <= m; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map(row => row[m]);
}

/** RMS level of a sample array (for evidence/level checks). */
export function rms(x) {
  const a = toFloat(x);
  if (!a.length) return 0;
  let s = 0;
  for (const v of a) s += v * v;
  return Math.sqrt(s / a.length);
}

/**
 * Segment-level coverage of `source` inside `target` at a known alignment
 * lag. Splits the source into fixed chunks and reports chunks where the
 * aligned target carries no corresponding energy (a missing/hole segment even
 * when the whole-clip correlation still looks decent).
 */
export function analyzeCoverage(source, target, lag, { chunk = 8, energyRatio = 0.18 } = {}) {
  const a = toFloat(source);
  const b = toFloat(target);
  const chunks = [];
  const missing = [];
  let covered = 0;
  for (let i0 = 0; i0 < a.length; i0 += chunk) {
    const i1 = Math.min(a.length, i0 + chunk);
    let eA = 0, eB = 0, n = 0;
    for (let i = i0; i < i1; i++) {
      eA += a[i] * a[i];
      const j = i + lag;
      if (j >= 0 && j < b.length) { eB += b[j] * b[j]; n++; }
    }
    const rA = Math.sqrt(eA / Math.max(1, i1 - i0));
    const rB = Math.sqrt(eB / Math.max(1, n || 1));
    const isMissing = rA > 200 && rB < rA * energyRatio;
    chunks.push({ startSample: i0, endSample: i1, sourceRms: Math.round(rA), targetRms: Math.round(rB), missing: isMissing });
    if (isMissing) missing.push({ startSample: i0, endSample: i1 });
    else covered++;
  }
  return {
    chunk,
    totalChunks: chunks.length,
    coveredChunks: covered,
    coverage: chunks.length ? covered / chunks.length : 0,
    missingChunks: missing,
    chunks,
  };
}
