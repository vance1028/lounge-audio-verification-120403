// Persistent evidence store for the duty desk.
//
// Every round writes a full report + artifact directory under
// <root>/rounds/<id>/; reusable raw records (seed assets, commissioned
// baselines, imported captures) are indexed as witnesses with content hashes.
// "Transport receipts" live inside round reports but are never witnesses of
// actual audio receipt by themselves.

import { mkdir, writeFile, readFile, readdir, stat, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { REPO_ROOT } from '../domain/topology.mjs';

export const DEFAULT_STORE_ROOT = join(REPO_ROOT, 'var', 'bench');

export async function sha256File(path) {
  const buf = await readFile(path);
  return createHash('sha256').update(buf).digest('hex');
}

export class EvidenceStore {
  constructor(root = DEFAULT_STORE_ROOT) {
    this.root = root;
    this.indexPath = join(root, 'index.json');
    this.statePath = join(root, 'state.json');
    this._index = null;
    this._state = null;
  }

  async init() {
    await mkdir(join(this.root, 'rounds'), { recursive: true });
    await mkdir(join(this.root, 'witnesses'), { recursive: true });
    await mkdir(join(this.root, 'inbox'), { recursive: true });
    if (!existsSync(this.indexPath)) {
      await writeFile(this.indexPath, JSON.stringify({ createdAt: new Date().toISOString(), witnesses: [], rounds: [] }, null, 2));
    }
    if (!existsSync(this.statePath)) {
      await writeFile(this.statePath, JSON.stringify({
        wiring: { west: 'normal', east: 'normal' },
        receivers: { west: 'c2', east: 'r4' },
        notes: '',
      }, null, 2));
    }
    return this;
  }

  async loadIndex() {
    if (!this._index) this._index = JSON.parse(await readFile(this.indexPath, 'utf8'));
    return this._index;
  }

  async saveIndex() {
    await writeFile(this.indexPath, JSON.stringify(this._index, null, 2));
  }

  async getState() {
    if (!this._state) this._state = JSON.parse(await readFile(this.statePath, 'utf8'));
    return this._state;
  }

  async setState(patch) {
    const s = await this.getState();
    Object.assign(s, patch);
    if (patch.wiring) s.wiring = { ...s.wiring, ...patch.wiring };
    if (patch.receivers) s.receivers = { ...s.receivers, ...patch.receivers };
    await writeFile(this.statePath, JSON.stringify(s, null, 2));
    return s;
  }

  /**
   * Register (or upsert) a witness. If `rec.path` points at a file inside the
   * store it is left in place; external repo paths are recorded as-is with a
   * sha256 when readable.
   */
  async addWitness(rec) {
    const idx = await this.loadIndex();
    if (!rec.id) throw new Error('witness requires id');
    if (rec.path && existsSync(rec.path)) {
      try { rec.sha256 = await sha256File(rec.path); } catch { /* hash optional */ }
      const st = await stat(rec.path);
      rec.bytes = st.size;
    }
    rec.createdAt = rec.createdAt ?? new Date().toISOString();
    const i = idx.witnesses.findIndex(w => w.id === rec.id);
    if (i >= 0) idx.witnesses[i] = { ...idx.witnesses[i], ...rec };
    else idx.witnesses.push(rec);
    await this.saveIndex();
    return rec;
  }

  async listWitnesses(filter = {}) {
    const idx = await this.loadIndex();
    return idx.witnesses.filter(w => {
      if (filter.zone && w.zone !== filter.zone && w.zone !== '*') return false;
      if (filter.kind && w.kind !== filter.kind) return false;
      if (filter.reusable !== undefined && !!w.reusable !== filter.reusable) return false;
      if (filter.coverRef && !(w.covers ?? []).includes(filter.coverRef)) return false;
      return true;
    });
  }

  async getWitness(id) {
    const idx = await this.loadIndex();
    return idx.witnesses.find(w => w.id === id) ?? null;
  }

  roundDir(roundId) {
    return join(this.root, 'rounds', roundId);
  }

  async saveRound(report) {
    const dir = this.roundDir(report.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2));
    const idx = await this.loadIndex();
    const summary = {
      id: report.id,
      createdAt: report.createdAt,
      profileId: report.profileId,
      title: report.title,
      status: report.status,
      zoneOrder: report.zoneOrder,
      categories: (report.phases ?? []).map(p => ({ zone: p.zone, category: p.pairDiagnosis?.category ?? null, deliverable: p.pairDiagnosis?.deliverable ?? false })),
      deliverable: report.acceptance?.deliverable ?? false,
    };
    const i = idx.rounds.findIndex(r => r.id === report.id);
    if (i >= 0) idx.rounds[i] = summary;
    else idx.rounds.push(summary);
    await this.saveIndex();
    return report;
  }

  async getRound(id) {
    const p = join(this.roundDir(id), 'report.json');
    if (!existsSync(p)) return null;
    return JSON.parse(await readFile(p, 'utf8'));
  }

  async listRounds() {
    const idx = await this.loadIndex();
    return [...idx.rounds].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** Copy an external capture file into a round directory (late ingest). */
  async importArtifactIntoRound(roundId, srcPath, name) {
    const dir = this.roundDir(roundId);
    await mkdir(dir, { recursive: true });
    const dest = join(dir, name ?? basenameSafe(srcPath));
    await copyFile(srcPath, dest);
    return dest;
  }
}

function basenameSafe(p) {
  return p.split(/[\\/]/).pop();
}

/** List files in the inbox waiting for ingest. */
export async function listInbox(store) {
  const dir = join(store.root, 'inbox');
  if (!existsSync(dir)) return [];
  const files = await readdir(dir);
  return files.filter(f => f.endsWith('.wav') || f.endsWith('.json')).map(f => join(dir, f));
}

export { dirname };
