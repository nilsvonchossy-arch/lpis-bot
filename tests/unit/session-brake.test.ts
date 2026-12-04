import { describe, expect, test } from "vitest";
import { RequestGate } from "../../src/core/engine/request-gate.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { PageAdapter } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { viaAdmission } from "../gemeinsam/admission.js";

/** D-049 a: Grenze = Aufträge × 15, höchstens 150 (feste Sollwerte, L3.3). */
const perJob = 15;
const sessionMax = 150;
const opening = openingKey(1000, "job-1");

describe("SessionBrake (D-049 a)", () => {
  test("Grenze = aktive Aufträge × 15, höchstens 150; je Öffnung getrennt", () => {
    const brake = new SessionBrake();
    for (let job = 1; job <= 12; job++) brake.register(`job-${job}`, Symbol(), openingKey(1000, `job-${job}`));
    expect(brake.limit(opening)).toBe(sessionMax);
    brake.register("other", Symbol(), openingKey(1600, "other"));
    expect(brake.limit(openingKey(1600, "other"))).toBe(perJob);
  });

  test("bis zur Grenze zugelassen, dann ausgelöst; danach nichts mehr", () => {
    const brake = new SessionBrake();
    brake.register("job-1", Symbol(), opening);
    const admitted = Array.from({ length: 20 }, () => brake.admit(opening)).filter(Boolean).length;
    expect(admitted).toBe(perJob);
    expect(brake.isTripped(opening)).toBe(true);
    expect(brake.admit(opening)).toBe(false);
    expect(brake.count(opening)).toBe(perJob);
  });

  test("B12: der Schlüssel kommt aus opensAt; ohne opensAt einer je Auftrag", () => {
    expect(openingKey(1000, "job-1")).toBe(openingKey(1000, "job-2"));
    expect(openingKey(1000, "job-1")).not.toBe(openingKey(1060, "job-1"));
    expect(openingKey(null, "job-1")).not.toBe(openingKey(null, "job-2"));
    expect(openingKey(null, "job-1")).not.toBe(openingKey(1000, "job-1"));
  });
});

describe("B12: gemeinsame Öffnung über alle Tabs trotz Staffel über der Rundungsgrenze", () => {
  test("Feuerzeitpunkte 1000,499 s und 1000,508 s derselben Öffnung → ein gemeinsames Limit 30; die Sperre gilt für beide", async () => {
    const clock = new JumpClock(1000.499, 0);
    const brake = new SessionBrake();
    const open: PageSnapshot = { kind: "GROUPS", snapshotId: 1, opensAt: null, alert: null, rowsByLv: {} };
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => ({ ok: true, value: open })),
      scan: async () => ({ ok: true, value: open }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const first = new RequestGate(page, clock, undefined, undefined, { brake, jobId: "job-1" });
    const second = new RequestGate(page, clock, undefined, undefined, { brake, jobId: "job-2" });
    first.openWindow(1000.499, openingKey(1000, "job-1"));
    second.openWindow(1000.508, openingKey(1000, "job-2"));
    expect(brake.limit(opening)).toBe(2 * perJob);
    for (let n = 0; n < 2 * perJob; n++) expect(brake.admit(opening)).toBe(true);
    clock.time = 1000.6;
    expect(await first.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(await second.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
  });
});

describe("Doppelte Schleife: zwei Gates desselben Auftrags (Fehlerfall)", () => {
  test("Bremse greift, Summe ≤ 15, danach verweigern beide Gates jede Navigation und der Tab sieht keine Aufrufe mehr", async () => {
    const clock = new JumpClock(1000, 0);
    const brake = new SessionBrake();
    const calls: number[] = [];
    const open: PageSnapshot = { kind: "GROUPS", snapshotId: 1, opensAt: null, alert: null, rowsByLv: {} };
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => {
        calls.push(clock.time);
        clock.advance(0.03);
        return { ok: true, value: open };
      }),
      scan: async () => ({ ok: true, value: open }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const events: string[] = [];
    const gates = [1, 2].map(() => new RequestGate(page, clock, { log: (event) => events.push(event) }, undefined, { brake, jobId: "job-1" }));
    for (const gate of gates) gate.openWindow(1000, opening);
    const refusals: string[] = [];
    for (let round = 0; round < 40; round++) {
      for (const gate of gates) {
        const result = await gate.load("u");
        if (!result.ok && result.error.code === "invalid-state") refusals.push(result.error.details ?? "");
      }
    }
    expect(calls.filter((time) => time < 1010)).toHaveLength(perJob);
    expect(brake.isTripped(opening)).toBe(true);
    const tripIndex = calls.length;
    expect((await gates[0]?.load("u"))?.ok).toBe(false);
    expect(calls).toHaveLength(tripIndex);
    expect(refusals.every((reason) => reason === "session-brake")).toBe(true);
    expect(events).toContain("gate.session-brake");
  });
});
