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

  test("echte Uhr: Spin (Weckzeit bis Frist) ≤ 30 ms + Toleranz, Verspätung klein, gemessen statt gerechnet", async () => {
    const wake = spinWakeClock(new EngineClock());
    const service = new ClockService(wake.clock, noTransport, probe);
    const spins: SpinSample[] = [];
    const observed = observeSpin(service, (spin) => spins.push(spin), wake.wokeAt);
    const clock = new EngineClock();
    for (let index = 0; index < 5; index++) {
      await observed.waitPrecisely(clock.now() + 0.1);
    }
    await observed.settle();
    expect(spins).toHaveLength(5);
    expect(spins.every((spin) => spin.measured)).toBe(true);
    // Der grobe Schlaf endet nie vor Frist − spinLead (EngineClock schläft bis zum Ziel), also ist der Spin höchstens 30 ms.
    expect(Math.max(...spins.map((spin) => spin.spinMs))).toBeLessThanOrEqual(clockConfig.spinLead * 1000 + 0.5);
    const sorted = spins.map((spin) => spin.latenessMs).sort((a, b) => a - b);
    expect(sorted[0]!).toBeGreaterThanOrEqual(0);
    // Median: Spin endet an der Frist; Ausreißer nur durch Verdrängung des Prozesses (Toleranz für volle Testläufe).
    expect(sorted[2]!).toBeLessThan(2);
  });
});
