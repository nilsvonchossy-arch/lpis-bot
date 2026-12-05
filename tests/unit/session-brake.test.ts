import { describe, expect, test } from "vitest";
import { OpeningRegister } from "../../src/core/engine/opening-binding.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { PageAdapter } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { OPEN } from "../gemeinsam/frist.js";

/** D-049 a: Grenze = Aufträge × 15, höchstens 150 (feste Sollwerte, L3.3). */
const perJob = 15;
const sessionMax = 150;
const opening = openingKey(1000, "job-1");
const window = { start: 997, end: 1013 };
const none = () => [];

describe("SessionBrake (D-049 a, LB-51: Summe der Historien in Z)", () => {
  test("Grenze = aktive Aufträge × 15, höchstens 150; je Öffnung getrennt", () => {
    const brake = new SessionBrake();
    for (let job = 1; job <= 12; job++) brake.register(`job-${job}`, Symbol(), openingKey(1000, `job-${job}`), none);
    expect(brake.limit(opening)).toBe(sessionMax);
    brake.register("other", Symbol(), openingKey(1600, "other"), none);
    expect(brake.limit(openingKey(1600, "other"))).toBe(perJob);
  });

  test("zählt die Starts aller Gates im Fenster; bis zur Grenze zugelassen, dann ausgelöst, danach nichts mehr", () => {
    const brake = new SessionBrake();
    const starts: number[] = [];
    brake.register("job-1", Symbol(), opening, () => starts);
    let admitted = 0;
    for (let n = 0; n < 20; n++) {
      if (brake.admit(opening, window)) {
        admitted += 1;
        starts.push(1000 + n * 0.1);
      }
    }
    expect(admitted).toBe(perJob);
    expect(brake.isTripped(opening)).toBe(true);
    expect(brake.admit(opening, window)).toBe(false);
    expect(brake.count(opening, window)).toBe(perJob);
    // Starts außerhalb des Fensters zählen nicht.
    starts.push(990, 1013);
    expect(brake.count(opening, window)).toBe(perJob);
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
    const register = new OpeningRegister(clock);
    const first = boundGate(page, clock, { fireAt: 1000.499, key: openingKey(1000, "job-1"), register, brake: { brake, jobId: "job-1" } }).gate;
    const second = boundGate(page, clock, { fireAt: 1000.508, key: openingKey(1000, "job-2"), register, brake: { brake, jobId: "job-2" } }).gate;
    // Beide Gates melden sich bei der ersten Zulassung an; ein dritter Tab hat die 30 Starts schon verbraucht.
    expect((await first.load(course(), "fire", OPEN)).ok).toBe(true);
    expect((await second.load(course(), "fire", OPEN)).ok).toBe(true);
    expect(brake.limit(opening)).toBe(2 * perJob);
    brake.register("job-1", Symbol("dritter Tab"), opening, () => Array.from({ length: 2 * perJob - 2 }, () => 1000.55));
    clock.time = 1000.6;
    expect(await first.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(await second.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(brake.count(opening, register.window(opening) ?? window)).toBe(2 * perJob);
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
    const register = new OpeningRegister(clock);
    const gates = [1, 2].map(() => boundGate(page, clock, {
      fireAt: 1000, key: opening, register, logger: { log: (event) => events.push(event) }, brake: { brake, jobId: "job-1" },
    }).gate);
    const refusals: string[] = [];
    for (let round = 0; round < 40; round++) {
      for (const gate of gates) {
        const result = await gate.load(course(), "fire", OPEN);
        if (!result.ok && result.error.code === "invalid-state") refusals.push(result.error.details ?? "");
      }
    }
    expect(calls.filter((time) => time < 1013)).toHaveLength(perJob);
    expect(brake.isTripped(opening)).toBe(true);
    const tripIndex = calls.length;
    expect((await gates[0]?.load(course(), "fire", OPEN))?.ok).toBe(false);
    expect(calls).toHaveLength(tripIndex);
    expect(refusals.every((reason) => reason === "session-brake")).toBe(true);
    expect(events).toContain("gate.session-brake");
  });
});
