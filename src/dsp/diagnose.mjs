// Zone pair diagnosis: turn received evidence into the engineering verdict the
// duty desk needs.
//
// Distinguishes, for one L/R output pair:
//   pass               unique strong matches, correct mapping, clock consistent,
//                      timing within tolerance, no gaps, program actually received
//   pass-reused        mapping certified by a valid pre-change raw witness for
//                      an unaffected zone + fresh route-isolated corroboration
//   swapped            L/R mapping is reversed (strong unique cross matches)
//   crosstalk          both sources present on both channels with leakage coefs
//   single-side        exactly one side has a verifiable unique match
//   ambiguous          frame-independent multiple valid matches / mono overlay
//   gap                sequence/media gaps or an accepted segment not received
//   timing-deviation   mapping correct but common-time L/R skew exceeds tol
//   clock-insufficient no consistent time reference -> no unique qualified result
//   inconclusive-receiver
//                      mono receiver cannot spatially assign the pair and no
//                      valid reuse witness covers it
//
// A transport receipt (sender accepted / box ack) can never raise deliverable:
// every verdict here is grounded in capture audio matches and clock records.

import { bestMatch, explainMix, analyzeCoverage, MATCH_STRONG } from './correlate.mjs';
import { subtractIntervals, intervalWithin, iWidth } from '../core/clock.mjs';

export const TIMING_TOLERANCE_US = 500; // 4 samples at 8 kHz
export const CLOCK_MAX_WIDTH_US = 250; // report interval wider than this is not a firm common reference
export const CROSSTALK_COEF = 0.16; // joint-mix coefficient indicating audible leakage
export const CROSSTALK_RATIO = 0.12; // leakage relative to primary coefficient
export const MATCH_SCORE_FOR_PRESENCE = 0.6;

export function diagnoseZone(bundle) {
  const {
    zone,
    zoneOutputs = [],
    receiverMode = 'mono',
    receiverId = null,
    plan,
    clips,
    tracks = [],
    maps = [],
    streamReports = [],
    reuseCoverage = [],
  } = bundle;

  const findings = [];
  const actions = [];
  const referenceEvents = (plan?.events ?? []).filter(e => e.kind === 'reference');
  const programEvents = (plan?.events ?? []).filter(e => e.kind === 'program');

  // ---- 1) transport continuity (frame gaps / reused seq across boots) ------
  const transportGaps = [];
  for (const s of streamReports) {
    const t = s.tracker ?? {};
    if ((t.gapFrames ?? 0) > 0 || (t.gaps?.length ?? 0) > 0) {
      transportGaps.push({
        streamId: s.streamId ?? null,
        eventId: s.eventId ?? null,
        boot: s.boot ?? null,
        ssrc: s.ssrc ?? null,
        route: s.routes?.[0] ?? s.route ?? null,
        gapFrames: t.gapFrames ?? 0,
        gaps: t.gaps ?? [],
        detail: `序列缺口 ${t.gapFrames} 帧（${(t.gaps ?? []).map(g => `seq${g.afterSeq}+${g.missing}`).join(', ')}）`,
      });
      findings.push({ code: 'RTP_GAP', severity: 'critical', message: `${s.eventId ?? s.streamId}: ${transportGaps.at(-1).detail}`, evidence: t.gaps });
    }
  }

  // ---- 2) reference marker x capture track match matrix -------------------
  const matches = [];
  const markerResults = new Map(); // eventId -> {event, byTrack:{trackId: match}}
  for (const ev of referenceEvents) {
    const clip = clips.get(ev.clipId);
    if (!clip) throw new Error(`missing clip ${ev.clipId}`);
    const byTrack = {};
    for (const tr of tracks) {
      const m = bestMatch(clip.samples, tr.samples);
      byTrack[tr.id] = m;
      matches.push({
        markerId: ev.id, clipId: ev.clipId, intendedRoute: ev.route, group: ev.group,
        startMs: ev.startMs, trackId: tr.id,
        lag: m.lag, score: round(m.score), gain: round(m.gain, 4), unique: m.unique,
        verdict: m.verdict, margin: round(m.margin), secondScore: round(m.secondScore),
        peaks: m.peaks.slice(0, 4).map(p => ({ lag: p.lag, score: round(p.score) })),
      });
    }
    markerResults.set(ev.id, { event: ev, clip, byTrack });
  }

  // ---- 3) program segment actual reception ---------------------------------
  const programChecks = [];
  for (const ev of programEvents) {
    const clip = clips.get(ev.clipId);
    const perTrack = [];
    for (const tr of tracks) {
      const m = bestMatch(clip.samples, tr.samples, { strong: 0.7 });
      perTrack.push({ trackId: tr.id, lag: m.lag, score: round(m.score), gain: round(m.gain, 4), unique: m.unique, verdict: m.verdict });
    }
    const best = perTrack.reduce((a, b) => (b.score > a.score ? b : a), perTrack[0]);
    const bestTrack = tracks.find(t => t.id === best?.trackId);
    const coverage = bestTrack && best ? analyzeCoverage(clip.samples, bestTrack.samples, best.lag) : null;
    const delivered = !!best && best.score >= MATCH_SCORE_FOR_PRESENCE && (coverage?.coverage ?? 0) >= 0.85;
    programChecks.push({ eventId: ev.id, clipId: ev.clipId, startMs: ev.startMs, endMs: ev.endMs, perTrack, best, delivered, coverage: coverage ? { coverage: round(coverage.coverage, 3), missingChunks: coverage.missingChunks } : null });
    if (!delivered) {
      const hole = coverage?.missingChunks?.length ? `，缺失样本段 ${JSON.stringify(coverage.missingChunks.slice(0, 6))}` : '';
      findings.push({
        code: 'PROGRAM_NOT_RECEIVED', severity: 'critical',
        message: `已受理播报段 ${ev.id}（${ev.clipId}）在所有回采通道均无完整实收证据（最佳 r=${best ? round(best.score) : 'n/a'}，覆盖 ${coverage ? round(coverage.coverage, 2) : 'n/a'}）${hole}；传输回执不等于送达`,
        evidence: { best, coverage: coverage ? { coverage: round(coverage.coverage, 3), missingChunks: coverage.missingChunks } : null },
      });
      actions.push(`重发并回采播报段 ${ev.id}，确认该段实送到区域`);
    } else if (coverage && coverage.missingChunks.length > 0) {
      findings.push({
        code: 'PROGRAM_PARTIAL_HOLE', severity: 'major',
        message: `播报段 ${ev.id} 整体可匹配但存在 ${coverage.missingChunks.length} 个缺失块（${JSON.stringify(coverage.missingChunks.slice(0, 4))}）`,
        evidence: coverage.missingChunks,
      });
    }
  }

  // ---- 4) clock trust / common-time deviation ------------------------------
  const clock = buildClockAssessment({ maps, tracks, markerResults, referenceEvents, receiverMode });
  const deviation = estimatePairDeviation({ markerResults, tracks, maps, referenceEvents, clock });

  // ---- 5) wiring / isolation classification -------------------------------
  const pair = classifyPair({
    zone, zoneOutputs, receiverMode, receiverId,
    referenceEvents, markerResults, tracks, maps,
    transportGaps, programChecks, clock, deviation, reuseCoverage, findings, actions,
  });

  const programOk = programChecks.every(p => p.delivered);
  const evidenceGate = {
    realCapture: tracks.length > 0 && matches.length > 0,
    transportReceiptsOnly: false,
    note: '结论仅基于回采音频匹配与时钟记录；sender/box 回执只证明传输被受理',
  };

  // Final category assembly. `classification` is the audio/wiring reading; the
  // gates decide whether it may be issued as a unique qualified result.
  let category = pair.classification;
  const clockPass = clock.commonTimeUsable && clock.maxWidthUs <= CLOCK_MAX_WIDTH_US;
  if (category === 'normal') {
    if (deviation && !deviation.withinTolerance) {
      category = 'timing-deviation';
      findings.push({ code: 'TIMING_SKEW', severity: 'major', message: `共同时间下两路偏差区间 ${JSON.stringify(deviation.intervalUs)}us 超出 ±${TIMING_TOLERANCE_US}us`, evidence: deviation });
      actions.push('排查链路延迟不对称或盒端左右输出偏移，重新对时后复测');
    } else if (pair.reuseGranted) {
      // Unaffected zone: a valid pre-change raw witness proves the pair mapping
      // and fresh route-isolated probes corroborate current audio delivery.
      category = 'pass-reused';
    } else if (receiverMode === 'mono') {
      category = 'inconclusive-receiver';
      findings.push({ code: 'MONO_NO_SPATIAL_ISOLATION', severity: 'major', message: '单通道回采只能证明片段到达，不能在同一快照中指认 L/R 归属；且无有效复用见证' });
      actions.push('改用逐路独立探针+盒端采样日志，或更换 stereo-separated 回采端；亦可复用未受换盒影响区域的合格原始记录');
    } else if (!clockPass) {
      category = 'clock-insufficient';
      findings.push({ code: 'NO_CONSISTENT_CLOCK', severity: 'critical', message: `时钟参考不一致或不确定区间过宽（最大 ${clock.maxWidthUs}us），不能给出唯一合格结果`, evidence: clock.epochs });
      actions.push('在当前 boot 重新取得 clock-map 与 capture frameAt 对齐后再判定共同时间偏差');
    } else {
      category = 'pass';
    }
  }

  const deliverable = category === 'pass' || category === 'pass-reused';
  if (!programOk && (category === 'pass' || category === 'pass-reused')) category = 'gap';

  const summary = buildSummary(category, { zone, receiverMode, deviation, pair });

  return {
    zone,
    category,
    classification: pair.classification,
    deliverable,
    summary,
    findings,
    actions: dedupe(actions),
    matches: [...markerResults.entries()].map(([id, r]) => ({
      markerId: id,
      clipId: r.event.clipId,
      intendedRoute: r.event.route,
      group: r.event.group ?? null,
      startMs: r.event.startMs,
      tracks: Object.fromEntries(Object.entries(r.byTrack).map(([trackId, m]) => [trackId, {
        lag: m.lag, score: round(m.score), gain: round(m.gain, 4), unique: m.unique,
        verdict: m.verdict, margin: round(m.margin), secondScore: round(m.secondScore),
      }])),
    })),
    mapping: pair.mapping ?? null,
    mixMatrix: pair.mixMatrix ?? null,
    missingRoute: pair.missingRoute ?? null,
    ambiguousReasons: pair.ambiguousReasons ?? [],
    deviation,
    clockGate: { passed: clockPass, commonTimeUsable: clock.commonTimeUsable, maxWidthUs: clock.maxWidthUs },
    clock,
    gaps: transportGaps,
    programChecks,
    evidenceGate,
    reuse: reuseCoverage.map(r => ({ witnessId: r.witnessId, valid: !!r.valid, reason: r.reason ?? null, coversRoutes: r.coversRoutes ?? null, granted: pair.reuseGranted && !!r.valid })),
  };
}

function buildClockAssessment({ maps, tracks, receiverMode }) {
  const epochs = [];
  const byBoot = new Map();
  for (const m of maps) {
    if (!byBoot.has(m.boot)) byBoot.set(m.boot, []);
    byBoot.get(m.boot).push(m);
  }
  for (const [boot, ms] of byBoot) {
    const widths = ms.map(m => iWidth(m.elapsedUsec));
    const interval = [
      Math.min(...ms.map(m => m.elapsedUsec[0])),
      Math.max(...ms.map(m => m.elapsedUsec[1])),
    ];
    epochs.push({
      boot,
      source: 'clock-map',
      mapCount: ms.length,
      sampleAtRange: [Math.min(...ms.map(m => m.sampleAt)), Math.max(...ms.map(m => m.sampleAt))],
      intervalUs: interval,
      widthUs: Math.max(...widths),
      trust: Math.max(...widths) <= 50 ? 'trusted' : Math.max(...widths) <= CLOCK_MAX_WIDTH_US ? 'wide' : 'untrusted',
      routes: [...new Set(ms.map(m => m.outputRoute))],
    });
  }
  for (const tr of tracks) {
    if (tr.frameAt) {
      epochs.push({
        boot: `capture:${tr.id}`,
        source: 'capture-frameAt',
        intervalUs: tr.frameAt,
        widthUs: iWidth(tr.frameAt),
        trust: iWidth(tr.frameAt) <= CLOCK_MAX_WIDTH_US ? 'trusted' : 'wide',
        trackId: tr.id,
      });
    }
  }
  const mapEpochs = epochs.filter(e => e.source === 'clock-map');
  const basis = maps.length ? 'rtp-map' : 'legacy-log';
  const maxWidthUs = epochs.reduce((m, e) => Math.max(m, e.widthUs), 0);
  // Common-time comparison of the pair needs clock maps from one box epoch.
  const commonTimeUsable = basis === 'rtp-map'
    && mapEpochs.length >= 1
    && mapEpochs.some(e => e.trust !== 'untrusted')
    && tracks.some(t => t.frameAt);
  return { basis, epochs, maxWidthUs, commonTimeUsable, mapCount: maps.length, note: maps.length ? null : '老设备无网络时钟映射，仅有采样日志本机起点' };
}

function estimatePairDeviation({ markerResults, tracks, maps, referenceEvents, clock }) {
  // Prefer the two simultaneous group markers on stereo-separated tracks;
  // fall back to route-sequential probes corrected by their schedule offsets.
  const refByRoute = new Map();
  for (const ev of referenceEvents) refByRoute.set(ev.route, ev);

  const routeMarkers = [...markerResults.entries()].map(([id, r]) => ({ id, ...r }));
  if (routeMarkers.length < 2) return null;

  // Capture-lag based estimate (sample units), schedule-corrected.
  const lagEstimates = [];
  for (const { event, byTrack } of routeMarkers) {
    // choose the track with the highest correlation score; for stereo that is
    // the physically nearest channel.
    const entries = Object.entries(byTrack).sort((a, b) => b[1].score - a[1].score);
    const [trackId, m] = entries[0];
    const track = tracks.find(t => t.id === trackId);
    const scheduleCoord = Math.round(event.startMs * 8);
    const pathDelaySamples = m.lag - scheduleCoord; // render shift + acoustic
    // Uncertainty of the sample-0 bench basis (frameAt width); lag arithmetic is
    // exact in sample units.
    const clockWidth = track?.frameAt ? iWidth(track.frameAt) : 0;
    const centerUs = pathDelaySamples * 125;
    const delayIntervalUs = [Math.round(centerUs - clockWidth / 2), Math.round(centerUs + clockWidth / 2)];
    lagEstimates.push({ route: event.route, trackId, lag: m.lag, score: m.score, pathDelaySamples, delayIntervalUs, frameAt: track?.frameAt ?? null });
  }
  // Pair deviation between the two zone outputs (the two configured outputs).
  const byRoute = new Map(lagEstimates.map(e => [e.route, e]));
  const outputs = [...refByRoute.keys()];
  if (outputs.length >= 2) {
    const [rA, rB] = outputs;
    const a = byRoute.get(rA);
    const b = byRoute.get(rB);
    if (a && b) {
      const dSamples = b.pathDelaySamples - a.pathDelaySamples;
      // Conservative common-time deviation of the two real output paths,
      // after removing each probe's scheduled media position.
      const intervalUs = subtractIntervals(b.delayIntervalUs, a.delayIntervalUs);
      const mapIv = mapDeviationInterval(maps, rA, rB, refByRoute);
      return {
        estimateSamples: dSamples,
        estimateUs: dSamples * 125,
        intervalUs,
        mapIntervalUs: mapIv,
        perRoute: lagEstimates,
        withinTolerance: intervalWithin(intervalUs, TIMING_TOLERANCE_US),
      };
    }
  }
  return null;
}

function shiftIv(iv, samples) {
  const d = samples * 125;
  return [iv[0] + d, iv[1] + d];
}

function mapDeviationInterval(maps, routeA, routeB, refByRoute) {
  const ma = maps.find(m => m.outputRoute === routeA);
  const mb = maps.find(m => m.outputRoute === routeB);
  if (!ma || !mb) return null;
  return subtractIntervals(mb.elapsedUsec, ma.elapsedUsec);
}

function classifyPair(ctx) {
  const {
    zoneOutputs, receiverMode, markerResults, tracks, transportGaps,
    programChecks, reuseCoverage, findings, actions,
  } = ctx;

  const result = {
    classification: 'normal',
    mapping: {},
    mixMatrix: null,
    missingRoute: null,
    ambiguousReasons: [],
    reuseGranted: false,
  };

  const markers = [...markerResults.entries()].map(([id, r]) => ({ id, ...r }));
  const stereo = receiverMode === 'stereo-separated' && tracks.length >= 2;
  const mono = receiverMode === 'mono' || tracks.length === 1;

  // Per-marker validity across tracks.
  const markerState = markers.map(m => {
    const trackEntries = Object.entries(m.byTrack).map(([trackId, match]) => ({ trackId, ...match }));
    const bestByScore = [...trackEntries].sort((a, b) => b.score - a.score)[0];
    const bestByGain = [...trackEntries].sort((a, b) => Math.abs(b.gain) - Math.abs(a.gain))[0];
    const anyUnique = trackEntries.some(t => t.unique);
    const competing = trackEntries.filter(t => t.peaks.length >= 2 && t.secondScore >= 0.3 && (t.score - t.secondScore) < 0.12);
    return { m, trackEntries, bestByScore, bestByGain, anyUnique, competing };
  });

  // Build joint mix coefficients per track when we have two known sources.
  // Each marker uses ONE alignment lag derived from its strongest verified
  // match across tracks: a crosstalk/swap copy arrives at the same media
  // position on every track, whereas letting an absent marker pick its own
  // best lag per track could lock onto the unrelated program segment and
  // inflate a fake leakage coefficient.
  const alignedLag = new Map();
  for (const s of markerState) alignedLag.set(s.m.event.id, s.bestByScore.lag);
  const mixMatrix = {};
  if (markers.length >= 2 && tracks.length > 0) {
    const [mA, mB] = markers;
    for (const tr of tracks) {
      const lagA = alignedLag.get(mA.id) ?? mA.byTrack[tr.id]?.lag ?? 0;
      const lagB = alignedLag.get(mB.id) ?? mB.byTrack[tr.id]?.lag ?? 0;
      const explained = explainMix(tr.samples, [mA.clip.samples, mB.clip.samples], [lagA, lagB]);
      mixMatrix[tr.id] = {
        sources: [mA.event.clipId, mB.event.clipId],
        routes: [mA.event.route, mB.event.route],
        lags: [lagA, lagB],
        coefficients: explained.coefficients,
        residualRatio: round(explained.residualRatio, 4),
      };
    }
    result.mixMatrix = mixMatrix;
  }

  // ---- Gap takes precedence: transport loss or program not received -------
  const criticalGap = transportGaps.some(g => g.gapFrames > 0) || programChecks.some(p => !p.delivered);
  if (criticalGap) {
    result.classification = 'gap';
    if (transportGaps.length) {
      result.ambiguousReasons.push(...transportGaps.map(g => g.detail));
    }
    return result;
  }

  // ---- Ambiguous: non-unique peaks / competing matches in the snapshot ----
  const ambiguousMarkers = markerState.filter(s => !s.bestByScore.unique && s.bestByScore.score >= MATCH_SCORE_FOR_PRESENCE);
  if (ambiguousMarkers.length > 0 || (mono && markers.length >= 2 && hasOverlappingMono(markerState, tracks))) {
    result.classification = 'ambiguous';
    for (const s of ambiguousMarkers) {
      result.ambiguousReasons.push(
        `参考 ${s.m.event.id}（${s.m.event.clipId}）在 ${s.bestByScore.trackId} 的最佳 r=${round(s.bestByScore.score)} 且有竞争峰 ` +
        `(${s.bestByScore.peaks.slice(1, 3).map(p => `lag${p.lag}:r${round(p.score)}`).join('、') || '无'})，不能唯一签验`
      );
    }
    if (mono && markers.length >= 2) {
      result.ambiguousReasons.push('单通道快照中两个参考信号叠加，相关峰可由多种来源/错位解释');
    }
    actions.push('安排独立的分时逐路参考机会，或使用可同时隔离两个参考信号的回采端');
    return result;
  }

  // ---- Single-side: one marker unverifiable while chain is complete -------
  const verifiedMarkers = markerState.filter(s => s.anyUnique || s.bestByScore.score >= MATCH_SCORE_FOR_PRESENCE);
  if (verifiedMarkers.length < markers.length && markers.length === 2) {
    const missing = markerState.find(s => !verifiedMarkers.includes(s));
    result.classification = 'single-side';
    result.missingRoute = missing?.m.event.route ?? null;
    findings.push({ code: 'SINGLE_SIDE', severity: 'major', message: `仅 ${verifiedMarkers.map(s => s.m.event.route).join('/')} 一侧可唯一核实，${result.missingRoute} 侧无有效实收匹配` });
    actions.push(`对 ${result.missingRoute} 侧做独立探针并检查该输出接线/辐射器/回采通道`);
    return result;
  }

  // ---- Mono route-sequential probes: presence verified, spatial mapping
  //      only via box origin log + optional reusable baseline ----------------
  if (mono) {
    const allPresent = markerState.every(s => s.bestByScore.score >= MATCH_SCORE_FOR_PRESENCE);
    if (!allPresent) {
      result.classification = 'single-side';
      result.missingRoute = markerState.find(s => s.bestByScore.score < MATCH_SCORE_FOR_PRESENCE)?.m.event.route ?? null;
      return result;
    }
    const validReuse = reuseCoverage.find(r => r.valid && (r.coversRoutes?.length ?? 0) >= 2);
    if (validReuse) {
      result.reuseGranted = true;
      result.classification = 'normal';
      findings.push({ code: 'REUSE_BASELINE', severity: 'info', message: `接线归属由有效原始见证 ${validReuse.witnessId} 证明，本轮逐路探针新鲜佐证片段到达` });
    } else {
      result.classification = 'presence-only';
    }
    result.mapping = buildMapping(markerState, tracks, stereo);
    return result;
  }

  // ---- Stereo-separated: full L/R mapping diagnosis ------------------------
  if (stereo && markers.length >= 2) {
    const [sL, sR] = markerState;
    const routeL = sL.m.event.route;
    const routeR = sR.m.event.route;
    const trackL = routeL; // separated tracks share output labels
    const trackR = routeR;

    // Mix-coefficient based crosstalk assessment.
    const leak = assessLeakage(mixMatrix, routeL, routeR, trackL, trackR);
    if (leak.crosstalk) {
      result.classification = 'crosstalk';
      findings.push({ code: 'CROSSTALK', severity: 'major', message: `双路串音：${leak.detail}`, evidence: mixMatrix });
      actions.push('检查左右走线隔离、共地与串扰路径，整改后重跑双路参考');
      result.mapping = buildMapping(markerState, tracks, stereo);
      return result;
    }

    // Swap: each marker's dominant track is the opposite label.
    const primL = sL.bestByGain.trackId;
    const primR = sR.bestByGain.trackId;
    const byL = sL.m.byTrack;
    const byR = sR.m.byTrack;
    const scoreLOnL = byL[trackL]?.score ?? 0;
    const scoreLOnR = byL[trackR]?.score ?? 0;
    const scoreROnR = byR[trackR]?.score ?? 0;
    const scoreROnL = byR[trackL]?.score ?? 0;
    const swapped = (primL === trackR && primR === trackL)
      || (scoreLOnR > scoreLOnL + 0.05 && scoreROnL > scoreROnR + 0.05);
    if (swapped && sL.bestByScore.unique && sR.bestByScore.unique) {
      result.classification = 'swapped';
      findings.push({
        code: 'WIRING_REVERSED', severity: 'critical',
        message: `左右输出接反：${sL.m.event.clipId}（应到 ${routeL}）主峰在 ${primL}（r=${round(sL.bestByScore.score)}）；` +
          `${sR.m.event.clipId}（应到 ${routeR}）主峰在 ${primR}（r=${round(sR.bestByScore.score)}）`,
        evidence: { scoreLOnL: round(scoreLOnL), scoreLOnR: round(scoreLOnR), scoreROnL: round(scoreROnL), scoreROnR: round(scoreROnR) },
      });
      actions.push('按设备标签更正 L/R 接线，然后用同一组双路参考重跑一轮；更正前不得标记可交付');
      result.mapping = buildMapping(markerState, tracks, stereo);
      return result;
    }

    // Single-side on stereo (one marker lacks a strong match anywhere).
    const weak = markerState.find(s => !s.anyUnique && s.bestByScore.score < MATCH_STRONG);
    if (weak) {
      result.classification = 'single-side';
      result.missingRoute = weak.m.event.route;
      return result;
    }

    result.classification = 'normal';
    result.mapping = buildMapping(markerState, tracks, stereo);
    return result;
  }

  // Fallback: enough evidence for presence but not a pair verdict.
  result.classification = 'ambiguous';
  result.ambiguousReasons.push('回采通道配置不足以形成成对判定');
  return result;
}

function hasOverlappingMono(markerState, tracks) {
  const monoTrack = tracks[0];
  if (!monoTrack) return false;
  // If both markers' best lags are close relative to clip length, the snapshot
  // overlaps them.
  const lags = markerState.map(s => s.bestByScore.lag);
  return Math.abs(lags[0] - lags[1]) < 24;
}

function assessLeakage(mixMatrix, routeL, routeR, trackL, trackR) {
  // mixMatrix[track] = { routes:[routeA,routeB], coefficients:[coefA,coefB] }
  let worst = 0;
  const details = [];
  for (const t of [trackL, trackR]) {
    const mm = mixMatrix[t];
    if (!mm) continue;
    const iL = mm.routes.indexOf(routeL);
    const iR = mm.routes.indexOf(routeR);
    const cL = Math.abs(mm.coefficients[iL] ?? 0);
    const cR = Math.abs(mm.coefficients[iR] ?? 0);
    const own = t === trackL ? cL : cR;
    const leak = t === trackL ? cR : cL;
    const ratio = own > 1e-6 ? leak / own : 0;
    if (leak >= CROSSTALK_COEF && ratio >= CROSSTALK_RATIO) {
      worst = Math.max(worst, leak);
      details.push(`track ${t}: 主系数 ${round(own, 3)}，串入系数 ${round(leak, 3)}（比值 ${round(ratio, 2)}）`);
    }
  }
  return { crosstalk: worst > 0, detail: details.join('；') };
}

function buildMapping(markerState, tracks, stereo) {
  const mapping = {};
  for (const s of markerState) {
    mapping[s.m.event.id] = {
      clipId: s.m.event.clipId,
      intendedRoute: s.m.event.route,
      perTrack: Object.fromEntries(s.trackEntries.map(t => [t.trackId, { lag: t.lag, score: round(t.score), gain: round(t.gain, 4), unique: t.unique }])),
      primaryTrack: s.bestByGain.trackId,
    };
  }
  return mapping;
}

function buildSummary(category, { zone, receiverMode, deviation, pair }) {
  const dev = deviation ? `，共同时间偏差 ${deviation.estimateSamples} 样本（${deviation.estimateUs}us）` : '';
  switch (category) {
    case 'pass': return `${zone} 区左右输出映射正确、双参考唯一实收、时钟一致${dev}，可交付`;
    case 'pass-reused': return `${zone} 区本轮逐路佐证与有效原始见证一致，换盒未影响该区，可交付（复用见证）`;
    case 'swapped': return `${zone} 区左右输出接反，已由双路实收相关峰定位，整改前不可交付`;
    case 'crosstalk': return `${zone} 区双路串音超阈值，需整改隔离后复测`;
    case 'single-side': return `${zone} 区仅单侧可核实（缺 ${pair.missingRoute ?? '?'}），不能给出整对合格结果`;
    case 'ambiguous': return `${zone} 区存在多个有效匹配/叠加，不能唯一签验，需独立参考机会`;
    case 'gap': return `${zone} 区存在帧缺口或播报段未实送，传输回执不能证明送达`;
    case 'timing-deviation': return `${zone} 区接线映射正确但两路共同时间偏差超容差${dev}`;
    case 'clock-insufficient': return `${zone} 区没有一致时间参考，不可给出唯一合格结果`;
    case 'inconclusive-receiver': return `${zone} 区 ${receiverMode} 回采不能隔离左右归属，需分离回采或复用合格记录`;
    default: return `${zone} 区判定为 ${category}`;
  }
}

function round(v, digits = 3) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v;
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

function dedupe(arr) {
  return [...new Set(arr)];
}
