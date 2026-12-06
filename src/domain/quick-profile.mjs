// Build a runnable profile from the duty desk's CURRENT device wiring state.
// The desk starts a real check "按当前设备连线"; the operator may have set the
// wiring matrix (normal / reversed / crosstalk / one-dead) or swapped a
// receiver, and this profile encodes exactly that topology with the canonical
// reference arrangement for each receiver capability.

import { zoneById, radiatorForZone } from './topology.mjs';

export function buildQuickProfile(manifest, state = {}, opts = {}) {
  const zoneOrder = opts.zoneOrder?.length ? opts.zoneOrder : manifest.zones.map(z => z.id);
  const zones = {};
  const seedBase = opts.seed ?? (Date.now() % 100000);

  for (const zid of zoneOrder) {
    const z = zoneById(manifest, zid);
    const rad = radiatorForZone(manifest, zid);
    const wiring = opts.wiring?.[zid] ?? state.wiring?.[zid] ?? 'normal';
    const receiverId = opts.receivers?.[zid] ?? state.receivers?.[zid] ?? z.calMic.boot;
    const delayMap = Object.fromEntries(z.outputs.map(o => [o, 2]));

    if (z.calMic.mode === 'stereo-separated') {
      zones[zid] = {
        box: {
          kind: rad?.mode === 'legacy-offset' ? 'legacy-offset' : 'rtp-map',
          boot: rad?.boot ?? 'b7',
          mapWidthUs: rad?.boot === 'b8' ? 100 : 4,
          playoutDelaySamples: 16,
        },
        receiver: { id: receiverId, mode: 'stereo-separated', boot: z.calMic.boot, clockWidthUs: 20 },
        wiring,
        acoustic: { delaySamples: delayMap, noiseAmp: 1 },
        link: { delayUs: 1200, jitterUs: 150, reorder: true, reorderWindowMs: 6, seed: seedBase + zid.length },
        program: { id: `${zid}-quick-program`, clip: 'ann-1' },
        references: [
          { id: `${zid}-quick-L`, clip: 'chirp', route: z.outputs[0], group: 'pair' },
          { id: `${zid}-quick-R`, clip: 'ping', route: z.outputs[1], group: 'pair' },
        ],
      };
    } else {
      zones[zid] = {
        box: { kind: 'legacy-offset', boot: rad?.boot ?? 'd2', playoutDelaySamples: 16 },
        receiver: { id: receiverId, mode: 'mono', boot: z.calMic.boot, clockWidthUs: 60 },
        wiring,
        // West's box was not replaced; the commissioned baseline stays valid.
        ...(zid === 'west' && state.useBaselineReuse !== false ? { reuse: ['west-baseline-LR'] } : {}),
        acoustic: { delaySamples: delayMap, noiseAmp: 1 },
        link: { delayUs: 600, jitterUs: 80, seed: seedBase + zid.length },
        program: { id: `${zid}-quick-program`, clip: 'ann-2' },
        references: [
          { id: `${zid}-quick-probe-L`, clip: 'm-wL', route: z.outputs[0] },
          { id: `${zid}-quick-probe-R`, clip: 'm-wR', route: z.outputs[1] },
        ],
      };
    }
    // Raw fault/scenario overrides from the API (restart, congestion, link...).
    if (opts.faults?.[zid]) Object.assign(zones[zid], opts.faults[zid]);
  }

  return {
    id: `quick-${Date.now().toString(36)}`,
    title: '值班台即时检查（按当前连线与接收机）',
    description: '由值班台当前设备状态生成；顺序开放所选区域。',
    zoneOrder,
    timeScale: opts.timeScale ?? 1,
    zones,
  };
}
