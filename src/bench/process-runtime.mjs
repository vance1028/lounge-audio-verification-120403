// Process-level round runner: the same bench chain as runtime.mjs but every
// role is a separate Node process launched through `src/cli.mjs agent`. This
// proves the sender / link / control box / capture / clock collector are
// mutually independent processes communicating only over loopback UDP.
//
// It currently drives a single zone phase (enough for process-level e2e); the
// in-process runtime covers multi-zone staged rounds and every verdict class.

import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifest, zoneById, radiatorForZone } from '../domain/topology.mjs';
import { planZone, msToSamples } from '../domain/schedule.mjs';
import { buildClipLibrary } from '../core/synth.mjs';
import { readWavFile } from '../core/wav.mjs';
import { diagnoseZone } from '../dsp/diagnose.mjs';
import { SenderAgent } from '../agents/sender.mjs';
import { buildAssignments, buildDropKeys, buildLinkCfg } from './prepare.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const HOST = '127.0.0.1';

async function waitForJsonFile(p, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(p) && Date.now() < deadline) await new Promise(r => setTimeout(r, 30));
  if (!existsSync(p)) throw new Error(`timed out waiting for ${p}`);
  return JSON.parse(await readFile(p, 'utf8'));
}

function spawnAgent(role, jobPath, stderr) {
  const child = spawn(process.execPath, [CLI, 'agent', role, '--job', jobPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', d => stderr.push(`[${role}] ${d.toString()}`));
  child.stdout.on('data', () => {});
  return child;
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

export async function runRoundInProcesses(profile, options = {}) {
  const timeScale = options.timeScale ?? 0.05;
  const durationMs = options.durationMs ?? 5000;
  const manifest = options.manifest ?? await loadManifest();
  const clips = options.clips ?? await buildClipLibrary();
  const dir = options.jobDir ?? await mkdtemp(join(tmpdir(), 'lounge-proc-'));
  await mkdir(dir, { recursive: true });
  const artifactDir = join(dir, 'artifacts');
  await mkdir(artifactDir, { recursive: true });

  const zoneId = profile.zoneOrder[0];
  const zc = profile.zones[zoneId];
  const zone = zoneById(manifest, zoneId);
  const radiator = radiatorForZone(manifest, zoneId);
  const originBenchUs = Number(process.hrtime.bigint() / 1000n);

  const plan = planZone(manifest, zoneId, zc, clips);
  const assignments = buildAssignments(plan, zc, zoneId);
  const frames = SenderAgent.buildFrames(plan, clips, assignments);
  const dropKeys = buildDropKeys(plan, clips, assignments, zc);
  const linkCfg = buildLinkCfg(zc, dropKeys, timeScale);
  const maxEnd = Math.max(...plan.events.map(e => e.endMs), plan.testWindow[1]);
  const timelineSamples = Math.min(9600, msToSamples(maxEnd + 80) + 256);

  const paths = {
    peers: join(dir, 'peers.json'),
    ready: role => join(dir, `ready-${role}.json`),
    result: role => join(dir, `result-${role}.json`),
    job: role => join(dir, `job-${role}.json`),
  };

  const receiverJobs = {
    collector: {
      role: 'collector', artifactDir, peersPath: paths.peers,
      readyPath: paths.ready('collector'), resultPath: paths.result('collector'), durationMs,
    },
    capture: {
      role: 'capture', peersPath: paths.peers,
      readyPath: paths.ready('capture'), resultPath: paths.result('capture'), durationMs,
      spec: {
        zoneId, outputs: zone.outputs,
        receiver: { id: zc.receiver?.id ?? zone.calMic.boot, mode: zc.receiver?.mode ?? zone.calMic.mode, boot: zc.receiver?.boot ?? zone.calMic.boot },
        timelineSamples, originBenchUs,
        clockWidthUs: zc.receiver?.clockWidthUs ?? (zone.calMic.mode === 'stereo-separated' ? 20 : 60),
        acousticDelaySamples: zc.acoustic?.delaySamples ?? {},
        noiseAmp: zc.acoustic?.noiseAmp ?? 1,
        wiring: zc.wiring ?? 'normal',
        crosstalkGain: zc.crosstalkGain ?? 0.4,
        deadRoute: zc.deadRoute ?? zone.outputs[1],
        artifactDir,
      },
    },
    box: {
      role: 'box', peersPath: paths.peers,
      readyPath: paths.ready('box'), resultPath: paths.result('box'), durationMs,
      spec: {
        zoneId, outputs: zone.outputs,
        kind: zc.box?.kind ?? radiator?.mode ?? 'rtp-map',
        boot: zc.box?.boot ?? radiator?.boot ?? 'b7',
        mapWidthUs: zc.box?.mapWidthUs ?? 4,
        playoutDelaySamples: zc.box?.playoutDelaySamples ?? 16,
        routeSkewSamples: zc.box?.routeSkewSamples ?? {},
        ssrcRoutes: buildSsrcRoutes(plan, assignments, zone.outputs),
        originBenchUs, timeScale,
        reorderWaitMs: zc.box?.reorderWaitMs ?? 18,
        artifactDir,
      },
    },
    link: {
      role: 'link', timeScale, cfg: linkCfg,
      peersPath: paths.peers,
      readyPath: paths.ready('link'), resultPath: paths.result('link'), durationMs,
    },
  };

  for (const [role, job] of Object.entries(receiverJobs)) {
    await writeFile(paths.job(role), JSON.stringify(job, null, 2));
  }

  const stderr = [];
  const children = Object.keys(receiverJobs).map(role => spawnAgent(role, paths.job(role), stderr));
  let senderChild = null;
  try {
    const ready = {};
    for (const role of ['collector', 'capture', 'box', 'link']) {
      ready[role] = await waitForJsonFile(paths.ready(role), 20000);
    }
    await writeFile(paths.peers, JSON.stringify({
      collector: { host: HOST, port: ready.collector.port },
      capture: { host: HOST, port: ready.capture.port },
      box: { host: HOST, port: ready.box.port },
      link: { host: HOST, port: ready.link.port },
    }, null, 2));

    const senderJob = {
      role: 'sender', timeScale, tailMs: 400,
      target: { host: HOST, port: ready.link.port },
      frames: frames.map(f => ({ atMs: f.atMs, bufB64: f.buf.toString('base64') })),
      readyPath: paths.ready('sender'), resultPath: paths.result('sender'),
    };
    await writeFile(paths.job('sender'), JSON.stringify(senderJob, null, 2));
    senderChild = spawnAgent('sender', paths.job('sender'), stderr);
    const senderResult = await waitForJsonFile(paths.result('sender'), 20000);

    const results = {};
    for (const role of ['collector', 'capture', 'box', 'link']) {
      results[role] = await waitForJsonFile(paths.result(role), durationMs + 25000);
    }

    const capResult = results.capture;
    const tracks = [];
    for (const t of capResult.tracks ?? []) {
      const wav = await readWavFile(t.wavPath);
      tracks.push({ id: t.id, samples: wav.samples, frameAt: t.frameAt });
    }
    const boxEvidence = results.box.evidence;
    const streamReports = boxEvidence.streams.map(s => {
      const entry = Object.entries(assignments).find(([, a]) => a.ssrc === s.ssrc && a.boot === s.boot)
        ?? Object.entries(assignments).find(([, a]) => a.ssrc === s.ssrc);
      const eventId = entry?.[0] ?? null;
      const ev = plan.events.find(e => e.id === eventId) ?? null;
      return {
        streamId: s.key, eventId, kind: ev?.kind ?? null,
        boot: s.boot, ssrc: s.ssrc, routes: s.routes,
        tracker: { ...s.tracker, gapFrames: s.gapOutputFrames, gaps: s.gapOutputFrames ? [{ missing: s.gapOutputFrames }] : [] },
        late: s.late, gapOutputFrames: s.gapOutputFrames,
      };
    });

    const diagnosis = diagnoseZone({
      zone: zoneId, zoneOutputs: zone.outputs,
      receiverMode: capResult.receiver.mode, receiverId: capResult.receiver.id,
      plan, clips, tracks, maps: boxEvidence.maps, streamReports, reuseCoverage: [],
    });

    return {
      dir, diagnosis, plan, boxEvidence, capture: capResult,
      linkStats: results.link.stats, collectorMaps: results.collector.mapCount,
      sender: senderResult, stderr: stderr.join('\n'),
    };
  } finally {
    for (const c of children) { if (c && !c.killed) { try { c.kill('SIGTERM'); } catch { /* exit race */ } } }
    if (senderChild && !senderChild.killed) { try { senderChild.kill('SIGTERM'); } catch { /* noop */ } }
  }
}
