import { describe, expect, test } from "vitest";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { clockConfig, engineConfig } from "../../src/core/config.js";
import { openingUncertaintyProblems } from "../../src/core/engine/opening-binding.js";
import type { Clock, TimeTransport } from "../../src/core/ports.js";
import { observeSpin, spinWakeClock, type SpinSample } from "../../src/testhaken/test-hooks.js";

/** Präzises Warten braucht keinen Transport; jede Messung wäre hier ein Fehler. */
const noTransport = {} as unknown as TimeTransport;
const probe = clockProbeFor("http://127.0.0.1/");

/**
 * Simulierte Uhr mit grobem Timer: `sleepUntil` wacht um `jitter` Sekunden zu spät auf (Windows-Timer ~1–16 ms, 04 §4.3).
 * `now()` rückt bei jedem Aufruf um `tick` vor (Spin auf der monotonen Uhr).
 */
class JitterClock implements Clock {
  time = 0;
  constructor(private readonly jitter: number, private readonly tick = 0.00001) {}
  now(): number {
    this.time += this.tick;
    return this.time;
  }
  async sleepUntil(deadline: number): Promise<void> {
    this.time = Math.max(this.time, deadline + this.jitter);
  }
}

const lateness = async (spinLead: number, jitter: number): Promise<number> => {
  const saved = clockConfig.spinLead;
  (clockConfig as { spinLead: number }).spinLead = spinLead;
  try {
    return await new ClockService(new JitterClock(jitter), noTransport, probe).waitPrecisely(100);
  } finally {
    (clockConfig as { spinLead: number }).spinLead = saved;
  }
};

/** Grenze für die Median-Verspätung des echten Spins (unverändert seit LB-SPIN30). */
const spinMedianLimitMs = 2;
/** LB-FLAKE-SPIN: höchstens zwei Messblöcke (ein Wiederholungsversuch), Kriterium unverändert. */
const spinMeasureBlocks = 2;
/** Leerlauf-Probe: so lang wie ein Spin (spinLead), fünf Fenster wie fünf Spins. */
const probeWindowMs = clockConfig.spinLead * 1000;
const probeWindows = 5;

/** Fünf echte präzise Wartevorgänge (100 ms) mit gemessener Weckzeit. */
async function measureSpins(): Promise<SpinSample[]> {
  const wake = spinWakeClock(new EngineClock());
  const service = new ClockService(wake.clock, noTransport, probe);
  const spins: SpinSample[] = [];
  const observed = observeSpin(service, (spin) => spins.push(spin), wake.wokeAt);
  const clock = new EngineClock();
  for (let index = 0; index < 5; index++) {
    await observed.waitPrecisely(clock.now() + 0.1);
  }
  await observed.settle();
  return spins;
}

/**
 * Misst die Umgebung ohne Code unter Test: Busy-Schleife über `probeWindowMs` (wie ein Spin), größte Lücke zwischen zwei
 * Uhrablesungen = Verdrängung des Prozesses in diesem Fenster. Median über fünf Fenster, wie das Kriterium.
 */
function idlePreemptionMs(): { readonly medianMs: number; readonly windowsMs: readonly number[] } {
  const windowsMs: number[] = [];
  for (let window = 0; window < probeWindows; window++) {
    const start = performance.now();
    let last = start;
    let gap = 0;
    while (last - start < probeWindowMs) {
      const now = performance.now();
      gap = Math.max(gap, now - last);
      last = now;
    }
    windowsMs.push(gap);
  }
  const sorted = [...windowsMs].sort((a, b) => a - b);
  return { medianMs: sorted[Math.floor(sorted.length / 2)]!, windowsMs };
}

describe("LB-SPIN30 (D-332): spinLead 30 ms", () => {
  test("zentraler Wert 30 ms, im Plan-Band 30–50 ms (04 §4.3 Z. 137)", () => {
    expect(clockConfig.spinLead).toBe(0.03);
    expect(clockConfig.spinLead).toBeGreaterThanOrEqual(0.03);
    expect(clockConfig.spinLead).toBeLessThanOrEqual(0.05);
  });

  test("ε-Invariante (opening-binding.ts): weiter erfüllt, kleinerer spinLead verschärft keine Schranke", () => {
    expect(openingUncertaintyProblems()).toEqual([]);
    const required = (spinLead: number) => {
      // Kleinste ε, die die Invariante erfüllt, bei sonst gleicher Konfiguration (Halbierung, 1 µs genau).
      let low = 0;
      let high = 10;
      while (high - low > 1e-6) {
        const mid = (low + high) / 2;
        if (openingUncertaintyProblems({ ...engineConfig, openingUncertainty: mid }, { ...clockConfig, spinLead }).length === 0) high = mid;
        else low = mid;
      }
      return high;
    };
    expect(required(0.03)).toBeLessThan(required(0.04));
    expect(required(0.03)).toBeLessThanOrEqual(engineConfig.openingUncertainty);
  });

  test("Präzision im Fake: Timer bis 16 ms zu spät → Verspätung wie mit 40 ms (praktisch 0), erst ab Timerfehler > spinLead schlechter", async () => {
    for (const jitterMs of [0, 1, 4, 8, 16, 29]) {
      const with30 = await lateness(0.03, jitterMs / 1000);
      const with40 = await lateness(0.04, jitterMs / 1000);
      expect(with30, `Timer +${jitterMs} ms`).toBeLessThan(0.0001);
      expect(with30 - with40, `Timer +${jitterMs} ms`).toBeLessThan(0.0001);
    }
    // Gegenprobe: Timerfehler über spinLead verspätet um den Überhang (Grund für die Untergrenze 30 ms, D-332).
    expect(await lateness(0.03, 0.035)).toBeCloseTo(0.005, 3);
  });

  test("echte Uhr: Spin (Weckzeit bis Frist) ≤ 30 ms + Toleranz, Verspätung klein, gemessen statt gerechnet", async (ctx) => {
    // LB-FLAKE-SPIN (D-356): Grenzen unverändert. Last-unabhängige Pflichten prüft jeder Messblock hart; nur der Median
    // (< 2 ms) hängt an fremder Last. Dafür höchstens zwei Messblöcke, danach entscheidet eine Leerlauf-Probe. „Nicht
    // aussagekräftig“ (skip mit Grund) nur, wenn beides gilt: (1) schon die Umgebung verdrängt einen 30-ms-Spin im Median
    // um ≥ 2 ms, und (2) mindestens ein Spin traf die Frist trotzdem auf < 2 ms (der Code kann es, nur die Last stört).
    // Ein systematisch später Spin (jede Verspätung ≥ 2 ms) bleibt also auch unter Last rot.
    const results: { medianMs: number; latenessMs: number[] }[] = [];
    for (let block = 0; block < spinMeasureBlocks; block++) {
      const spins = await measureSpins();
      expect(spins).toHaveLength(5);
      expect(spins.every((spin) => spin.measured)).toBe(true);
      // Der grobe Schlaf endet nie vor Frist − spinLead (EngineClock schläft bis zum Ziel), also ist der Spin höchstens 30 ms.
      expect(Math.max(...spins.map((spin) => spin.spinMs))).toBeLessThanOrEqual(clockConfig.spinLead * 1000 + 0.5);
      const sorted = spins.map((spin) => spin.latenessMs).sort((a, b) => a - b);
      expect(sorted[0]!).toBeGreaterThanOrEqual(0);
      results.push({ medianMs: sorted[2]!, latenessMs: sorted });
      // Median: Spin endet an der Frist; Ausreißer nur durch Verdrängung des Prozesses.
      if (sorted[2]! < spinMedianLimitMs) return;
    }
    const preemption = idlePreemptionMs();
    const bestMs = Math.min(...results.flatMap((result) => result.latenessMs));
    const report = `Median-Verspätung je Block ${results.map((result) => result.medianMs.toFixed(2)).join(" / ")} ms, ` +
      `kleinste ${bestMs.toFixed(2)} ms; ` +
      `Leerlauf-Probe: Verdrängung eines ${probeWindowMs}-ms-Spins im Median ${preemption.medianMs.toFixed(2)} ms ` +
      `(je Fenster ${preemption.windowsMs.map((value) => value.toFixed(2)).join(", ")}), Schwelle ${spinMedianLimitMs} ms`;
    console.log(`SPIN-LEAD ${report}`);
    if (preemption.medianMs >= spinMedianLimitMs && bestMs < spinMedianLimitMs) {
      ctx.skip(`nicht aussagekräftig (Überlast): ${report}`);
    }
    expect(results.at(-1)!.medianMs, report).toBeLessThan(spinMedianLimitMs);
  });
});
