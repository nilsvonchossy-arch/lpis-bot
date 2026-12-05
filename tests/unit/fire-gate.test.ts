import { describe, expect, test } from "vitest";
import { clockConfig } from "../../src/core/config.js";
import { FireGates, type FireRelease } from "../../src/core/engine/fire-gate.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import type { Clock, Logger } from "../../src/core/ports.js";

/** AC-10, fester Sollwert (nie aus der Konfiguration): Aufträge derselben Öffnung innerhalb von 10 ms ausgelöst. */
const acFireSpreadMs = 10;

/**
 * Simulierte Event-Loop mit virtueller Zeit (Sekunden). Timer sind Makrotasks: Jeder kostet `macroCost` Fremdarbeit
 * (I/O, CDP, GC – in LB-38 gemessen: Loop-Lücken 5–10 ms). Microtasks laufen ohne Zeitverbrauch dazwischen.
 * `now()` tickt um `tick`, damit ein Spin endet. Eine synchrone Arbeit (Spin, Dispatch) blockiert alle anderen.
 */
class SimLoop implements Clock {
  time = 1000;
  private seq = 0;
  private readonly timers: { at: number; seq: number; resolve: () => void }[] = [];
  constructor(private readonly macroCost = 0, private readonly tick = 0.00001) {}

  now(): number {
    this.time += this.tick;
    return this.time;
  }

  sleepUntil(deadline: number): Promise<void> {
    if (deadline <= this.time) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.timers.push({ at: deadline, seq: this.seq++, resolve }));
  }

  /** Verbraucht synchron Zeit (z. B. Dispatch eines Requests), blockiert die Loop. */
  block(seconds: number): void {
    this.time += seconds;
  }

  /** Arbeitet Makrotasks ab, bis keine Timer mehr anstehen. */
  async drain(): Promise<void> {
    for (let guard = 0; guard < 10_000; guard++) {
      await new Promise((resolve) => setImmediate(resolve));
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers.shift();
      if (!next) {
        await new Promise((resolve) => setImmediate(resolve));
        if (this.timers.length === 0) return;
        continue;
      }
      this.time = Math.max(this.time, next.at) + this.macroCost;
      next.resolve();
    }
    throw new Error("SimLoop: kein Ende");
  }
}

/** Wie ClockService.waitPrecisely: grob schlafen bis Frist − spinLead, dann aktiver Spin. Zählt Spins. */
function precise(sim: SimLoop) {
  const stats = { calls: 0, spins: 0 };
  const waitPrecisely = async (deadline: number): Promise<number> => {
    stats.calls += 1;
    await sim.sleepUntil(deadline - clockConfig.spinLead);
    let now = sim.now();
    if (now < deadline) stats.spins += 1;
    while (now < deadline) now = sim.now();
    return now - deadline;
  };
  return { waitPrecisely, stats };
}

function recorder() {
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const logger: Logger = { log: (event, fields) => void events.push({ event, ...(fields ? { fields } : {}) }) };
  return { events, logger };
}

/** Dispatch-Kosten je Auftrag nach der Freigabe (synchroner Teil von loadAndScan, LB-38: 0,7–2,5 ms). */
const dispatchCost = 0.0015;
/** Fremdarbeit je Makrotask (LB-38: Loop-Lücken 5–10 ms). */
const macroCost = 0.005;

interface Trigger { readonly rank: number; readonly at: number; readonly release: FireRelease }

/** Auftrag: tritt zu `joinAt` bei, löst bei Freigabe aus (Zeitstempel = Engine-Auslösepunkt) und dispatcht synchron. */
async function participant(sim: SimLoop, gates: FireGates, rank: number, opensAt: number, fireAt: number, joinAt: number, out: Trigger[]) {
  await sim.sleepUntil(joinAt);
  const release = await gates.join(rank, exactInstant(opensAt), fireAt);
  out.push({ rank, at: sim.now(), release });
  sim.block(dispatchCost);
}

const spreadMs = (list: readonly Trigger[]) => (Math.max(...list.map((t) => t.at)) - Math.min(...list.map((t) => t.at))) * 1000;

describe("FireGate: gemeinsamer Wartepunkt je Öffnung (D-109, AC-10)", () => {
  test("T-a: 5 Aufträge, eine Öffnung → ein Spin, Freigabe in der Reihenfolge von add, Spanne ≤ 10 ms, nie vor der Frist", async () => {
    const sim = new SimLoop(macroCost);
    const { waitPrecisely, stats } = precise(sim);
    const { events, logger } = recorder();
    const gates = new FireGates({ clock: sim, waitPrecisely, logger });
    const opensAt = 1100;
    const fireAt = 1099.98;
    const out: Trigger[] = [];
    // Beitritte in anderer Reihenfolge als add, zu verschiedenen Zeiten nach FINAL_SYNC.
    const joins = [1094.3, 1094.1, 1094.4, 1094.0, 1094.2];
    joins.forEach((joinAt, rank) => void participant(sim, gates, rank, opensAt, fireAt, joinAt, out));
    await sim.drain();
    expect(out.map((t) => t.rank)).toEqual([0, 1, 2, 3, 4]);
    expect(stats.spins).toBe(1);
    expect(stats.calls).toBe(1);
    expect(out.every((t) => t.release.shared && t.at >= fireAt)).toBe(true);
    expect(spreadMs(out)).toBeLessThanOrEqual(acFireSpreadMs);
    expect(events.filter((e) => e.event === "fire.gate-closed")).toHaveLength(1);
    expect(events.find((e) => e.event === "fire.gate-closed")?.fields).toMatchObject({ participants: 5, order: "0,1,2,3,4" });
    expect(events.some((e) => e.event === "fire.late-join")).toBe(false);
  });

  test("T-b: ein Auftrag hängt in FINAL_SYNC → die übrigen 4 feuern pünktlich, niemand wartet auf ihn", async () => {
    const sim = new SimLoop(macroCost);
    const { waitPrecisely } = precise(sim);
    const gates = new FireGates({ clock: sim, waitPrecisely });
    const fireAt = 1099.98;
    const out: Trigger[] = [];
    for (const rank of [0, 1, 3, 4]) void participant(sim, gates, rank, 1100, fireAt, 1094 + rank * 0.1, out);
    // Platz 2 tritt nie bei (hängt).
    await sim.drain();
    expect(out.map((t) => t.rank)).toEqual([0, 1, 3, 4]);
    expect(Math.min(...out.map((t) => t.at))).toBeGreaterThanOrEqual(fireAt);
    expect((Math.max(...out.map((t) => t.at)) - fireAt) * 1000).toBeLessThanOrEqual(acFireSpreadMs);
  });

  test("T-c: verspäteter Beitritt nach Anmeldeschluss → feuert einzeln zu seiner Frist, Log fire.late-join; nach der Freigabe sofort", async () => {
    const sim = new SimLoop(macroCost);
    const { waitPrecisely } = precise(sim);
    const { events, logger } = recorder();
    const gates = new FireGates({ clock: sim, waitPrecisely, logger });
    const fireAt = 1099.98;
    const out: Trigger[] = [];
    for (const rank of [0, 1]) void participant(sim, gates, rank, 1100, fireAt, 1094, out);
    // Platz 2: nach Frist − spinLead, aber vor der Frist; Platz 3: nach der Freigabe.
    void participant(sim, gates, 2, 1100, fireAt, fireAt - clockConfig.spinLead / 2, out);
    void participant(sim, gates, 3, 1100, fireAt, fireAt + 0.5, out);
    await sim.drain();
    const byRank = new Map(out.map((t) => [t.rank, t]));
    expect(byRank.get(0)?.release.shared).toBe(true);
    expect(byRank.get(1)?.release.shared).toBe(true);
    expect(byRank.get(2)?.release).toMatchObject({ shared: false, deadline: fireAt });
    expect(byRank.get(2)?.at).toBeGreaterThanOrEqual(fireAt);
    expect(byRank.get(3)?.release.shared).toBe(false);
    expect(byRank.get(3)?.at).toBeLessThan(fireAt + 0.5 + 0.02);
    const late = events.filter((e) => e.event === "fire.late-join");
    expect(late.map((e) => e.fields?.rank)).toEqual([2, 3]);
  });

  test("T-d: zwei Öffnungen (14:00 und 14:03) in einer Session → getrennte Wartepunkte, keine Vermischung", async () => {
    const sim = new SimLoop(macroCost);
    const { waitPrecisely, stats } = precise(sim);
    const gates = new FireGates({ clock: sim, waitPrecisely });
    const a = 1200;
    const b = 1200 + 180;
    const out: Trigger[] = [];
    void participant(sim, gates, 0, a, a - 0.02, 1190, out);
    void participant(sim, gates, 1, b, b - 0.02, 1190.1, out);
    void participant(sim, gates, 2, a, a - 0.02, 1190.2, out);
    void participant(sim, gates, 3, b, b - 0.02, 1370, out);
    await sim.drain();
    expect(gates.size).toBe(2);
    expect(stats.spins).toBe(2);
    const first = out.filter((t) => t.release.deadline === a - 0.02);
    const second = out.filter((t) => t.release.deadline === b - 0.02);
    expect(first.map((t) => t.rank)).toEqual([0, 2]);
    expect(second.map((t) => t.rank)).toEqual([1, 3]);
    expect(Math.max(...first.map((t) => t.at))).toBeLessThan(b - 1);
    expect(Math.min(...second.map((t) => t.at))).toBeGreaterThanOrEqual(b - 0.02);
  });

  test("T-e Gegenprobe: dasselbe Modell mit einem Spin je Auftrag (alte Staffel) verletzt die 10 ms", async () => {
    const sim = new SimLoop(macroCost);
    const { waitPrecisely, stats } = precise(sim);
    const fireAt = 1099.98;
    const out: { rank: number; at: number }[] = [];
    await Promise.all([
      sim.drain(),
      ...[0, 1, 2, 3, 4].map(async (rank) => {
        await sim.sleepUntil(1094 + rank * 0.1);
        await waitPrecisely(fireAt + rank * 0.001);
        out.push({ rank, at: sim.now() });
        sim.block(dispatchCost);
      }),
    ]);
    expect(stats.calls).toBe(5);
    const spread = (Math.max(...out.map((t) => t.at)) - Math.min(...out.map((t) => t.at))) * 1000;
    expect(spread).toBeGreaterThan(acFireSpreadMs);
  });

  test("kleinere Frist eines späteren Beitritts zieht den Wartepunkt vor (Schlaf neu angesetzt), ein Spin", async () => {
    const sim = new SimLoop();
    const { waitPrecisely, stats } = precise(sim);
    const gates = new FireGates({ clock: sim, waitPrecisely });
    const out: Trigger[] = [];
    void participant(sim, gates, 0, 1100, 1099.99, 1090, out);
    void participant(sim, gates, 1, 1100, 1099.95, 1095, out);
    await sim.drain();
    expect(out.map((t) => [t.rank, t.release.deadline])).toEqual([[0, 1099.95], [1, 1099.95]]);
    expect(out[0]?.at).toBeLessThan(1099.96);
    expect(stats.spins).toBe(1);
  });

  test("erster Beitritt schon nach Anmeldeschluss: einzeln, kein zusätzlicher Spin des Wartepunkts ohne Teilnehmer", async () => {
    const sim = new SimLoop();
    const { waitPrecisely, stats } = precise(sim);
    const { events, logger } = recorder();
    const gates = new FireGates({ clock: sim, waitPrecisely, logger });
    const out: Trigger[] = [];
    void participant(sim, gates, 0, 1100, 1099.98, 1099.98 - clockConfig.spinLead / 4, out);
    await sim.drain();
    expect(out[0]?.release.shared).toBe(false);
    expect(stats.calls).toBe(1);
    expect(events.map((e) => e.event)).toEqual(["fire.late-join"]);
  });

  test("Fehler im präzisen Warten erreicht alle Wartenden (laut, kein stilles Hängen)", async () => {
    const sim = new SimLoop();
    const gates = new FireGates({ clock: sim, waitPrecisely: () => Promise.reject(new Error("clock")) });
    const joined = [gates.join(0, exactInstant(1100), 1099.98), gates.join(1, exactInstant(1100), 1099.98)];
    const settled = Promise.allSettled(joined);
    await sim.drain();
    expect((await settled).map((r) => r.status)).toEqual(["rejected", "rejected"]);
  });

  test("GP3: Zeitgrenze überschritten, Schlaf-Fortsetzung noch nicht zugestellt → Beitritt verspätet, verschiebt keine Frist", async () => {
    const sim = new SimLoop(0);
    const { waitPrecisely, stats } = precise(sim);
    const { events, logger } = recorder();
    const gates = new FireGates({ clock: sim, waitPrecisely, logger });
    const first = gates.join(0, exactInstant(1100), 1099.9);
    // Getrennte Steuerung: Die Uhr läuft über Frist − spinLead, der Timer des Wartepunkts ist noch nicht zugestellt.
    sim.block(1099.9 - clockConfig.spinLead - sim.time + 0.001);
    const late = gates.join(1, exactInstant(1100), 1099.85);
    const done = Promise.all([first, late]);
    await sim.drain();
    const [shared, single] = await done;
    expect(shared).toMatchObject({ shared: true, deadline: 1099.9, rank: 0 });
    // Verspätet, aber vor der Freigabe: mit ihr gelöst (kein zweiter Spin), Frist nicht vorgezogen.
    expect(single).toMatchObject({ shared: false, deadline: 1099.9, rank: 1 });
    expect(events.map(({ event }) => event)).toContain("fire.late-join");
    expect(stats.spins).toBe(1);
  });

  test("D-128 Punkt 6: spät Beigetretene werden nach allen rechtzeitigen freigegeben, untereinander in add-Reihenfolge", async () => {
    const sim = new SimLoop();
    let spin: (lateness: number) => void = () => undefined;
    const gates = new FireGates({ clock: sim, waitPrecisely: () => new Promise<number>((resolve) => { spin = resolve; }) });
    const order: { rank: number; shared: boolean }[] = [];
    const join = async (rank: number, at: number) => {
      await sim.sleepUntil(at);
      const release = await gates.join(rank, exactInstant(1100), 1100);
      order.push({ rank: release.rank, shared: release.shared });
    };
    // Rechtzeitig: Plätze 3 und 4; nach Annahmeschluss (1099,96), vor der Freigabe: Plätze 2 und 0.
    void join(4, 1094.1);
    void join(3, 1094.0);
    void join(2, 1099.98);
    void join(0, 1099.99);
    await sim.drain();
    spin(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([
      { rank: 3, shared: true }, { rank: 4, shared: true }, { rank: 0, shared: false }, { rank: 2, shared: false },
    ]);
  });

  test("T7 (D-128 Punkt 8): werfender Logger → keine unbeobachtete Ablehnung, alle Aufträge werden freigegeben", async () => {
    const sim = new SimLoop();
    const { waitPrecisely } = precise(sim);
    const logger: Logger = { log: () => { throw new Error("Logger kaputt"); } };
    const gates = new FireGates({ clock: sim, waitPrecisely, logger });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const results: (FireRelease | Error)[] = [];
      const join = async (rank: number, at: number) => {
        await sim.sleepUntil(at);
        try {
          results.push(await gates.join(rank, exactInstant(1100), 1099.98));
        } catch (error) {
          results.push(error as Error);
        }
      };
      void join(0, 1094.0);
      void join(1, 1094.1);
      void join(2, 1099.99); // verspätet (Log fire.late-join wirft)
      await sim.drain();
      await new Promise((resolve) => setImmediate(resolve));
      expect(results).toHaveLength(3);
      expect(results.every((result) => !(result instanceof Error))).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("H3 (PR-23): Uhr wirft beim verspäteten Beitritt → kein Geister-Teilnehmer, keine unbeobachtete Ablehnung beim Scheitern der Freigabe", async () => {
    class ThrowingClock implements Clock {
      time = 1094;
      throwing = false;
      now(): number {
        if (this.throwing) throw new Error("Uhr kaputt");
        this.time += 0.00001;
        return this.time;
      }
      async sleepUntil(deadline: number): Promise<void> {
        this.time = Math.max(this.time, deadline);
      }
    }
    const clock = new ThrowingClock();
    let fail: (error: Error) => void = () => undefined;
    const waitPrecisely = () => new Promise<number>((_resolve, reject) => { fail = reject; });
    const gates = new FireGates({ clock, waitPrecisely });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const timely = gates.join(0, exactInstant(1100), 1099.98).catch((error: Error) => error);
      for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
      clock.throwing = true;
      await expect(gates.join(1, exactInstant(1100), 1099.98)).rejects.toThrow("Uhr kaputt");
      clock.throwing = false;
      fail(new Error("Präzisionswarten gescheitert"));
      expect(await timely).toBeInstanceOf(Error);
      for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("ungültige Frist wird abgelehnt", async () => {
    const gates = new FireGates({ clock: new SimLoop(), waitPrecisely: async () => 0 });
    await expect(gates.join(0, exactInstant(1100), Number.NaN)).rejects.toThrow(RangeError);
  });

  test("forJob: feste Plätze bestimmen die Freigabereihenfolge, nicht die Beitrittsreihenfolge", async () => {
    const sim = new SimLoop();
    const { waitPrecisely } = precise(sim);
    const gates = new FireGates({ clock: sim, waitPrecisely });
    const order: number[] = [];
    const handles = [0, 1, 2].map((rank) => gates.forJob(rank));
    for (const rank of [2, 0, 1]) void handles[rank]?.join(exactInstant(1100), 1099.98).then((r) => order.push(r.rank));
    await sim.drain();
    expect(order).toEqual([0, 1, 2]);
  });
});
