// Bench round runtime.
//
// A round runs one or more zone phases SEQUENTIALLY ("open one zone first,
// then the other"). Each phase wires four independent UDP agents over
// 127.0.0.1: sender -> link impairment relay -> candidate control box ->
// capture, with the box additionally emitting clock-map datagrams to a
// collector on a separate port. All audio is synthetic; no audio device is
// used. The phase ends with the evidence bundle fed to the diagnosis engine.

import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { loadManifest, zoneById, radiatorForZone, REPO_ROOT } from '../domain/topology.mjs';
import { planZone, decisionSummary, msToSamples } from '../domain/schedule.mjs';
import { buildClipLibrary } from '../core/synth.mjs';
import { readWavFile } from '../core/wav.mjs';
import { ScenarioClock, defaultSleep } from '../core/scenario.mjs';
import { SenderAgent } from '../agents/sender.mjs';
import { LinkAgent } from '../agents/link.mjs';
import { BoxAgent } from '../agents/box.mjs';
import { CaptureAgent } from '../agents/capture.mjs';
import { ClockCollector } from '../agents/clock-collector.mjs';
import { diagnoseZone } from '../dsp/diagnose.mjs';
import { buildAssignments, buildDropKeys, buildLinkCfg, resolveWitnessPath } from './prepare.mjs';

export function newRoundId() {
  return `round-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Run a full round.
 * @param {object} profile validated profile
 * @param {object} options { store, manifest, clips, timeScale, roundId, onEvent, lateCapture }
 */
export async function runRound(profile, options = {}) {
  const store = options.store ?? null;
  const manifest = options.manifest ?? await loadManifest();
  const clips = options.clips ?? await buildClipLibrary();
  const timeScale = options.timeScale ?? profile.timeScale ?? 1;
  const roundId = options.roundId ?? newRoundId();
  const emit = options.onEvent ?? (() => {});

  const report = {
    id: roundId,
    createdAt: new Date().toISOString(),
    profileId: profile.id ?? 'custom',
    title: profile.title ?? profile.id ?? '台架检查轮次',
    description: profile.description ?? '',
    status: 'running',
    timeScale,
    zoneOrder: [...(profile.zoneOrder ?? [])],
    phases: [],
    decision: { preservedBeats: [], scheduledReferences: [], reusedWitnesses: [], deferredReferences: [], lines: [] },
    acceptance: { deliverable: false, basis: [] },
  };
  emit({ type: 'round-start', roundId, profileId: report.profileId, zoneOrder: report.zoneOrder });

  try {
    for (let i = 0; i < report.zoneOrder.length; i++) {
      const zoneId = report.zoneOrder[i];
      emit({ type: 'zone-start', zoneId, index: i });
      const phase = await runZonePhase({
        profile, zoneId, phaseIndex: i, manifest, clips, store, roundId, timeScale,
        lateCapture: !!options.lateCapture, emit,
      });
      report.phases.push(phase);
      aggregateDecision(report.decision, phase);
      emit({ type: 'zone-done', zoneId, category: phase.pairDiagnosis?.category ?? 'awaiting', deliverable: phase.pairDiagnosis?.deliverable ?? false });
    }

    const allDone = report.phases.every(p => p.status === 'completed' && p.pairDiagnosis);
    report.status = options.lateCapture && report.phases.some(p => p.status === 'awaiting-capture')
      ? 'awaiting-capture'
      : allDone ? 'completed' : 'partial';
    report.acceptance = computeAcceptance(report);
    emit({ type: 'round-done', roundId, status: report.status, deliverable: report.acceptance.deliverable });
    if (store) await store.saveRound(report);
    return report;
  } catch (err) {
    report.status = 'failed';
    report.error = { message: err.message, stack: err.stack?.split('\n').slice(0, 6).join('\n') };
    emit({ type: 'round-error', message: err.message });
    if (store) await store.saveRound(report);
    throw err;
  }
}

async function runZonePhase(ctx) {
  const { profile, zoneId, phaseIndex, manifest, clips, store, roundId, timeScale, lateCapture, emit } = ctx;
  const zc = profile.zones[zoneId];
  const zone = zoneById(manifest, zoneId);
  const radiator = radiatorForZone(manifest, zoneId);
  const artifactDir = store ? store.roundDir(roundId) : join(REPO_ROOT, 'var', 'bench', 'rounds', roundId);
  await import('node:fs/promises').then(fs => fs.mkdir(artifactDir, { recursive: true }));

  const originBenchUs = Number(process.hrtime.bigint() / 1000n);
  const scenario = new ScenarioClock({ timeScale });

  // Reusable baseline witnesses (validated against zone / boots / labels).
  const reuseCoverage = await resolveReuse(store, zc.reuse ?? [], zone, radiator, manifest);

  const plan = planZone(manifest, zoneId, zc, clips);
  const assignments = buildAssignments(plan, zc, zoneId);
  const frames = SenderAgent.buildFrames(plan, clips, assignments);
  const dropKeys = buildDropKeys(plan, clips, assignments, zc);
  const linkCfg = buildLinkCfg(zc, dropKeys, timeScale);
  const maxEnd = Math.max(...plan.events.map(e => e.endMs), plan.testWindow[1]);
  const timelineSamples = Math.min(9600, msToSamples(maxEnd + 80) + 256);

  const collector = new ClockCollector({ artifactDir, log: m => emit({ type: 'agent-log', agent: 'collector', message: m }) });
  const capture = new CaptureAgent({
    zoneId, outputs: zone.outputs,
    receiver: { id: zc.receiver.id ?? zone.calMic.boot, mode: zc.receiver.mode ?? zone.calMic.mode, boot: zc.receiver.boot ?? zone.calMic.boot },
    timelineSamples,
    originBenchUs,
    clockWidthUs: zc.receiver.clockWidthUs ?? (zone.calMic.mode === 'stereo-separated' ? 20 : 60),
    acousticDelaySamples: zc.acoustic?.delaySamples ?? {},
    noiseAmp: zc.acoustic?.noiseAmp ?? 1,
    wiring: zc.wiring ?? 'normal',
    crosstalkGain: zc.crosstalkGain ?? 0.4,
    deadRoute: zc.deadRoute ?? zone.outputs[1],
    artifactDir,
  });
  const box = new BoxAgent({
    zoneId, outputs: zone.outputs,
    kind: zc.box.kind ?? radiator?.mode ?? 'rtp-map',
    boot: zc.box.boot ?? radiator?.boot ?? 'b7',
    mapWidthUs: zc.box.mapWidthUs ?? 4,
    playoutDelaySamples: zc.box.playoutDelaySamples ?? 16,
    routeSkewSamples: zc.box.routeSkewSamples ?? {},
    ssrcRoutes: buildSsrcRoutes(plan, assignments, zone.outputs),
    originBenchUs,
    timeScale,
    reorderWaitMs: zc.box.reorderWaitMs ?? 18,
    artifactDir,
  });
  const link = new LinkAgent({ cfg: linkCfg, scenarioClock: scenario, log: m => emit({ type: 'agent-log', agent: 'link', message: m }) });
  const sender = new SenderAgent();

  await Promise.all([collector.start(), capture.start(), box.start(), link.start(), sender.start()]);
  link.setUpstream(box.address.host, box.address.port);
  box.setTapTarget(capture.address.host, capture.address.port);
  box.setMapTarget(collector.address.host, collector.address.port);
  sender.setTarget(link.address.host, link.address.port);
  emit({ type: 'agents-ready', zoneId, endpoints: { box: box.address.port, capture: capture.address.port, link: link.address.port, collector: collector.boundPort } });

  const actions = frames.map(f => ({ atMs: f.atMs, kind: 'send', frame: f }));
  if (zc.restart) actions.push({ atMs: zc.restart.atMs, kind: 'restart', boot: zc.restart.boot });
  actions.sort((a, b) => a.atMs - b.atMs || (a.kind === 'restart' ? -1 : 1));

  try {
    for (const action of actions) {
      await scenario.waitUntil(action.atMs);
      if (action.kind === 'send') sender.sendBuffer(action.frame.buf);
      else {
        box.handleRestart(action.boot);
        emit({ type: 'box-restart', zoneId, boot: action.boot, atMs: action.atMs });
      }
      await defaultSleep(0);
    }
    box.markSenderDone();
    await link.drain({ timeoutMs: 3000 });
    await box.drain({ timeoutMs: 3000 });
    await defaultSleep(Math.max(5, 25 * timeScale));

    const captureEvidence = await capture.finalize();
    const boxEvidence = box.evidence();

    const streamReports = boxEvidence.streams.map(s => {
      const entry = Object.entries(assignments).find(([, a]) => a.ssrc === s.ssrc && a.boot === s.boot)
        ?? Object.entries(assignments).find(([, a]) => a.ssrc === s.ssrc);
      const eventId = entry?.[0] ?? null;
      const ev = plan.events.find(e => e.id === eventId) ?? null;
      return {
        streamId: s.key, eventId,
        kind: ev?.kind ?? null, clipId: ev?.clipId ?? null,
        boot: s.boot, ssrc: s.ssrc, routes: s.routes,
        // The arrival SeqTracker can log a *transient* hole while a reordered
        // frame is still in flight; the box reassembly wait absorbs local
        // reorder. Authoritative continuity for the verdict is the number of
        // gap spans the box actually had to fill with silence output.
        tracker: {
          ...s.tracker,
          gapFrames: s.gapOutputFrames,
          gaps: s.gapOutputFrames > 0
            ? [{ afterSeq: null, missing: s.gapOutputFrames, via: 'reassembly-gap-fill' }]
            : [],
          arrivalGaps: s.tracker.gaps,
          arrivalReordered: s.tracker.reordered,
        },
        late: s.late, gapOutputFrames: s.gapOutputFrames,
      };
    });

    const seenSsrcBoot = new Set(streamReports.map(s => `${s.boot}:${s.ssrc}`));
    for (const [eventId, a] of Object.entries(assignments)) {
      if (seenSsrcBoot.has(`${a.boot}:${a.ssrc}`)) continue;
      const ev = plan.events.find(e => e.id === eventId);
      const clip = clips.get(ev?.clipId);
      const expectedPackets = Math.ceil((clip?.samples.length ?? 4) / 4);
      streamReports.push({
        streamId: `${a.boot}:${a.ssrc}`, eventId,
        kind: ev?.kind ?? null, clipId: ev?.clipId ?? null,
        boot: a.boot, ssrc: a.ssrc,
        routes: ev?.kind === 'program' || !ev?.route ? zone.outputs : [ev.route],
        tracker: { seen: 0, gaps: [{ afterSeq: (a.seqBase ?? 0) - 1, missing: expectedPackets, atSeq: a.seqBase ?? 0 }], gapFrames: expectedPackets, duplicates: 0, reordered: 0, maxReorderDistance: 0, arrivalOrder: [] },
        late: 0, gapOutputFrames: 0, missingAtBox: true,
      });
    }

    const artifacts = await listArtifacts(artifactDir);
    const receipts = [
      { kind: 'sender-accepted', at: 'send', count: sender.sent, note: '发送端已把 RTP 交本机 UDP 栈' },
      { kind: 'link-forwarded', at: 'network', count: link.stats.forwarded, dropped: link.stats.dropped, note: '链路代理转发/丢弃统计' },
      { kind: 'box-received', at: 'box', count: boxEvidence.stats.packets, decodeErrors: boxEvidence.stats.decodeErrors, note: '控制盒收到 RTP（接入无报错仅代表传输）' },
      { kind: 'box-rendered-taps', at: 'box-output', count: boxEvidence.stats.tapsSent, note: '盒端渲染并发出输出抽头' },
      { kind: 'capture-finalized', at: 'capture', count: captureEvidence.meta.receivedTaps, note: '回采端完成 WAV 落盘' },
    ];

    const phase = {
      zone: zoneId,
      phaseIndex,
      title: zone.zoneTitle ?? `${zoneId} 服务区`,
      status: lateCapture ? 'awaiting-capture' : 'completed',
      captureState: lateCapture ? 'late' : 'complete',
      manifest: {
        outputs: zone.outputs,
        neighbors: zone.neighbors,
        calMic: zone.calMic,
        radiator: radiator ? { id: radiator.id, mode: radiator.mode, boot: radiator.boot } : null,
      },
      wiring: zc.wiring ?? 'normal',
      schedule: plan,
      decisionLines: decisionSummary(plan),
      timing: { timeScale, timelineSamples, originBenchUs, restart: zc.restart ?? null, congestion: zc.congestion ?? null },
      endpoints: { boxRtp: box.address.port, captureTap: capture.address.port, link: link.address.port, clockMap: collector.boundPort },
      transport: { link: link.stats, linkCfg: sanitizeLinkCfg(linkCfg), receipts, streams: streamReports },
      clock: {
        basis: boxEvidence.kind === 'rtp-map' ? 'rtp-map' : 'legacy-log',
        maps: boxEvidence.maps,
        mapsReceivedOverUdp: collector.maps.length,
        legacyOrigins: boxEvidence.legacyRecords.filter(r => r.type === 'origin'),
        legacyLogPath: boxEvidence.legacyLogPath,
        rtpLogPath: boxEvidence.rtpLogPath,
      },
      capture: captureEvidence.meta,
      deviceEvents: boxEvidence.events,
      artifacts,
      reuseCoverage,
      pairDiagnosis: null,
    };

    if (!lateCapture) {
      phase.pairDiagnosis = diagnoseZone({
        zone: zoneId,
        zoneOutputs: zone.outputs,
        receiverMode: captureEvidence.receiver.mode,
        receiverId: captureEvidence.receiver.id,
        plan,
        clips,
        tracks: captureEvidence.tracks,
        maps: boxEvidence.maps,
        streamReports,
        reuseCoverage,
      });
      phase.clock.epochs = phase.pairDiagnosis.clock.epochs;
      phase.clock.gate = phase.pairDiagnosis.clockGate;
      phase.clock.note = phase.pairDiagnosis.clock.note;
      emit({ type: 'diagnosis', zoneId, category: phase.pairDiagnosis.category, deliverable: phase.pairDiagnosis.deliverable });
    } else {
      emit({ type: 'capture-late', zoneId, artifactDir });
    }
    return phase;
  } finally {
    await Promise.allSettled([box.close(), capture.close(), link.close(), collector.close(), sender.close()]);
  }
}

function buildSsrcRoutes(plan, assignments, outputs) {
  const map = {};
  for (const ev of plan.events) {
    const a = assignments[ev.id];
    if (!a) continue;
    if (ev.kind === 'program' || !ev.route) map[a.ssrc] = [...outputs];
    else map[a.ssrc] = [ev.route];
  }
  return map;
}

async function resolveReuse(store, witnessIds, zone, radiator) {
  const out = [];
  for (const wid of witnessIds) {
    const w = store ? await store.getWitness(wid) : null;
    let valid = false;
    let reason = null;
    if (!w) reason = `见证 ${wid} 不存在于证据库`;
    else if (w.zone !== zone.id && w.zone !== '*') reason = `见证属于区域 ${w.zone}`;
    else if (w.deviceBoots?.box && radiator && w.deviceBoots.box !== radiator.boot) reason = `盒 boot 不一致（见证 ${w.deviceBoots.box} / 当前 ${radiator.boot}）`;
    else if (Array.isArray(w.labels) && w.labels.join(',') !== zone.outputs.join(',')) reason = '接线标签不一致';
    else if (w.path) {
      const p = resolveWitnessPath(w, REPO_ROOT);
      if (!existsSync(p)) reason = `原始文件缺失 ${p}`;
      else valid = true;
    } else valid = true;
    out.push({ witnessId: wid, valid, reason, coversRoutes: w?.coversRoutes ?? zone.outputs });
  }
  return out;
}

async function listArtifacts(dir) {
  let names = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter(n => n.endsWith('.wav') || n.endsWith('.json') || n.endsWith('.jsonl'))
    .sort()
    .map(n => join(dir, n));
}

function sanitizeLinkCfg(cfg) {
  return { ...cfg, dropKeys: Array.isArray(cfg.dropKeys) ? cfg.dropKeys : [...(cfg.dropKeys?.values?.() ?? [])] };
}

function aggregateDecision(decision, phase) {
  const d = phase.schedule?.decisions;
  if (!d) return;
  const tag = item => ({ ...item, zone: phase.zone });
  for (const p of d.preservedBeats) decision.preservedBeats.push(tag(p));
  for (const r of d.scheduledReferences) decision.scheduledReferences.push(tag(r));
  for (const w of d.reusedWitnesses) decision.reusedWitnesses.push(tag(w));
  for (const f of d.deferredReferences) decision.deferredReferences.push(tag(f));
  for (const line of phase.decisionLines ?? []) decision.lines.push(`[${phase.zone}] ${line}`);
}

function computeAcceptance(report) {
  const basis = [];
  const deliverable = report.phases.every(p => {
    const d = p.pairDiagnosis;
    if (!d) return false;
    if (!d.deliverable) return false;
    if (d.evidenceGate?.realCapture !== true) return false;
    basis.push(`${p.zone}: ${d.category}（${d.summary}）`);
    return true;
  });
  if (report.phases.some(p => !p.pairDiagnosis)) basis.push('存在回采迟到/未分析区域，不能签交付');
  return { deliverable, basis };
}

/**
 * Ingest a late capture already written into a round directory and run the
 * diagnosis that was deferred. Used by `cli ingest` and the server endpoint.
 */
export async function ingestRoundCapture(store, roundId, zoneId, clips = null) {
  const report = await store.getRound(roundId);
  if (!report) throw new Error(`round ${roundId} not found`);
  const useClips = clips ?? await buildClipLibrary();
  const phase = report.phases.find(p => p.zone === zoneId) ?? report.phases[0];
  if (!phase) throw new Error('round has no phase');

  const capMeta = phase.capture;
  const tracks = [];
  for (const t of capMeta.tracks ?? []) {
    const wavPath = t.wavPath ?? join(store.roundDir(roundId), t.file);
    const wav = await readWavFile(wavPath);
    tracks.push({ id: t.id, samples: wav.samples, frameAt: t.frameAt });
  }
  const diagnosis = diagnoseZone({
    zone: phase.zone,
    zoneOutputs: phase.manifest.outputs,
    receiverMode: capMeta.receiver.mode,
    receiverId: capMeta.receiver.id,
    plan: phase.schedule,
    clips: useClips,
    tracks,
    maps: phase.clock.maps ?? [],
    streamReports: phase.transport.streams ?? [],
    reuseCoverage: phase.reuseCoverage ?? [],
  });
  phase.pairDiagnosis = diagnosis;
  phase.status = 'completed';
  phase.captureState = 'complete-late';
  phase.clock.epochs = diagnosis.clock.epochs;
  phase.clock.gate = diagnosis.clockGate;
  phase.clock.note = diagnosis.clock.note;
  report.status = report.phases.every(p => p.status === 'completed' && p.pairDiagnosis) ? 'completed' : report.status;
  report.acceptance = computeAcceptance(report);
  await store.saveRound(report);
  return report;
}

/**
 * Ingest an external late-capture WAV (+ optional sidecar JSON) dropped into
 * the store inbox and attach it to the latest awaiting round for the zone.
 */
export async function ingestInboxCapture(store, { wavPath, sidecarPath = null, roundId = null, zoneId = null, clips = null } = {}) {
  const wav = await readWavFile(wavPath);
  let sidecar = {};
  if (sidecarPath && existsSync(sidecarPath)) sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'));
  const rounds = await store.listRounds();
  let target = null;
  for (const s of rounds) {
    const r = await store.getRound(s.id);
    const ph = (r.phases ?? []).find(p =>
      (zoneId ? p.zone === zoneId : true) && p.status === 'awaiting-capture');
    if (ph) { target = { report: r, phase: ph }; break; }
  }
  if (!target && roundId) {
    const r = await store.getRound(roundId);
    target = { report: r, phase: r.phases.find(p => p.zone === (zoneId ?? r.phases[0].zone)) };
  }
  if (!target) throw new Error('没有等待回采的轮次；请先开一轮（可使用 lateCapture）');

  const { report, phase } = target;
  const destWav = await store.importArtifactIntoRound(report.id, wavPath, `late-capture-${phase.zone}-${wavPath.split('/').pop()}`);
  const frameAt = sidecar.frameAt ?? phase.capture?.tracks?.[0]?.frameAt ?? [0, 20000];
  const tracks = [{ id: sidecar.trackId ?? (phase.manifest.outputs?.length === 2 && phase.capture?.receiver?.mode === 'stereo-separated' ? phase.manifest.outputs[0] : 'mono'), samples: wav.samples, frameAt }];
  const useClips = clips ?? await buildClipLibrary();
  const diagnosis = diagnoseZone({
    zone: phase.zone,
    zoneOutputs: phase.manifest.outputs,
    receiverMode: sidecar.mode ?? phase.capture?.receiver?.mode ?? 'mono',
    receiverId: sidecar.receiverId ?? phase.capture?.receiver?.id ?? 'external',
    plan: phase.schedule,
    clips: useClips,
    tracks,
    maps: phase.clock.maps ?? [],
    streamReports: phase.transport.streams ?? [],
    reuseCoverage: phase.reuseCoverage ?? [],
  });
  phase.pairDiagnosis = diagnosis;
  phase.status = 'completed';
  phase.captureState = 'complete-late-external';
  report.status = 'completed';
  report.acceptance = computeAcceptance(report);
  await store.saveRound(report);
  return { report, diagnosis, artifact: destWav };
}
