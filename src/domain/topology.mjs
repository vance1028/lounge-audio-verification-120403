// Loading and validating the bench equipment manifest (data/inputs.json) and
// the scenario profiles under data/profiles. The manifest is the fixed source
// of truth for zones, wiring labels, receiver modes/boots, radiator modes
// and the millisecond half-open windows.

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../..');
export const DEFAULT_MANIFEST = join(REPO_ROOT, 'data', 'inputs.json');
export const PROFILE_DIR = join(REPO_ROOT, 'data', 'profiles');

export async function loadManifest(path = DEFAULT_MANIFEST) {
  const raw = JSON.parse(await readFile(path, 'utf8'));
  validateManifest(raw);
  return raw;
}

export function validateManifest(d) {
  for (const z of d.zones ?? []) {
    if (!z.id || !Array.isArray(z.outputs) || z.outputs.length !== 2) {
      throw new Error(`zone ${z?.id} must have exactly two outputs`);
    }
    if (!z.calMic?.mode || !z.calMic?.boot) throw new Error(`zone ${z.id} missing calMic`);
    if (!Array.isArray(z.neighbors)) throw new Error(`zone ${z.id} missing neighbors`);
  }
  for (const r of d.radiators ?? []) {
    if (!['legacy-offset', 'rtp-map'].includes(r.mode)) throw new Error(`unknown radiator mode ${r.mode}`);
  }
  for (const w of [...(d.programWindows ?? []), ...(d.testWindows ?? [])]) {
    if (!Array.isArray(w.range) || w.range[0] >= w.range[1]) throw new Error('bad window');
  }
}

export function zoneById(manifest, zoneId) {
  const z = manifest.zones.find(z => z.id === zoneId);
  if (!z) throw new Error(`unknown zone ${zoneId}`);
  return z;
}

export function radiatorForZone(manifest, zoneId) {
  return manifest.radiators.find(r => r.zone === zoneId) ?? null;
}

export function windowFor(manifest, kind, zoneId) {
  const list = kind === 'program' ? manifest.programWindows : manifest.testWindows;
  const w = list.find(w => w.zone === zoneId);
  if (!w) throw new Error(`missing ${kind} window for zone ${zoneId}`);
  return { zone: zoneId, startMs: w.range[0], endMs: w.range[1], halfOpen: true };
}

/** List built-in profile ids (files in data/profiles). */
export async function listProfileIds(dir = PROFILE_DIR) {
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir)).filter(f => f.endsWith('.json')).sort();
  return files.map(f => f.replace(/\.json$/, ''));
}

export async function loadProfile(idOrPath, { profileDir = PROFILE_DIR } = {}) {
  const path = idOrPath.endsWith('.json') && (existsSync(idOrPath) || idOrPath.startsWith('/'))
    ? idOrPath
    : join(profileDir, `${idOrPath}.json`);
  const p = JSON.parse(await readFile(path, 'utf8'));
  if (!p.id) p.id = idOrPath.replace(/\.json$/, '');
  validateProfile(p);
  return p;
}

export function validateProfile(p) {
  if (!Array.isArray(p.zoneOrder) || p.zoneOrder.length === 0) throw new Error('profile needs zoneOrder');
  for (const zid of p.zoneOrder) {
    const z = p.zones?.[zid];
    if (!z) throw new Error(`profile ${p.id} missing zone config ${zid}`);
    if (!z.box?.kind) throw new Error(`profile zone ${zid} missing box.kind`);
    if (!z.receiver?.mode) throw new Error(`profile zone ${zid} missing receiver.mode`);
    if (!['normal', 'swapped', 'crosstalk', 'single-dead'].includes(z.wiring ?? 'normal')) {
      throw new Error(`bad wiring ${z.wiring}`);
    }
  }
}

/** Time-window overlap in ms; returns null when disjoint. */
export function overlapMs(a, b) {
  const lo = Math.max(a.startMs, b.startMs);
  const hi = Math.min(a.endMs, b.endMs);
  return lo < hi ? { startMs: lo, endMs: hi, durationMs: hi - lo } : null;
}
