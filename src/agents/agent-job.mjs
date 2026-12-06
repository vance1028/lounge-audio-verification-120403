// Standalone agent process entry used by `node src/cli.mjs agent <role> --job`.
// Each role runs one independent Node process with its own UDP sockets and
// writes a JSON result file when its job duration elapses.
//
// Port coordination is two-phase: every agent binds an ephemeral port and
// writes its actual endpoint to `readyPath`; the parent orchestrator collects
// the ready ports, writes `peersPath`, and each agent applies its peer
// addresses once the peers file appears. This keeps the processes genuinely
// independent while still wiring a real loopback UDP chain.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { SenderAgent } from './sender.mjs';
import { LinkAgent } from './link.mjs';
import { BoxAgent } from './box.mjs';
import { CaptureAgent } from './capture.mjs';
import { ClockCollector } from './clock-collector.mjs';
import { ScenarioClock, defaultSleep } from '../core/scenario.mjs';

export async function runAgentJob(role, jobPath) {
  const job = JSON.parse(await readFile(jobPath, 'utf8'));
  if (job.resultPath) await mkdir(dirname(job.resultPath), { recursive: true });
  if (job.readyPath) await mkdir(dirname(job.readyPath), { recursive: true });

  switch (role) {
    case 'collector': return runCollector(job);
    case 'capture': return runCapture(job);
    case 'box': return runBox(job);
    case 'link': return runLink(job);
    case 'sender': return runSender(job);
    default:
      throw new Error(`unknown agent role ${role}`);
  }
}

async function writeResult(job, result) {
  if (job.resultPath) await writeFile(job.resultPath, JSON.stringify(result, null, 2));
}

async function writeReady(job, info) {
  if (job.readyPath) await writeFile(job.readyPath, JSON.stringify(info));
}

async function waitForPeers(job, { timeoutMs = 15000 } = {}) {
  if (!job.peersPath) return null;
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(job.peersPath) && Date.now() < deadline) await defaultSleep(20);
  if (!existsSync(job.peersPath)) throw new Error(`timed out waiting for peers ${job.peersPath}`);
  return JSON.parse(await readFile(job.peersPath, 'utf8'));
}

async function runCollector(job) {
  const c = new ClockCollector({ port: job.port ?? 0, artifactDir: job.artifactDir ?? null });
  await c.start();
  await writeReady(job, { role: 'collector', port: c.boundPort });
  await waitForPeers(job);
  await defaultSleep(job.durationMs ?? 5000);
  const maps = c.maps;
  await c.close();
  await writeResult(job, { role: 'collector', port: c.boundPort, mapCount: maps.length, maps });
}

async function runCapture(job) {
  const cap = new CaptureAgent(job.spec);
  await cap.start();
  await writeReady(job, { role: 'capture', port: cap.boundPort });
  await waitForPeers(job);
  await defaultSleep(job.durationMs ?? 5000);
  const ev = await cap.finalize();
  await cap.close();
  await writeResult(job, {
    role: 'capture',
    port: cap.boundPort,
    receiver: ev.receiver,
    meta: ev.meta,
    tracks: ev.tracks.map(t => ({ id: t.id, frameAt: t.frameAt, samplesLength: t.samples.length, wavPath: ev.meta.tracks.find(m => m.id === t.id)?.wavPath ?? null })),
  });
}

async function runBox(job) {
  const box = new BoxAgent(job.spec);
  await box.start();
  await writeReady(job, { role: 'box', port: box.boundPort });
  const peers = await waitForPeers(job);
  if (peers) {
    if (peers.capture) box.setTapTarget(peers.capture.host ?? '127.0.0.1', peers.capture.port);
    if (peers.collector) box.setMapTarget(peers.collector.host ?? '127.0.0.1', peers.collector.port);
  }
  await defaultSleep(job.durationMs ?? 5000);
  box.markSenderDone();
  await box.drain({ timeoutMs: 3000 });
  const evidence = box.evidence();
  await box.close();
  await writeResult(job, { role: 'box', port: box.boundPort, evidence });
}

async function runLink(job) {
  const clock = new ScenarioClock({ timeScale: job.timeScale ?? 1 });
  const link = new LinkAgent({ cfg: job.cfg ?? {}, scenarioClock: clock });
  await link.start();
  await writeReady(job, { role: 'link', port: link.boundPort });
  const peers = await waitForPeers(job);
  if (peers?.box) link.setUpstream(peers.box.host ?? '127.0.0.1', peers.box.port);
  else if (job.upstream) link.setUpstream(job.upstream.host ?? '127.0.0.1', job.upstream.port);
  await defaultSleep(job.durationMs ?? 5000);
  await link.drain({ timeoutMs: 3000 });
  const stats = { ...link.stats };
  await link.close();
  await writeResult(job, { role: 'link', port: link.boundPort, stats });
}

async function runSender(job) {
  const sender = new SenderAgent();
  await sender.start();
  await writeReady(job, { role: 'sender', port: sender.address.port });
  const target = job.target ?? (await waitForPeers(job))?.link;
  if (!target) throw new Error('sender has no target');
  sender.setTarget(target.host ?? '127.0.0.1', target.port);
  const clock = new ScenarioClock({ timeScale: job.timeScale ?? 1 });
  for (const f of job.frames ?? []) {
    await clock.waitUntil(f.atMs);
    sender.sendBuffer(Buffer.from(f.bufB64, 'base64'));
    await defaultSleep(0);
  }
  await defaultSleep(job.tailMs ?? 300);
  const sent = sender.sent;
  await sender.close();
  await writeResult(job, { role: 'sender', sent });
}
