// The duty-desk "next query" answer. After a late capture, a receiver swap or
// a later inspection, the desk asks one question:
//   which exact channel is involved, what clock range can be trusted, which
//   test clips / raw witnesses can be reused, and what genuinely has to be
//   re-captured?
//
// This module is read-only over the evidence store + manifest + desk state.

import { zoneById, radiatorForZone } from './topology.mjs';

export async function latestPhaseForZone(store, zoneId) {
  const rounds = await store.listRounds();
  for (const summary of rounds) {
    const report = await store.getRound(summary.id);
    if (!report) continue;
    const phase = (report.phases ?? []).find(p => p.zone === zoneId);
    if (phase) return { report, phase };
  }
  return null;
}

export async function buildNextQuery(store, manifest, state, opts = {}) {
  const zoneId = opts.zone ?? manifest.zones[0]?.id;
  const zone = zoneById(manifest, zoneId);
  const radiator = radiatorForZone(manifest, zoneId);
  const currentReceiver = opts.receiverId ?? state?.receivers?.[zoneId] ?? zone.calMic.boot;
  const currentWiring = state?.wiring?.[zoneId] ?? 'normal';
  const found = await latestPhaseForZone(store, zoneId);
  const phase = found?.phase ?? null;
  const report = found?.report ?? null;

  const witnesses = await store.listWitnesses({ zone: zoneId });
  const globalWitnesses = await store.listWitnesses({ zone: '*' });
  const seenWid = new Set();
  const allWitnesses = [...witnesses, ...globalWitnesses].filter(w => {
    if (seenWid.has(w.id)) return false;
    seenWid.add(w.id);
    return true;
  });

  // ---- exact channel status -------------------------------------------------
  const channels = zone.outputs.map(routeId => {
    const matchEntry = phase?.matches?.find(m => m.intendedRoute === routeId);
    const diag = phase?.pairDiagnosis ?? null;
    let status = 'unverified';
    let detail = '尚无该通道的实收证据';
    if (phase) {
      const evReceiver = phase.capture?.receiver?.id ?? phase.capture?.receiver?.boot ?? null;
      if (phase.capture?.state === 'late') {
        status = 'capture-late';
        detail = '回采记录迟到，分析尚未定稿';
      } else if (evReceiver && currentReceiver && evReceiver !== currentReceiver) {
        status = 'stale-receiver';
        detail = `最近证据由接收机 ${evReceiver} 采集，当前值班台接收机为 ${currentReceiver}`;
      } else if (diag?.category === 'swapped') {
        status = 'mislabelled';
        detail = '两路映射与标签相反（接反），需改线后重新验证';
      } else if (diag?.category === 'crosstalk') {
        status = 'crosstalk';
        detail = '该通道与另一路存在显著串音';
      } else if (diag?.category === 'single-side') {
        const missingRoute = diag.missingRoute ?? null;
        if (missingRoute === routeId) {
          status = 'no-evidence';
          detail = '该侧没有可核实的唯一匹配（单侧可核实）';
        } else {
          status = 'verified-partial';
          detail = '本侧有唯一实收匹配，但对侧缺失，整对不能签合格';
        }
      } else if (diag?.category === 'ambiguous') {
        status = 'ambiguous';
        detail = '叠加/多匹配导致不能唯一签验';
      } else if (diag?.category === 'gap') {
        status = 'gap';
        detail = '存在帧缺口或播报段未送达';
      } else if (diag?.category === 'clock-insufficient') {
        status = 'clock-limited';
        detail = '音频映射可判，但缺少一致时间参考，不能给出唯一合格结论';
      } else if (diag?.category === 'pass' || diag?.category === 'pass-reused') {
        status = 'verified';
        detail = diag.category === 'pass-reused'
          ? '本轮新鲜回采与可复用原始见证一致'
          : '有唯一强匹配且时钟一致';
      } else if (diag?.category === 'timing-deviation') {
        status = 'timing-deviation';
        detail = '共同时间下两路偏差超出容差';
      }
      if (matchEntry) {
        const best = bestTrackOf(matchEntry);
        if (best) detail += `；最佳匹配 track=${best.trackId} lag=${best.lag} r=${Number(best.score).toFixed(3)}`;
      }
    }
    return { channel: routeId, label: `${zoneId} 区输出 ${routeId}`, status, detail, lastRoundId: report?.id ?? null };
  });

  if (opts.channel) {
    const wanted = channels.find(c => c.channel === opts.channel);
    if (!wanted) throw new Error(`zone ${zoneId} has no channel ${opts.channel}`);
  }

  // ---- clock trustworthy range --------------------------------------------
  const clockTrust = buildClockTrust(phase, radiator, allWitnesses);

  // ---- reusable test clips / witnesses ------------------------------------
  const clips = opts.clips ? [...opts.clips.values()] : [];
  const reusableClips = clips.map(c => {
    const coverList = w => w.coversClips ?? w.coverClips ?? [];
    const w = allWitnesses.find(w => coverList(w).includes(c.id) && w.facts?.best);
    return {
      clipId: c.id,
      source: c.source ?? 'library',
      path: c.path ?? null,
      durationMs: c.samples ? Math.round((c.samples.length / 8000) * 10000) / 10 : c.durationMs ?? null,
      cleanWitness: w ? { witnessId: w.id, lag: w.facts.best.lag, score: w.facts.best.score } : null,
      reusable: true,
    };
  });
  // Seed manifest source->capture links are always reusable reference pairs.
  for (const s of manifest.sources ?? []) {
    if (!reusableClips.some(c => c.clipId === s.id)) {
      const w = allWitnesses.find(w => w.id === `seed-audio-${s.id}`);
      reusableClips.push({
        clipId: s.id,
        source: 'asset',
        path: s.file,
        capturePath: s.capture,
        cleanWitness: w?.facts?.best ? { witnessId: w.id, lag: w.facts.best.lag, score: w.facts.best.score } : null,
        reusable: true,
      });
    }
  }

  const reusableWitnesses = allWitnesses
    .filter(w => w.reusable !== false)
    .map(w => ({ id: w.id, kind: w.kind, title: w.title, zone: w.zone, path: w.path, sha256: w.sha256 ?? null, tags: w.tags ?? [], facts: w.facts ?? null }));

  // ---- what genuinely needs re-capture ------------------------------------
  const recaptureNeeded = [];
  const push = item => recaptureNeeded.push({ id: `rc-${recaptureNeeded.length + 1}`, ...item });

  if (phase?.capture?.state === 'late' || phase?.status === 'awaiting-capture') {
    push({
      scope: 'capture', zone: zoneId,
      reason: '回采迟到或尚未入库，分析不能定稿',
      action: '将回采 WAV + 侧车元数据投入 inbox 并执行 ingest，或重新回采',
    });
  }

  const evReceiver = phase?.capture?.receiver?.id ?? phase?.capture?.receiver?.boot ?? null;
  if (phase && evReceiver && currentReceiver && evReceiver !== currentReceiver) {
    for (const ch of channels) {
      push({
        scope: 'capture', zone: zoneId, channel: ch.channel,
        reason: `接收机更换：最近证据来自 ${evReceiver}，当前为 ${currentReceiver}（${zone.calMic.mode}）`,
        action: `用 ${currentReceiver} 对 ${ch.channel} 重新发送并回采参考片段`,
      });
    }
  }

  const diag = phase?.pairDiagnosis;
  if (diag) {
    if (diag.category === 'single-side' && diag.missingRoute) {
      push({
        scope: 'channel', zone: zoneId, channel: diag.missingRoute,
        reason: '该侧无唯一实收匹配（帧链完整但回采侧不可核实）',
        action: '检查该输出接线/辐射器后，对该通道做一次独立逐路参考探针',
      });
    }
    if (diag.category === 'ambiguous') {
      push({
        scope: 'capture', zone: zoneId,
        reason: diag.reason ?? '同一快照内多个有效匹配或信号叠加',
        action: zone.calMic.mode === 'mono'
          ? '改为逐路、分时的独立参考探针（或启用 stereo-separated 接收机）'
          : '增大参考间隔或更换可隔离双信号的回采端后重采',
      });
    }
    if (diag.category === 'gap') {
      for (const g of diag.gaps ?? []) {
        push({
          scope: 'segment', zone: zoneId, channel: g.route ?? null,
          segmentId: g.segmentId ?? null,
          reason: `帧缺口/未送达：${g.detail ?? JSON.stringify(g)}`,
          action: '重发并回采该播报段，直到实收匹配完整；传输回执不能替代',
        });
      }
    }
    if (diag.category === 'clock-insufficient' || !clockTrust.commonTimeUsable) {
      for (const ep of clockTrust.epochs) {
        if (ep.trust !== 'trusted') {
          push({
            scope: 'clock', zone: zoneId, boot: ep.boot,
            reason: `时钟参考不可用：boot=${ep.boot} 区间宽 ${ep.widthUs}us / ${ep.note ?? '缺少一致映射'}`,
            action: '由新版控制盒在当前 boot 重发 clock-map，并与回采 frameAt 对齐后再做共同时间判定',
          });
        }
      }
    }
    if (diag.category === 'swapped') {
      push({ scope: 'wiring', zone: zoneId, reason: '左右接反已由实收证据定位', action: '按标签更正接线后，用同一组双路参考重跑一轮验收' });
    }
    if (diag.category === 'crosstalk') {
      push({ scope: 'wiring', zone: zoneId, reason: '双路串音超过可接受阈值', action: '检查走线/隔离与串音系数，整改后重采双路参考' });
    }
    if (diag.category === 'timing-deviation') {
      push({ scope: 'timing', zone: zoneId, reason: `共同时间偏差 ${JSON.stringify(diag.deviation?.intervalUs)}us 超出容差`, action: '检查链路延迟/盒端输出偏移并重新对时' });
    }
  }

  // Restart epoch change without a matching current map.
  const currentBoxBoot = state?.boxBoots?.[zoneId] ?? radiator?.boot ?? null;
  if (currentBoxBoot && phase?.clock?.basis === 'rtp-map') {
    const boots = new Set((phase.clock.maps ?? []).map(m => m.boot));
    if (!boots.has(currentBoxBoot)) {
      push({ scope: 'clock', zone: zoneId, boot: currentBoxBoot, reason: `当前控制盒 boot=${currentBoxBoot} 没有对应的 clock-map（最近证据 epoch=${[...boots].join(',') || '无'}）`, action: '重启后序号已重用，必须按新 boot 重新建立时钟映射' });
    }
  }

  const recommendedNext = buildRecommendation({ zoneId, currentWiring, currentReceiver, channels, clockTrust, recaptureNeeded, diag });

  return {
    generatedAt: new Date().toISOString(),
    zone: zoneId,
    zoneTitle: `${zoneId} 服务区`,
    currentWiring,
    currentReceiver,
    receiverMode: zone.calMic.mode,
    radiator: radiator ? { id: radiator.id, mode: radiator.mode, boot: radiator.boot } : null,
    lastRoundId: report?.id ?? null,
    channels,
    clockTrust,
    reusableClips,
    reusableWitnesses: reusableWitnesses.map(w => ({ id: w.id, kind: w.kind, title: w.title })),
    recaptureNeeded,
    recommendedNext,
    verdictHint: diag ? { category: diag.category, deliverable: !!diag.deliverable, summary: diag.summary ?? null } : null,
  };
}

function bestTrackOf(matchEntry) {
  const tracks = matchEntry.tracks ?? {};
  let best = null;
  for (const [trackId, m] of Object.entries(tracks)) {
    if (!best || (m.score ?? 0) > (best.score ?? 0)) best = { trackId, ...m };
  }
  return best;
}

function buildClockTrust(phase, radiator, witnesses) {
  if (!phase) {
    return { basis: 'none', commonTimeUsable: false, epochs: [], note: '尚无轮次证据' };
  }
  const clock = phase.clock ?? {};
  const epochs = (clock.epochs ?? []).map(e => ({ ...e }));
  // Enrich with seed clock-map witnesses for this zone's radiator boots.
  for (const w of witnesses) {
    if (w.kind === 'clock-map' && w.facts?.map) {
      const m = w.facts.map;
      if (!epochs.some(e => e.boot === m.boot)) {
        epochs.push({
          boot: m.boot,
          source: 'seed-clock-map',
          sampleAt: m.sampleAt,
          intervalUs: m.elapsedUsec,
          widthUs: m.elapsedUsec[1] - m.elapsedUsec[0],
          trust: (m.elapsedUsec[1] - m.elapsedUsec[0]) <= 50 ? 'trusted' : 'wide',
        });
      }
    }
  }
  const basis = clock.basis ?? (radiator?.mode === 'rtp-map' ? 'rtp-map' : 'legacy-log');
  const trustedEpochs = epochs.filter(e => e.trust === 'trusted');
  const commonTimeUsable = basis === 'rtp-map' && trustedEpochs.length >= 1 && (clock.gate?.passed ?? true);
  return {
    basis,
    epochs,
    commonTimeUsable,
    deviationIntervalUs: phase.pairDiagnosis?.deviation?.intervalUs ?? null,
    note: clock.note ?? null,
  };
}

function buildRecommendation({ zoneId, currentWiring, channels, recaptureNeeded, diag }) {
  const actions = [];
  if (currentWiring !== 'normal') actions.push(`值班台当前连线状态为 ${currentWiring}，先按标签整改/确认接线再开轮`);
  const needRecap = recaptureNeeded.length > 0;
  if (!needRecap && (diag?.category === 'pass' || diag?.category === 'pass-reused')) {
    actions.push(`${zoneId} 区证据完整且可交付；可将本轮报告作为交付回执（含实收证据引用）`);
  } else {
    const scopes = [...new Set(recaptureNeeded.map(r => r.scope))];
    actions.push(`按清单处理 ${recaptureNeeded.length} 项：${scopes.join('、')}`);
    actions.push('开一轮新检查时先开放本区，参考片段按窗口分时/分组安排，程序播报节拍保持不动');
  }
  return actions;
}
