// Shared phase preparation used by the in-process runtime and the standalone
// process runner: SSRC/boot assignments, deterministic fault keys and the
// serialized phase spec shape.

import { hashSsrc } from '../agents/sender.mjs';

/**
 * Assign a distinct SSRC + boot epoch to every planned event.
 * Restarted box epochs are reflected by the event's scheduled time: events
 * at or after zc.restart.atMs belong to the new boot (sequence reuse is then
 * expected and handled per (boot, ssrc) in the box).
 */
export function buildAssignments(plan, zc, zoneId) {
  const out = {};
  const baseSsrc = zc.box?.ssrcBase ?? null;
  let counter = 0;
  for (const ev of plan.events) {
    let boot = zc.box?.boot ?? 'b7';
    if (zc.restart && ev.startMs >= zc.restart.atMs && zc.restart.boot) boot = zc.restart.boot;
    let ssrc;
    if (baseSsrc != null) ssrc = (baseSsrc + counter) >>> 0;
    else ssrc = hashSsrc(`${zoneId}:${ev.id}`);
    counter++;
    const a = { ssrc, boot };
    if (ev.kind === 'reference' && zc.box?.seqBase != null) a.seqBase = zc.box.seqBase;
    if (zc.box?.tsWrapBase != null) a.tsBase = (zc.box.tsWrapBase + Math.round(ev.startMs * 8)) >>> 0;
    out[ev.id] = a;
  }
  return out;
}

/**
 * Build deterministic drop keys (`ssrc:seq`) for profile-injected loss.
 * Supports zc.link.drop = { target: eventId|'program'|'first-reference',
 * middlePackets: n } or a raw `keys: ['ssrc:seq']` list.
 */
export function buildDropKeys(plan, clips, assignments, zc) {
  const drop = zc.link?.drop;
  if (!drop) return [];
  if (Array.isArray(drop.keys)) return [...drop.keys];
  const keys = [];
  let targetEvent = null;
  if (drop.target === 'program') targetEvent = plan.events.find(e => e.kind === 'program');
  else if (drop.target === 'first-reference') targetEvent = plan.events.find(e => e.kind === 'reference');
  else targetEvent = plan.events.find(e => e.id === drop.target);
  if (!targetEvent) return keys;
  const clip = clips.get(targetEvent.clipId);
  const packets = Math.ceil((clip?.samples.length ?? 4) / 4);
  const a = assignments[targetEvent.id] ?? {};
  const seqBase = a.seqBase ?? 0;
  if (drop.all) {
    for (let i = 0; i < packets; i++) keys.push(`${a.ssrc}:${(seqBase + i) & 0xffff}`);
    return keys;
  }
  const n = Math.min(drop.middlePackets ?? 4, packets);
  const start = Math.max(0, Math.floor((packets - n) / 2));
  for (let i = start; i < start + n; i++) {
    keys.push(`${a.ssrc}:${(seqBase + i) & 0xffff}`);
  }
  return keys;
}

export function buildLinkCfg(zc, dropKeys, timeScale) {
  const l = zc.link ?? {};
  return {
    delayUs: l.delayUs ?? 0,
    jitterUs: l.jitterUs ?? 0,
    lossRate: l.lossRate ?? 0,
    seed: l.seed ?? 20261206,
    dropKeys,
    reorder: l.reorder ? {
      enabled: true,
      windowMs: l.reorderWindowMs ?? 6,
      rule: l.reorderRule ?? 'seq-mod3-late',
    } : { enabled: false },
    congestion: zc.congestion ? { ...zc.congestion } : null,
    timeScale,
  };
}

/** Resolve a witness path that may be stored relative to the repo root. */
export function resolveWitnessPath(w, repoRoot) {
  if (!w?.path) return null;
  if (w.path.startsWith('/')) return w.path;
  return `${repoRoot.replace(/\/$/, '')}/${w.path}`;
}
