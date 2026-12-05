import { describe, expect, test } from "vitest";
import { ClockService, type MeasuredSync } from "../../src/core/clock/clock-service.js";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { FakeClock } from "../gemeinsam/fake-clock.js";
import { sharedClock } from "../../src/core/engine/scheduler.js";
import type { JobClock } from "../../src/core/engine/job-runner.js";

/**
 * GP17 I1a (LB-40c-A-N3): Die Frist wird beim wartenden Aufrufer selbst durchgesetzt, auch wenn die geteilte Messung
 * unbefristet von einem anderen Auftrag gestartet wurde. Die Messung bleibt gemeinsam (keine parallelen Stichproben).
 */
function sync(offset: number, measuredAt: number): MeasuredSync {
  return { offset, uncertainty: 0.01, trip: 0.02, source: "web", warnings: [], measuredAt, tripOrigin: "https://lpis.fake.test" } as unknown as MeasuredSync;
}

function harness() {
  const time = { now: 100 };
  const sleepers: { at: number; wake: () => void }[] = [];
  const clock = {
    now: () => time.now,
    sleepUntil: (at: number) => new Promise<void>((resolve) => { sleepers.push({ at, wake: resolve }); }),
  };
  const calls: (number | undefined)[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const pending: ((value: MeasuredSync) => void)[] = [];
  const inner: JobClock = {
    measure: (deadline?: number, signal?: AbortSignal) => {
      calls.push(deadline);
      signals.push(signal);
      return new Promise((resolve) => { pending.push(resolve); });
    },
    current: () => Promise.resolve(sync(0, time.now)),
    fireAt: () => 0,
    waitPrecisely: async () => 0,
  };
  const events: [string, Record<string, unknown>][] = [];
  const shared = sharedClock(inner, clock, { log: (event, data) => events.push([event, data ?? {}]) });
  /** Uhr vorstellen und fällige Schläfer wecken. */
  const advance = (to: number) => {
    time.now = to;
    for (const sleeper of sleepers.filter((entry) => entry.at <= to)) sleeper.wake();
  };
  return { shared, calls, signals, pending, advance, events };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sharedClock (GP17 I1a)", () => {
  test("laufende unbefristete Messung, zweiter Aufrufer mit Frist → endet an seiner Frist mit der letzten Messung (truncated, last)", async () => {
    const h = harness();
    const earlier = h.shared.measure(Infinity);
    h.pending[0]!(sync(7.5, 100));
    await earlier;
    // Auftrag A (ARMED) startet eine unbefristete Messung; Auftrag B (FINAL_SYNC) tritt mit Frist 112 bei.
    const a = h.shared.measure(Infinity);
    let settled: MeasuredSync | null = null;
    void h.shared.measure(112).then((result) => { settled = result; });
    await flush();
    expect(settled).toBeNull();
    h.advance(112);
    await flush();
    expect(settled).toMatchObject({ offset: 7.5, truncated: true, fallback: "last" });
    expect(h.events.map(([event]) => event)).toContain("clock.shared-deadline");
    // A bekommt weiter das Ergebnis der gemeinsamen Messung; keine zweite Messung gestartet.
    h.pending[1]!(sync(7.6, 113));
    expect((await a).offset).toBe(7.6);
    // LB-40c-A-N5: Die Frist ist Pflicht; „ohne Frist“ heißt ausdrücklich Infinity.
    expect(h.calls).toEqual([Infinity, Infinity]);
  });

  test("Ergebnis vor der eigenen Frist → gemeinsames Ergebnis, nicht abgeschnitten", async () => {
    const h = harness();
    const earlier = h.shared.measure(Infinity);
    h.pending[0]!(sync(1, 100));
    await earlier;
    void h.shared.measure(Infinity);
    const b = h.shared.measure(112);
    h.pending[1]!(sync(2, 105));
    expect(await b).toMatchObject({ offset: 2 });
    expect((await b).truncated).toBeUndefined();
  });

  test("laufende Messung mit früherer Frist → Beitretender wartet auf sie (keine eigene Frist nötig)", async () => {
    const h = harness();
    const first = h.shared.measure(110);
    const second = h.shared.measure(112);
    h.pending[0]!(sync(3, 109));
    expect(await second).toBe(await first);
    expect(h.calls).toEqual([110]);
  });

  test("noch keine abgeschlossene Messung → wartet weiter auf die gemeinsame (nichts zum Rückfallen), laut protokolliert", async () => {
    const h = harness();
    void h.shared.measure(Infinity);
    let settled: MeasuredSync | null = null;
    void h.shared.measure(112).then((result) => { settled = result; });
    h.advance(120);
    await flush();
    expect(settled).toBeNull();
    expect(h.events.map(([event]) => event)).toContain("clock.shared-no-fallback");
    h.pending[0]!(sync(4, 121));
    await flush();
    expect(settled).toMatchObject({ offset: 4 });
  });
});

describe("sharedClock: Stopp (LB-40c-A-N4, OR-HOST §3)", () => {
  test("erst wenn alle Teilnehmer gestoppt sind, wird die gemeinsame Messung abgebrochen", async () => {
    const h = harness();
    const a = new AbortController();
    const b = new AbortController();
    void h.shared.measure(Infinity, a.signal);
    void h.shared.measure(Infinity, b.signal);
    expect(h.calls).toHaveLength(1);
    a.abort();
    expect(h.signals[0]!.aborted).toBe(false);
    b.abort();
    expect(h.signals[0]!.aborted).toBe(true);
    expect(h.events.map(([event]) => event)).toContain("clock.shared-stopped");
  });

  test("ein Teilnehmer ohne Signal hält die Messung am Leben", () => {
    const h = harness();
    const a = new AbortController();
    void h.shared.measure(Infinity, a.signal);
    void h.shared.measure(Infinity);
    a.abort();
    expect(h.signals[0]!.aborted).toBe(false);
  });

  test("schon gestoppter Teilnehmer allein → Messung sofort abgebrochen; Ergebnis wird nicht zur letzten Messung", async () => {
    const h = harness();
    const first = h.shared.measure(Infinity);
    h.pending[0]!(sync(1, 100));
    await first;
    const stopped = new AbortController();
    stopped.abort();
    const result = h.shared.measure(Infinity, stopped.signal);
    expect(h.signals[1]!.aborted).toBe(true);
    h.pending[1]!(sync(9, 101));
    expect((await result).offset).toBe(9);
    // Ein späterer beitretender Aufrufer mit Frist fällt auf die letzte *vollständige* Messung zurück (Offset 1).
    void h.shared.measure(Infinity);
    let settled: MeasuredSync | null = null;
    void h.shared.measure(112).then((value) => { settled = value; });
    h.advance(112);
    await flush();
    expect(settled).toMatchObject({ offset: 1, fallback: "last" });
  });
});

test("LB-CLK1: ein Beitritt mit späterer Frist endet schon am Restbudget der laufenden Messung", async () => {
  const clock = new FakeClock(100);
  const started: number[] = [];
  const service = new ClockService(clock, {
    async measureHttpDate(_probe, limit) {
      started.push(clock.now());
      // Ein Transport mit eigener Obergrenze von 60 s nutzt das kürzere Aufruferbudget.
      await clock.sleepUntil(clock.now() + Math.min(limit?.budgetMs ?? 60_000, 60_000) / 1000);
      return { ok: false, error: { code: "timeout" } };
    },
    async measureNtp() {
      return { ok: false, error: { code: "unavailable" } };
    },
  }, clockProbeFor("https://lpis.fake.test/kdcs/a/b/"));
  const shared = sharedClock(service, clock);
  const first = shared.measure(102);
  let joined: MeasuredSync | undefined;
  void shared.measure(104).then((value) => { joined = value; });
  await flush();

  expect(started).toEqual([100]);
  expect(joined).toBeUndefined();
  clock.advanceTo(102);
  await flush();

  expect(joined).toMatchObject({ truncated: true });
  expect(joined).toBe(await first);
  expect(started).toEqual([100]);
});
