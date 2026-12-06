// Scenario pacing clock. The bench timeline is expressed in scenario
// milliseconds (the windows in data/inputs.json). Wall waiting is compressed
// by `timeScale` so the full synthetic round runs quickly in tests while the
// real UDP sockets and timer-driven link still exercise genuine networking.

export class ScenarioClock {
  constructor({ timeScale = 1, nowHr = () => Number(process.hrtime.bigint() / 1_000_000n) } = {}) {
    this.timeScale = timeScale;
    this._hr = nowHr; // wall milliseconds
    this.startWallMs = this._hr();
  }

  /** Scenario elapsed milliseconds (may run faster than wall time). */
  nowMs() {
    return (this._hr() - this.startWallMs) / Math.max(1e-6, this.timeScale);
  }

  /** Wall ms that correspond to a scenario-ms offset from start. */
  wallDelayMs(scenarioDeltaMs) {
    return Math.max(0, scenarioDeltaMs * this.timeScale);
  }

  /** Wait until the scenario clock reaches `targetMs` (wall-sleep scaled). */
  async waitUntil(targetMs, { sleep = defaultSleep } = {}) {
    const delta = targetMs - this.nowMs();
    if (delta > 0) await sleep(this.wallDelayMs(delta));
  }

  /** Sleep for a scenario duration. */
  async sleepScenario(ms, opts) {
    await defaultSleep(this.wallDelayMs(ms));
  }
}

export function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

/** Deterministic seeded RNG. */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
