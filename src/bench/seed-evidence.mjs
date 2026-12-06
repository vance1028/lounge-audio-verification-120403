// Analysis of the SHIPPED raw records (data/inputs.json + assets/*.wav).
// These are the "已有原始记录" the duty desk can reuse: they pin the protocol
// facts (seq wrap, restart seq reuse, interleaved SSRCs, local reorder, clock
// interval widths) and the audio facts (one clean delayed match vs one mono
// overlay with competing peaks). The old records explicitly contain NO
// post-replacement acceptance fact for the new east box.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPO_ROOT, loadManifest } from '../domain/topology.mjs';
import { decodeRtp, unwrapTs } from '../core/rtp.mjs';
import { readWav } from '../core/wav.mjs';
import { bestMatch, crossCorrelate, findPeaks } from '../dsp/correlate.mjs';
import { resolveMapSample } from '../core/clock.mjs';

export async function analyzeSeedBundle({ manifest = null, repoRoot = REPO_ROOT } = {}) {
  const d = manifest ?? await loadManifest(join(repoRoot, 'data', 'inputs.json'));

  // ---- RTP records ---------------------------------------------------------
  const rtp = d.rtp.map((r, i) => {
    const pkt = decodeRtp(Buffer.from(r.hex, 'hex'));
    return {
      index: i, boot: r.boot, len: Buffer.from(r.hex, 'hex').length,
      seq: pkt.seq, ts: pkt.ts, ssrc: pkt.ssrc, marker: pkt.marker,
      samples: Array.from(pkt.samples),
    };
  });

  const wrapPair = {
    description: 'b7 同 boot 内序号 65535→0 自然回绕，timestamp +4',
    from: rtp[0], to: rtp[1],
    seqWrap: rtp[0].seq === 65535 && rtp[1].seq === 0,
    tsDelta: (rtp[1].ts - rtp[0].ts) >>> 0,
    sameSsrc: rtp[0].ssrc === rtp[1].ssrc,
  };
  const restartReuse = {
    description: 'b8 为重启后新 boot：序号重用为 0，timestamp=3 与 clockMap sampleAt=3 对齐',
    packet: rtp[2], mapSampleAt: d.clockMaps[1]?.sampleAt,
    seqReused: rtp[2].seq === 0,
    tsMatchesMap: rtp[2].ts === d.clockMaps[1]?.sampleAt,
    differentBootFromB7: rtp[2].boot !== rtp[1].boot,
  };
  const v6 = rtp.slice(3, 6);
  const reorder = {
    description: 'v6 同一 SSRC 三帧到达顺序 seq 22,24,23（局部重排），ts 3,11,7 仍按 4 递增',
    arrivalSeqs: v6.map(p => p.seq),
    arrivalTs: v6.map(p => p.ts),
    reordered: v6[1].seq - v6[2].seq === 1 && v6[0].seq < v6[2].seq,
    tsMonotonicBySeq: [3, 7, 11],
  };
  const interleavedSsrcs = {
    description: '两个 SSRC（…27 与 …28）的流在同一本地端口交错',
    ssrcs: [...new Set(rtp.map(p => p.ssrc))].map(s => '0x' + s.toString(16)),
  };

  // ---- Clock maps -----------------------------------------------------------
  const clockMaps = d.clockMaps.map(m => {
    const resolved = resolveMapSample(m, 0xffffff98); // anchor near b7 wrapped ts
    return {
      ...m,
      widthUs: m.elapsedUsec[1] - m.elapsedUsec[0],
      trust: (m.elapsedUsec[1] - m.elapsedUsec[0]) <= 50 ? 'trusted' : 'wide',
      resolvedSampleNearB7: resolved,
      nearB7PacketTs: m.boot === 'b7' ? rtp[0].ts : null,
    };
  });

  // ---- Audio correlations ---------------------------------------------------
  const audio = [];
  for (const s of d.sources) {
    const srcBuf = await readFile(join(repoRoot, s.file));
    const capBuf = await readFile(join(repoRoot, s.capture));
    const src = readWav(srcBuf);
    const cap = readWav(capBuf);
    const match = bestMatch(src.samples, cap.samples);
    const corr = crossCorrelate(src.samples, cap.samples);
    const peaks = findPeaks(corr, { minScore: 0.3 }).slice(0, 5);
    audio.push({
      sourceId: s.id, sourceFile: s.file, captureFile: s.capture,
      sourceSamples: src.samples.length, captureSamples: cap.samples.length,
      best: { lag: match.lag, score: round(match.score), gain: round(match.gain, 3), unique: match.unique, verdict: match.verdict, margin: round(match.margin) },
      peaks: peaks.map(p => ({ lag: p.lag, score: round(p.score) })),
      interpretation: interpret(s.id, match, peaks),
    });
  }

  // ---- Windows --------------------------------------------------------------
  const windows = {
    program: d.programWindows,
    test: d.testWindows,
    overlaps: findWindowOverlaps(d),
    crossFact: d.programWindows[1].range[0] < d.testWindows[0].range[0],
  };

  return {
    generatedAt: new Date().toISOString(),
    repoRoot,
    rtp: { records: rtp, wrapPair, restartReuse, reorder, interleavedSsrcs },
    clockMaps,
    audio,
    windows,
    conclusions: buildConclusions({ wrapPair, restartReuse, reorder, clockMaps, audio }),
  };
}

function interpret(sourceId, match, peaks) {
  if (sourceId === 'chirp') {
    return match.unique
      ? `干净回采：唯一强峰 lag=${match.lag} 样本（${(match.lag * 0.125).toFixed(2)}ms），r=${match.score.toFixed(3)}，可作为延迟/接线比对的合格原始见证`
      : `chirp 匹配峰 r=${match.score.toFixed(3)} 但存在竞争峰`;
  }
  return `ping 在单通道叠加记录中的最佳峰 r=${match.score.toFixed(3)}、lag=${match.lag}，且有 ${peaks.slice(1, 3).length} 个竞争峰；叠加快照不能据相关峰直接签验，需要隔离/分时/复用`;
}

function findWindowOverlaps(d) {
  const out = [];
  for (const p of d.programWindows) {
    for (const t of d.testWindows) {
      if (p.zone !== t.zone) continue;
      const lo = Math.max(p.range[0], t.range[0]);
      const hi = Math.min(p.range[1], t.range[1]);
      if (lo < hi) out.push({ zone: p.zone, overlapMs: [lo, hi] });
    }
  }
  return out;
}

function buildConclusions(f) {
  const c = [];
  c.push('RTP 层必须按 (boot,ssrc) 维护序号/时间戳解绕：b7 记录验证 16 位序号自然回绕；b8 验证重启后序号重用且不能与 b7 混用同一时间参考。');
  c.push('v6 记录的到达顺序 22,24,23 证明局部重排真实存在；盒端必须按时间戳重组且每流独立泵出，晚到参考帧不得阻塞播报流。');
  c.push(`时钟映射不确定区间：b7 宽 ${f.clockMaps[0]?.widthUs}us（高可信），b8 宽 ${f.clockMaps[1]?.widthUs}us（较宽，需更保守的共同时间判定）。`);
  const chirp = f.audio[0];
  const ping = f.audio[1];
  c.push(`音频实证：${chirp.sourceId}→${chirp.captureFile} 唯一峰 lag=${chirp.best.lag} r=${chirp.best.score}；${ping.sourceId}→${ping.captureFile} 最佳仅 r=${ping.best.score} 且多峰，触发 ambiguous 闸门。`);
  c.push('旧测试文件不含换盒后验收事实；它们只能作为未受换盒影响区域的可复用见证，不能充当新 BX8 的交付证据。');
  return c;
}

function round(v, d = 3) {
  const p = 10 ** d;
  return Math.round(v * p) / p;
}

/** Witness records to register in an EvidenceStore for the duty desk query. */
export function seedWitnessRecords(analysis) {
  const abs = p => join(analysis.repoRoot, p);
  const aChirp = analysis.audio.find(a => a.sourceId === 'chirp');
  const aPing = analysis.audio.find(a => a.sourceId === 'ping');
  return [
    {
      id: 'seed-rtp-b7-wrap', kind: 'seed-rtp', zone: 'east',
      title: '种子 RTP：b7 序号 65535→0 回绕记录',
      path: join(analysis.repoRoot, 'data', 'inputs.json'),
      tags: ['seed', 'rtp-wrap', 'b7'],
      facts: { wrap: analysis.rtp.wrapPair },
      coversClips: [],
    },
    {
      id: 'seed-rtp-b8-restart', kind: 'seed-rtp', zone: 'east',
      title: '种子 RTP：b8 重启后序号重用（seq=0,ts=3）',
      path: join(analysis.repoRoot, 'data', 'inputs.json'),
      tags: ['seed', 'restart-reuse', 'b8'],
      facts: { restart: analysis.rtp.restartReuse },
      coversClips: [],
    },
    {
      id: 'seed-rtp-v6-reorder', kind: 'seed-rtp', zone: '*',
      title: '种子 RTP：v6 同端口双流与局部重排 22,24,23',
      path: join(analysis.repoRoot, 'data', 'inputs.json'),
      tags: ['seed', 'reorder', 'interleaved'],
      facts: { reorder: analysis.rtp.reorder, interleaved: analysis.rtp.interleavedSsrcs },
      coversClips: [],
    },
    {
      id: 'seed-clock-map-b7', kind: 'clock-map', zone: 'east',
      title: '种子时钟映射 b7（sampleAt=0xFFFFFFF8，区间 4us，route=eL）',
      path: join(analysis.repoRoot, 'data', 'inputs.json'),
      tags: ['seed', 'clock-map', 'b7', 'trusted'],
      facts: { map: analysis.clockMaps[0] },
      coversClips: [],
    },
    {
      id: 'seed-clock-map-b8', kind: 'clock-map', zone: 'east',
      title: '种子时钟映射 b8（sampleAt=3，区间 100us，route=eL）',
      path: join(analysis.repoRoot, 'data', 'inputs.json'),
      tags: ['seed', 'clock-map', 'b8', 'wide'],
      facts: { map: analysis.clockMaps[1] },
      coversClips: [],
    },
    {
      id: 'seed-audio-chirp-clean', kind: 'raw-capture', zone: '*',
      title: '原始记录：chirp 干净延迟回采（lag=17, r=0.999）',
      path: abs('assets/delayed-chirp.wav'),
      sourcePath: abs('assets/chirp.wav'),
      tags: ['seed', 'clean-match', 'global-reference', '延迟比对'],
      facts: { best: aChirp.best, peaks: aChirp.peaks, sourceFile: aChirp.sourceFile, captureFile: aChirp.captureFile },
      coversClips: ['chirp'],
      coversRoutes: ['wL', 'wR', 'eL', 'eR'],
    },
    {
      id: 'seed-audio-ping-overlay', kind: 'raw-capture', zone: '*',
      title: '原始记录：ping+chirp 单通道叠加（多竞争峰，不可直接签验）',
      path: abs('assets/combined.wav'),
      sourcePath: abs('assets/ping.wav'),
      tags: ['seed', 'mono-overlay', 'ambiguous-example', 'global-reference'],
      facts: { best: aPing.best, peaks: aPing.peaks, sourceFile: aPing.sourceFile, captureFile: aPing.captureFile },
      coversClips: ['ping', 'chirp'],
      coversRoutes: ['wL', 'wR', 'eL', 'eR'],
    },
  ];
}

export async function registerSeedWitnesses(store) {
  const analysis = await analyzeSeedBundle();
  const recs = seedWitnessRecords(analysis);
  for (const r of recs) await store.addWitness(r);
  return { analysis, count: recs.length };
}

// Re-export for convenience in tests/CLI.
export { unwrapTs };
