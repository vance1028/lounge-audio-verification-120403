#!/usr/bin/env node
// Lounge audio verification bench — command line entry point.
//
// Commands:
//   demo [--profile <id>] [--all] [--timeScale <n>] [--root <dir>] [--json]
//   seed                         Analyze and print the shipped raw records
//   profiles                     List scenario profiles
//   query --zone <z> [--channel <c>] [--root <dir>]
//   ingest <roundId> [--zone <z>] [--root <dir>]
//   serve [--port <n>] [--host <h>] [--root <dir>]
//   agent <sender|link|box|capture|collector> --job <file>
//   inspect [path]               Legacy materials catalog (scripts/catalog)

import { mkdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { EvidenceStore, DEFAULT_STORE_ROOT } from './evidence/store.mjs';
import { loadManifest, loadProfile, listProfileIds } from './domain/topology.mjs';
import { registerDefaultWitnesses } from './domain/default-witnesses.mjs';
import { buildClipLibrary } from './core/synth.mjs';
import { runRound, ingestRoundCapture } from './bench/runtime.mjs';
import { analyzeSeedBundle } from './bench/seed-evidence.mjs';
import { buildNextQuery } from './domain/query.mjs';

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'demo': return cmdDemo(rest);
    case 'seed': return cmdSeed(rest);
    case 'profiles': return cmdProfiles();
    case 'query': return cmdQuery(rest);
    case 'ingest': return cmdIngest(rest);
    case 'serve': return cmdServe(rest);
    case 'agent': return cmdAgent(rest);
    case 'inspect': {
      const { spawnSync } = await import('node:child_process');
      const args = [new URL('../scripts/catalog.mjs', import.meta.url).pathname, ...rest];
      const r = spawnSync(process.execPath, args, { stdio: 'inherit' });
      process.exitCode = r.status ?? 0;
      return;
    }
    case undefined:
    case '--help':
    case '-h':
      printHelp();
      return;
    default:
      console.error(`未知命令: ${command}\n`);
      printHelp();
      process.exitCode = 2;
  }
}

function printHelp() {
  console.log(`酒廊音频接线与分区交付台架 (Node.js ${process.version}, 仅标准库)

用法:
  node src/cli.mjs demo [--profile east-normal] [--all] [--timeScale 0.05] [--root var/bench] [--json]
  node src/cli.mjs seed
  node src/cli.mjs profiles
  node src/cli.mjs query --zone east [--channel eL] [--root var/bench] [--json]
  node src/cli.mjs ingest <roundId> [--zone east] [--root var/bench]
  node src/cli.mjs serve [--port 8787] [--host 127.0.0.1] [--root var/bench]
  node src/cli.mjs agent <role> --job job.json
  node src/cli.mjs inspect [inputs.json]
`);
}

function parseFlags(rest, options) {
  return parseArgs({ args: rest, options, allowPositionals: true, strict: false });
}

async function openStore(root) {
  const store = new EvidenceStore(root ?? DEFAULT_STORE_ROOT);
  await store.init();
  await registerDefaultWitnesses(store);
  return store;
}

async function cmdDemo(rest) {
  const { values, positionals } = parseFlags(rest, {
    profile: { type: 'string' }, all: { type: 'boolean', default: false },
    timeScale: { type: 'string' }, root: { type: 'string' }, json: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
  });
  const root = values.root ?? DEFAULT_STORE_ROOT;
  await mkdir(root, { recursive: true });
  const store = await openStore(root);
  const manifest = await loadManifest();
  const clips = await buildClipLibrary();
  const timeScale = values.timeScale ? Number(values.timeScale) : 1;

  let ids;
  if (values.profile) ids = [values.profile];
  else if (values.all) ids = await listProfileIds();
  else ids = ['east-normal'];

  const results = [];
  const failures = [];
  for (const id of ids) {
    try {
      const profile = await loadProfile(id);
      const report = await runRound(profile, {
        store, manifest, clips, timeScale,
        lateCapture: !!profile.lateCapture,
        onEvent: e => { if (process.env.LOUNGE_VERBOSE) events.push(e); },
      });
      if (profile.lateCapture && report.status === 'awaiting-capture') {
        const zoneId = report.zoneOrder[0];
        await ingestRoundCapture(store, report.id, zoneId, clips);
        results.push(await store.getRound(report.id));
      } else {
        results.push(report);
      }
      if (!values.json) printRoundSummary(results[results.length - 1]);
    } catch (err) {
      failures.push({ profile: id, error: `${err.message}\n${err.stack?.split('\n').slice(0, 4).join('\n')}` });
      console.error(`剖面 ${id} 失败: ${err.message}`);
    }
  }

  if (values.json) {
    console.log(JSON.stringify({
      failures,
      results: results.map(r => ({
        id: r.id, profileId: r.profileId, status: r.status,
        acceptance: r.acceptance,
        phases: r.phases.map(p => ({ zone: p.zone, category: p.pairDiagnosis?.category ?? null, deliverable: p.pairDiagnosis?.deliverable ?? false, summary: p.pairDiagnosis?.summary ?? null })),
      })),
    }, null, 2));
  } else {
    console.log('\n=== 剖面判定汇总 ===');
    for (const r of results) {
      for (const p of r.phases) {
        const d = p.pairDiagnosis;
        console.log(`${r.profileId.padEnd(26)} ${p.zone.padEnd(5)} ${(d?.category ?? 'awaiting').padEnd(22)} deliverable=${d?.deliverable ? 'YES' : 'no'}`);
      }
    }
    for (const f of failures) console.log(`FAILED ${f.profile}: ${f.error.split('\n')[0]}`);
    console.log(`\n证据与报告目录: ${root}/rounds/<roundId>/`);
    console.log(`值班台: npm start 后打开 http://127.0.0.1:8787/`);
  }
  if (failures.length) process.exitCode = 1;
  return results;
}

function printRoundSummary(r) {
  console.log(`\n■ 轮次 ${r.id}  剖面 ${r.profileId}  状态 ${r.status}`);
  for (const p of r.phases) {
    const d = p.pairDiagnosis;
    console.log(`  [${p.zone}] 连线=${p.wiring} 接收机=${p.capture?.receiver?.id}/${p.capture?.receiver?.mode}`);
    for (const line of p.decisionLines ?? []) console.log(`    调度: ${line}`);
    if (d) {
      console.log(`    判定: ${d.category} — ${d.summary}`);
      if (d.deviation) console.log(`    共同时间偏差: ${d.deviation.estimateSamples} 样本 / ${d.deviation.estimateUs}us, 区间 ${JSON.stringify(d.deviation.intervalUs)}`);
      for (const f of d.findings ?? []) console.log(`    · [${f.severity}] ${f.code}: ${f.message}`);
      for (const a of d.actions ?? []) console.log(`    → 行动: ${a}`);
    } else {
      console.log('    判定: 等待迟到回采补析');
    }
    console.log(`    产物: ${(p.artifacts ?? []).map(a => a.split('/').pop()).join(', ')}`);
  }
  console.log(`  交付: ${r.acceptance?.deliverable ? '可交付（含实收证据）' : '不可交付'}`);
}

async function cmdSeed(rest) {
  const { values } = parseFlags(rest, { json: { type: 'boolean', default: false } });
  const analysis = await analyzeSeedBundle();
  if (values.json) {
    console.log(JSON.stringify(analysis, null, 2));
    return;
  }
  console.log('== RTP 原始记录 ==');
  console.log(`b7 回绕: seq ${analysis.rtp.wrapPair.from.seq}→${analysis.rtp.wrapPair.to.seq}, tsDelta=${analysis.rtp.wrapPair.tsDelta}, sameSsrc=${analysis.rtp.wrapPair.sameSsrc}`);
  console.log(`b8 重启重用: seq=${analysis.rtp.restartReuse.packet.seq}, ts=${analysis.rtp.restartReuse.packet.ts}, 与 map sampleAt 对齐=${analysis.rtp.restartReuse.tsMatchesMap}`);
  console.log(`v6 重排到达 seq: ${analysis.rtp.reorder.arrivalSeqs.join(',')}；交错 SSRC: ${analysis.rtp.interleavedSsrcs.ssrcs.join(', ')}`);
  console.log('\n== 时钟映射 ==');
  for (const m of analysis.clockMaps) console.log(`boot=${m.boot} sampleAt=${m.sampleAt} elapsedUsec=${JSON.stringify(m.elapsedUsec)} width=${m.widthUs}us trust=${m.trust} route=${m.outputRoute}`);
  console.log('\n== 音频相关 ==');
  for (const a of analysis.audio) {
    console.log(`${a.sourceId}→${a.captureFile}: best lag=${a.best.lag} r=${a.best.score} unique=${a.best.unique} peaks=[${a.peaks.map(p => `${p.lag}:${p.score}`).join(' ')}]`);
    console.log(`  ${a.interpretation}`);
  }
  console.log('\n== 结论 ==');
  for (const c of analysis.conclusions) console.log('· ' + c);
}

async function cmdProfiles() {
  const ids = await listProfileIds();
  for (const id of ids) {
    const p = await loadProfile(id);
    console.log(`${id.padEnd(28)} ${p.title ?? ''}`);
  }
}

async function cmdQuery(rest) {
  const { values } = parseFlags(rest, {
    zone: { type: 'string' }, channel: { type: 'string' },
    root: { type: 'string' }, json: { type: 'boolean', default: true },
  });
  const store = await openStore(values.root ?? DEFAULT_STORE_ROOT);
  const manifest = await loadManifest();
  const state = await store.getState();
  const clips = await buildClipLibrary();
  const q = await buildNextQuery(store, manifest, state, { zone: values.zone, channel: values.channel, clips });
  if (values.json === false) {
    console.log(JSON.stringify(q, null, 2));
    return;
  }
  console.log(JSON.stringify(q, null, 2));
}

async function cmdIngest(rest) {
  const { values, positionals } = parseFlags(rest, { zone: { type: 'string' }, root: { type: 'string' } });
  const roundId = positionals[0];
  if (!roundId) { console.error('用法: ingest <roundId> [--zone east]'); process.exitCode = 2; return; }
  const store = await openStore(values.root ?? DEFAULT_STORE_ROOT);
  const clips = await buildClipLibrary();
  const report = await ingestRoundCapture(store, roundId, values.zone, clips);
  for (const p of report.phases) {
    console.log(`${p.zone}: ${p.pairDiagnosis?.category} deliverable=${p.pairDiagnosis?.deliverable} — ${p.pairDiagnosis?.summary}`);
  }
}

async function cmdServe(rest) {
  const { values } = parseFlags(rest, {
    port: { type: 'string', default: '8787' }, host: { type: 'string', default: '127.0.0.1' },
    root: { type: 'string' },
  });
  const { startServer } = await import('./server.mjs');
  const server = await startServer({ port: Number(values.port), host: values.host, root: values.root ?? DEFAULT_STORE_ROOT });
  console.log(`值班台服务已启动: http://${values.host}:${server.port}/  (证据库 ${server.store.root})`);
}

async function cmdAgent(rest) {
  const { values } = parseFlags(rest, { job: { type: 'string' } }, { strict: true });
  const role = rest[0];
  if (!values.job) { console.error('agent 需要 --job <file>'); process.exitCode = 2; return; }
  const { runAgentJob } = await import('./agents/agent-job.mjs');
  await runAgentJob(role, values.job);
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
