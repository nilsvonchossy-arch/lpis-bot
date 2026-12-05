import { describe, expect, test } from "vitest";
import { ClockService, type MeasuredSync } from "../../src/core/clock/clock-service.js";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { FakeClock } from "../gemeinsam/fake-clock.js";
import { sharedClock } from "../../src/core/engine/scheduler.js";
import type { JobClock } from "../../src/core/engine/job-runner.js";
import { deadlineAt, type Deadline } from "../../src/core/ports.js";

/**
 * GP17 I1a (LB-40c-A-N3): Die Frist wird beim wartenden Aufrufer selbst durchgesetzt, auch wenn die geteilte Messung
 * unbefristet von einem anderen Auftrag gestartet wurde. Die Messung bleibt gemeinsam (keine parallelen Stichproben).
 */
function sync(offset: number, measuredAt: number): MeasuredSync {
  return { offset, uncertainty: 0.01, trip: 0.02, source: "web", warnings: [], measuredAt, tripOrigin: "https://lpis.fake.test" } as unknown as MeasuredSync;
}

function harness(pendingCurrent = false) {
  const time = { now: 100 };
  const sleepers = new Set<{ at: number; wake: () => void }>();
  const clock = {
    now: () => time.now,
    sleepUntil: (at: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
      const entry = { at, wake: resolve };
      sleepers.add(entry);
      signal?.addEventListener("abort", () => { sleepers.delete(entry); }, { once: true });
    }),
  };
  const calls: (number | undefined)[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const pending: ((value: MeasuredSync) => void)[] = [];
  const measure = (deadline: Deadline, signal?: AbortSignal) => {
    calls.push(deadline.at);
    signals.push(signal);
    return new Promise<MeasuredSync>((resolve) => { pending.push(resolve); });
  };
  const inner: JobClock = {
    measure,
    current: (deadline, signal) => pendingCurrent ? measure(deadline, signal) : Promise.resolve(sync(0, time.now)),
    fireAt: () => 0,
    waitPrecisely: async () => 0,
  };
  const events: [string, Record<string, unknown>][] = [];
  const shared = sharedClock(inner, clock, { log: (event, data) => events.push([event, data ?? {}]) });
  /** Uhr vorstellen und fällige Schläfer wecken. */
  const advance = (to: number) => {
    time.now = to;
    for (const sleeper of sleepers) {
      if (sleeper.at <= to) {
        sleepers.delete(sleeper);
        sleeper.wake();
      }
    }
  };
  return { shared, calls, signals, pending, time, advance, events, sleepers };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sharedClock (GP17 I1a)", () => {
  test("laufende unbefristete Messung, zweiter Aufrufer mit Frist → endet an seiner Frist mit der letzten Messung (truncated, last)", async () => {
    const h = harness();
    const earlier = h.shared.measure(deadlineAt(Infinity, "measure"));
    h.pending[0]!(sync(7.5, 100));
    await earlier;
    // Auftrag A (ARMED) startet eine unbefristete Messung; Auftrag B (FINAL_SYNC) tritt mit Frist 112 bei.
    const a = h.shared.measure(deadlineAt(Infinity, "measure"));
    let settled: MeasuredSync | null = null;
    void h.shared.measure(deadlineAt(112, "measure")).then((result) => { settled = result; });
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
    const earlier = h.shared.measure(deadlineAt(Infinity, "measure"));
    h.pending[0]!(sync(1, 100));
    await earlier;
    void h.shared.measure(deadlineAt(Infinity, "measure"));
    const b = h.shared.measure(deadlineAt(112, "measure"));
    h.pending[1]!(sync(2, 105));
    expect(await b).toMatchObject({ offset: 2 });
    expect((await b).truncated).toBeUndefined();
  });

  test("laufende Messung endet vor beiden Fristen → beide bekommen dasselbe Ergebnis", async () => {
    const h = harness();
    const first = h.shared.measure(deadlineAt(110, "measure"));
    const second = h.shared.measure(deadlineAt(112, "measure"));
    h.pending[0]!(sync(3, 109));
    expect(await second).toBe(await first);
    expect(h.calls).toEqual([110]);
  });

  test("LB-CLK1-N1 F3: Erst-Messung aus dem Sofortpfad hängt, Beitritt endet an eigener Frist", async () => {
    const h = harness(true);
    const owner = h.shared.current(deadlineAt(130, "measure"));
    let settled: MeasuredSync | null = null;
    void h.shared.measure(deadlineAt(112, "measure")).then((result) => { settled = result; });
    await flush();
    expect(settled).toBeNull();
    h.advance(112);
    await flush();
    expect(settled).toMatchObject({ offset: 0, source: "local", truncated: true, fallback: "no-fallback", measuredAt: 112 });
    expect(h.events).toContainEqual(["clock.shared-deadline", { deadline: 112, reason: "measure", fallback: "no-fallback" }]);
    const measured = sync(4, 121);
    h.advance(121);
    h.pending[0]!(measured);
    expect(await owner).toBe(measured);
    expect(settled).toMatchObject({ offset: 0, fallback: "no-fallback" });
    expect(h.calls).toEqual([130]);
  });

  test("LB-CLK1-N1 F3: erste Antwort bei Fristablauf verworfen, auch wenn der Wecker noch nicht gefeuert hat", async () => {
    const h = harness();
    const first = h.shared.measure(deadlineAt(Infinity, "measure"));
    const joined = h.shared.measure(deadlineAt(112, "measure"));
    h.time.now = 112;
    const measured = sync(4, 112);
    h.pending[0]!(measured);
    expect(await joined).toMatchObject({ offset: 0, truncated: true, fallback: "no-fallback" });
    expect(await first).toBe(measured);
    expect(h.sleepers.size).toBe(0);
  });

  test.each([110, 115])("LB-CLK1-N1 F3: auch gleiche oder spätere Beitrittsfrist %s begrenzt den Beitritt", async (deadline) => {
    const h = harness();
    const owner = h.shared.measure(deadlineAt(110, "measure"));
    let settled: MeasuredSync | null = null;
    void h.shared.measure(deadlineAt(deadline, "measure")).then((value) => { settled = value; });
    h.advance(deadline);
    await flush();
    expect(settled).toMatchObject({ truncated: true, fallback: "no-fallback" });
    h.pending[0]!(sync(3, deadline + 1));
    await owner;
  });

  test("LB-CLK1-N1 F3: abgelaufene Frist startet keine eigene Messung", async () => {
    const h = harness();
    let settled: MeasuredSync | null = null;
    void h.shared.measure(deadlineAt(100, "measure")).then((value) => { settled = value; });
    await flush();
    expect(h.calls).toEqual([]);
    expect(settled).toMatchObject({ truncated: true, fallback: "no-fallback" });
  });

  test("LB-CLK1-N1 F3: rechtzeitiger Beitritt ohne frühere Messung beendet seinen Wecker", async () => {
    const h = harness();
    const first = h.shared.measure(deadlineAt(Infinity, "measure"));
    const joined = h.shared.measure(deadlineAt(112, "measure"));
    expect([...h.sleepers].map(({ at }) => at)).toEqual([112]);
    h.time.now = 110;
    h.pending[0]!(sync(2, 110));
    expect(await joined).toBe(await first);
    expect(h.sleepers.size).toBe(0);
  });

  test("LB-CLK1-N1 F3: verspätete Erst-Messung wird kein Rückfallwert für einen späteren Beitritt", async () => {
    const h = harness();
    const earlier = h.shared.measure(deadlineAt(110, "measure"));
    h.advance(111);
    h.pending[0]!(sync(9, 111));
    await earlier;

    const owner = h.shared.measure(deadlineAt(140, "measure"));
    let joined: MeasuredSync | null = null;
    void h.shared.measure(deadlineAt(120, "measure")).then((value) => { joined = value; });
    h.advance(120);
    await flush();
    expect(joined).toMatchObject({ offset: 0, truncated: true, fallback: "no-fallback" });
    h.advance(121);
    h.pending[1]!(sync(2, 121));
    await owner;
  });

  test("LB-CLK1-N1 F3: abgelaufener Teilnehmer hält die Messung nach Stopp des letzten Auftrags nicht offen", async () => {
    const h = harness();
    const stop = new AbortController();
    const owner = h.shared.measure(deadlineAt(Infinity, "measure"), stop.signal);
    void h.shared.measure(deadlineAt(112, "measure"));
    h.advance(112);
    await flush();
    expect(h.signals[0]!.aborted).toBe(false);
    stop.abort();
    expect(h.signals[0]!.aborted).toBe(true);
    h.pending[0]!(sync(4, 113));
    await owner;
  });
});

describe("sharedClock: Stopp (LB-40c-A-N4, OR-HOST §3)", () => {
  test("erst wenn alle Teilnehmer gestoppt sind, wird die gemeinsame Messung abgebrochen", async () => {
    const h = harness();
    const a = new AbortController();
    const b = new AbortController();
    void h.shared.measure(deadlineAt(Infinity, "measure"), a.signal);
    void h.shared.measure(deadlineAt(Infinity, "measure"), b.signal);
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
    void h.shared.measure(deadlineAt(Infinity, "measure"), a.signal);
    void h.shared.measure(deadlineAt(Infinity, "measure"));
    a.abort();
    expect(h.signals[0]!.aborted).toBe(false);
  });

  test("schon gestoppter Teilnehmer allein → Messung sofort abgebrochen; Ergebnis wird nicht zur letzten Messung", async () => {
    const h = harness();
    const first = h.shared.measure(deadlineAt(Infinity, "measure"));
    h.pending[0]!(sync(1, 100));
    await first;
    const stopped = new AbortController();
    stopped.abort();
    const result = h.shared.measure(deadlineAt(Infinity, "measure"), stopped.signal);
    expect(h.signals[1]!.aborted).toBe(true);
    h.pending[1]!(sync(9, 101));
    expect((await result).offset).toBe(9);
    // Ein späterer beitretender Aufrufer mit Frist fällt auf die letzte *vollständige* Messung zurück (Offset 1).
    void h.shared.measure(deadlineAt(Infinity, "measure"));
    let settled: MeasuredSync | null = null;
    void h.shared.measure(deadlineAt(112, "measure")).then((value) => { settled = value; });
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
  const first = shared.measure(deadlineAt(102, "measure"));
  let joined: MeasuredSync | undefined;
  void shared.measure(deadlineAt(104, "measure")).then((value) => { joined = value; });
  await flush();

  expect(started).toEqual([100]);
  expect(joined).toBeUndefined();
  clock.advanceTo(102);
  await flush();

  expect(joined).toMatchObject({ truncated: true });
  expect(joined).toBe(await first);
  expect(started).toEqual([100]);
});
