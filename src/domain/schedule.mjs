// Window-constrained scheduling and the bench policy decision.
//
// The duty desk never schedules audio by "there is a free port": it reasons
// about the real constraints from data/inputs.json:
//   * programWindows  -> accepted real announcements that must keep their beat
//   * testWindows      -> the only slots allowed for reference clips
//   * receiver mode    -> stereo-separated may verify a simultaneous L/R
//                         pair; mono must run route-isolated sequential probes
//   * outages          -> restart / link-congestion intervals (from the
//                         scenario faults) where a fresh reference cannot be
//                         trusted
//   * reusable witnesses -> raw records that already prove an unaffected zone
//
// The output is a concrete event timeline plus an explicit decision record:
// which program beat is preserved, which witnesses are reused, and which
// reference test is postponed and why.

import { windowFor } from './topology.mjs';

export const MS_PER_SAMPLE = 1000 / 8000; // 0.125 ms
export const msToSamples = ms => Math.round(ms * 8);
export const samplesToMs = n => n * MS_PER_SAMPLE;

const GUARD_MS = 4; // spacing between distinct probes on one receiver

export function clipDurationMs(clip) {
  return samplesToMs(clip?.samples?.length ?? 0);
}

/**
 * Plan one zone phase.
 * @param {object} manifest loaded inputs.json
 * @param {string} zoneId
 * @param {object} zc profile zone config (box/receiver/wiring/program/references)
 * @param {Map<string,object>} clips clip id -> clip (with .samples)
 * @param {object} [opts]
 * @param {Array<{witnessId:string, refIds:string[], zone:string}>} [opts.reuse]
 *        reusable raw witnesses that cover some reference ids
 */
export function planZone(manifest, zoneId, zc, clips, { reuse = [] } = {}) {
  const programWin = windowFor(manifest, 'program', zoneId);
  const testWin = windowFor(manifest, 'test', zoneId);
  const receiverMode = zc.receiver?.mode ?? 'mono';
  const outages = normalizeOutages(zc);

  const events = [];
  const decisions = {
    zone: zoneId,
    receiverMode,
    preservedBeats: [],
    scheduledReferences: [],
    reusedWitnesses: [],
    deferredReferences: [],
    avoidedOverlaps: [],
    outageAvoidance: [],
    notes: [],
  };

  // 1) Committed program beat: anchored at the program window start and never
  //    moved to make room for references or faults.
  if (zc.program) {
    const clip = clips.get(zc.program.clip);
    if (!clip) throw new Error(`unknown program clip ${zc.program.clip}`);
    const dur = clipDurationMs(clip);
    const startMs = zc.program.startMs ?? programWin.startMs;
    const endMs = startMs + dur;
    if (endMs > programWin.endMs + 0.01) {
      decisions.notes.push(
        `program ${zc.program.id} (${dur.toFixed(1)}ms) exceeds window end ${programWin.endMs}ms; kept at beat ${startMs}ms`
      );
    }
    events.push({
      kind: 'program',
      id: zc.program.id ?? `program-${zoneId}`,
      zone: zoneId,
      clipId: zc.program.clip,
      route: zc.program.route ?? null,
      startMs,
      endMs,
      window: [programWin.startMs, programWin.endMs],
      committed: true,
    });
    decisions.preservedBeats.push({
      id: zc.program.id ?? `program-${zoneId}`,
      clipId: zc.program.clip,
      startMs,
      endMs,
      window: [programWin.startMs, programWin.endMs],
      reason: '已受理的真实播报段，窗口内节拍优先于参考测试',
    });
  }

  const busy = events
    .filter(e => e.kind === 'program')
    .map(e => ({ startMs: e.startMs - GUARD_MS, endMs: e.endMs + GUARD_MS, what: 'program' }));
  for (const o of outages) busy.push({ ...o, what: o.kind });

  // 2) Reuse claims: references covered by an existing valid raw witness do
  //    not need a new send/capture in this round.
  const reuseByRef = new Map();
  for (const w of reuse) {
    if (w.zone && w.zone !== zoneId) continue;
    for (const refId of w.refIds ?? []) reuseByRef.set(refId, w.witnessId);
  }

  const refs = zc.references ?? [];
  const pending = [];
  for (const ref of refs) {
    const wid = reuseByRef.get(ref.id);
    if (wid) {
      decisions.reusedWitnesses.push({ refId: ref.id, witnessId: wid, clipId: ref.clip, route: ref.route });
    } else {
      pending.push(ref);
    }
  }

  // 3) Group simultaneous pairs only on receivers that can isolate them.
  const groups = new Map();
  const singles = [];
  for (const ref of pending) {
    const canIsolatePair = receiverMode === 'stereo-separated' || zc.allowMonoOverlay === true;
    if (ref.group && canIsolatePair) {
      if (!groups.has(ref.group)) groups.set(ref.group, []);
      groups.get(ref.group).push(ref);
      if (receiverMode === 'mono' && zc.allowMonoOverlay) {
        decisions.notes.push(`配置 allowMonoOverlay：mono 回采端 ${zc.receiver?.id ?? ''} 的同组参考将叠加，预期只能得到歧义判定，需后续独立机会`);
      }
    } else {
      if (ref.group && receiverMode === 'mono') {
        decisions.avoidedOverlaps.push({
          refId: ref.id,
          reason: `mono 回采端 ${zc.receiver?.id ?? ''} 无法隔离叠加信号，组 ${ref.group} 拆为逐路探针`,
        });
      }
      singles.push(ref);
    }
  }

  const placeInterval = (startMs, durMs) => {
    // find earliest slot >= startMs inside test window not colliding with busy
    let cursor = startMs;
    for (let guard = 0; guard < 64; guard++) {
      const end = cursor + durMs;
      if (end > testWin.endMs + 0.01) return null;
      const clash = busy.find(b => cursor < b.endMs && end > b.startMs);
      if (!clash) return { startMs: cursor, endMs: end };
      cursor = clash.endMs + GUARD_MS;
    }
    return null;
  };

  const placeRef = (ref, { groupSize = 1 } = {}) => {
    const clip = clips.get(ref.clip);
    if (!clip) throw new Error(`unknown reference clip ${ref.clip} for ${ref.id}`);
    const dur = clipDurationMs(clip);
    // A group shares one start; its occupied span is the longest member.
    const groupDur = dur;
    const slot = placeInterval(Math.max(testWin.startMs, ref.earliestMs ?? testWin.startMs), groupDur);
    if (!slot) {
      decisions.deferredReferences.push({
        refId: ref.id,
        clipId: ref.clip,
        route: ref.route,
        reason: `测试窗 [${testWin.startMs},${testWin.endMs})ms 内没有避开播报/中断的可用片段`,
        nextOpportunity: describeNextOpportunity(manifest, zoneId, testWin, outages),
      });
      return null;
    }
    busy.push({ startMs: slot.startMs - GUARD_MS, endMs: slot.endMs + GUARD_MS, what: 'reference' });
    const ev = {
      kind: 'reference',
      id: ref.id,
      zone: zoneId,
      clipId: ref.clip,
      route: ref.route,
      group: ref.group ?? null,
      startMs: slot.startMs,
      endMs: slot.endMs,
      window: [testWin.startMs, testWin.endMs],
      receiverMode,
      simultaneous: groupSize > 1,
      committed: false,
    };
    events.push(ev);
    decisions.scheduledReferences.push({
      refId: ref.id, clipId: ref.clip, route: ref.route, group: ref.group ?? null,
      startMs: slot.startMs, endMs: slot.endMs,
      isolation: receiverMode === 'stereo-separated' && groupSize > 1 ? 'simultaneous-isolated' : 'route-sequential',
    });
    return ev;
  };

  for (const [groupName, members] of groups) {
    // All members share the same slot; duration = max clip length.
    const longest = members.reduce((m, r) => Math.max(m, clipDurationMs(clips.get(r.clip))), 0);
    const anchor = members[0];
    const slot = placeInterval(Math.max(testWin.startMs, anchor.earliestMs ?? testWin.startMs), longest);
    if (!slot) {
      for (const r of members) {
        decisions.deferredReferences.push({
          refId: r.id, clipId: r.clip, route: r.route, group: groupName,
          reason: `参考组 ${groupName} 在测试窗内找不到完整空闲段`,
          nextOpportunity: describeNextOpportunity(manifest, zoneId, testWin, outages),
        });
      }
      continue;
    }
    busy.push({ startMs: slot.startMs - GUARD_MS, endMs: slot.endMs + GUARD_MS, what: 'reference' });
    for (const ref of members) {
      const ev = {
        kind: 'reference', id: ref.id, zone: zoneId, clipId: ref.clip, route: ref.route,
        group: groupName, startMs: slot.startMs, endMs: slot.startMs + clipDurationMs(clips.get(ref.clip)),
        window: [testWin.startMs, testWin.endMs], receiverMode, simultaneous: true, committed: false,
      };
      events.push(ev);
      decisions.scheduledReferences.push({
        refId: ref.id, clipId: ref.clip, route: ref.route, group: groupName,
        startMs: slot.startMs, endMs: ev.endMs, isolation: 'simultaneous-isolated',
      });
    }
    for (const o of outages) {
      if (slot.startMs < o.endMs && slot.endMs > o.startMs) {
        decisions.outageAvoidance.push({ group: groupName, ...o, action: 'slot-collided-with-outage' });
      }
    }
  }

  for (const ref of singles) placeRef(ref);

  // Sort timeline.
  events.sort((a, b) => a.startMs - b.startMs || (a.kind === 'program' ? -1 : 1));

  return {
    zone: zoneId,
    testWindow: [testWin.startMs, testWin.endMs],
    programWindow: [programWin.startMs, programWin.endMs],
    events,
    decisions,
  };
}

function normalizeOutages(zc) {
  const out = [];
  for (const o of zc.outages ?? []) out.push({ startMs: o.startMs, endMs: o.endMs, kind: o.kind ?? 'outage', boot: o.boot ?? null });
  if (zc.restart) {
    out.push({
      startMs: zc.restart.atMs,
      endMs: zc.restart.atMs + (zc.restart.durationMs ?? 20),
      kind: 'restart',
      boot: zc.restart.boot ?? null,
    });
  }
  if (zc.congestion) {
    out.push({
      startMs: zc.congestion.startMs,
      endMs: zc.congestion.endMs,
      kind: 'congestion',
    });
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

function describeNextOpportunity(manifest, zoneId, testWin, outages) {
  // The only sanctioned reference window is the configured test window; if the
  // current one is exhausted/blocked, the next chance is a later duty round
  // (the manifest describes one window per zone). Report the window boundary
  // and the last blocking outage so the desk can choose a new round.
  const lastOutageEnd = outages.reduce((m, o) => Math.max(m, o.endMs), testWin.startMs);
  return {
    kind: 'next-duty-round',
    earliestMs: Math.max(testWin.endMs, lastOutageEnd),
    note: '当前测试窗已用尽或被中断占用；需在下一值班轮次按新的空闲段安排独立参考',
  };
}

/** Human-readable Chinese decision summary for reports and the dashboard. */
export function decisionSummary(plan) {
  const d = plan.decisions;
  const lines = [];
  for (const p of d.preservedBeats) {
    lines.push(`保住播报节拍 ${p.id}：${p.startMs}–${p.endMs}ms（窗口 ${p.window[0]}–${p.window[1]}ms）优先送出`);
  }
  for (const r of d.scheduledReferences) {
    lines.push(`安排参考 ${r.refId}（${r.clipId}→${r.route}）@${r.startMs}ms，隔离方式 ${r.isolation}`);
  }
  for (const w of d.reusedWitnesses) {
    lines.push(`复用现有见证 ${w.witnessId} 覆盖 ${w.refId}（${w.clipId}→${w.route}），不再重复回采`);
  }
  for (const a of d.avoidedOverlaps) lines.push(`调度调整：${a.reason}`);
  for (const f of d.deferredReferences) {
    lines.push(`推迟参考 ${f.refId}：${f.reason}；下一机会 ${JSON.stringify(f.nextOpportunity)}`);
  }
  for (const n of d.notes) lines.push(`注意：${n}`);
  return lines;
}
