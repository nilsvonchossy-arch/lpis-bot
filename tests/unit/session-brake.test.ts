import { describe, expect, test } from "vitest";
import { RequestGate } from "../../src/core/engine/request-gate.js";
import { SessionBrake } from "../../src/core/engine/session-brake.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { PageAdapter } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";

/** D-049 a: Grenze = Aufträge × 15, höchstens 150 (feste Sollwerte, L3.3). */
const perJob = 15;
const sessionMax = 150;

describe("SessionBrake (D-049 a)", () => {
  test("Grenze = aktive Aufträge × 15, höchstens 150; je Öffnung getrennt", () => {
    const brake = new SessionBrake();
    for (let job = 1; job <= 12; job++) brake.register(`job-${job}`, Symbol(), 1000.004);
    expect(brake.limit(1000)).toBe(sessionMax);
    brake.register("other", Symbol(), 1600);
    expect(brake.limit(1600)).toBe(perJob);
  });

  test("bis zur Grenze zugelassen, dann ausgelöst; danach nichts mehr", () => {
    const brake = new SessionBrake();
    brake.register("job-1", Symbol(), 1000);
    const admitted = Array.from({ length: 20 }, () => brake.admit(1000)).filter(Boolean).length;
    expect(admitted).toBe(perJob);
    expect(brake.isTripped(1000)).toBe(true);
    expect(brake.admit(1000)).toBe(false);
    expect(brake.count(1000)).toBe(perJob);
  });
});

describe("Doppelte Schleife: zwei Gates desselben Auftrags (Fehlerfall)", () => {
  test("Bremse greift, Summe ≤ 15, danach verweigern beide Gates jede Navigation und der Tab sieht keine Aufrufe mehr", async () => {
    const clock = new JumpClock(1000, 0);
    const brake = new SessionBrake();
    const calls: number[] = [];
    const open: PageSnapshot = { kind: "GROUPS", snapshotId: 1, opensAt: null, alert: null, rowsByLv: {} };
    const page: PageAdapter = {
      loadAndScan: async () => {
        calls.push(clock.time);
        clock.advance(0.03);
        return { ok: true, value: open };
      },
      scan: async () => ({ ok: true, value: open }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const events: string[] = [];
    const gates = [1, 2].map(() => new RequestGate(page, clock, { log: (event) => events.push(event) }, undefined, { brake, jobId: "job-1" }));
    for (const gate of gates) gate.openWindow(1000);
    const refusals: string[] = [];
    for (let round = 0; round < 40; round++) {
      for (const gate of gates) {
        const result = await gate.load("u");
        if (!result.ok && result.error.code === "invalid-state") refusals.push(result.error.details ?? "");
      }
    }
    expect(calls.filter((time) => time < 1010)).toHaveLength(perJob);
    expect(brake.isTripped(1000)).toBe(true);
    const tripIndex = calls.length;
    expect((await gates[0]?.load("u"))?.ok).toBe(false);
    expect(calls).toHaveLength(tripIndex);
    expect(refusals.every((reason) => reason === "session-brake")).toBe(true);
    expect(events).toContain("gate.session-brake");
  });
});
