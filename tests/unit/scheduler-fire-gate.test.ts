import { describe, expect, test, vi } from "vitest";
import type { FireGateHandle } from "../../src/core/engine/fire-gate.js";
import type { JobRunnerDeps, JobRunReport, JobSpec } from "../../src/core/engine/job-runner.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import type { Logger } from "../../src/core/ports.js";

/** Verdrahtung D-109 (LB-40): Der Scheduler reicht je Auftrag eine FireGate-Sicht mit festem Platz durch. */
const captured: { spec: JobSpec; deps: JobRunnerDeps & { readonly fireGate?: FireGateHandle } }[] = [];

vi.mock("../../src/core/engine/job-runner.js", () => ({
  runJob: async (spec: JobSpec, deps: JobRunnerDeps): Promise<JobRunReport> => {
    captured.push({ spec, deps });
    return { state: { phase: "IDLE" } as unknown as JobRunReport["state"], phases: [], fire: null };
  },
}));

const { Scheduler } = await import("../../src/core/engine/scheduler.js");

describe("Scheduler: FireGate je Öffnung durchgereicht (D-109, LB-40)", () => {
  test("jeder Auftrag bekommt eine FireGate-Sicht; Freigabe in der Reihenfolge von add, auch bei umgekehrtem Beitritt", async () => {
    captured.length = 0;
    let time = 1000;
    // Timer werden als Makrotask zugestellt (nicht synchron beim Aufruf): sonst gälte jeder zweite Beitritt als verspätet (GP3).
    const clock = {
      now: () => (time += 0.00001),
      sleepUntil: (deadline: number) => new Promise<void>((resolve) => setImmediate(() => { time = Math.max(time, deadline); resolve(); })),
    };
    const spins: number[] = [];
    const events: string[] = [];
    const logger: Logger = { log: (event) => void events.push(event) };
    const clockService = {
      measure: vi.fn(), current: vi.fn(), fireAt: vi.fn(),
      waitPrecisely: async (deadline: number) => {
        spins.push(deadline);
        time = Math.max(time, deadline);
        return 0;
      },
    };
    const plan = new Scheduler({
      clock, session: {} as never, clockService: clockService as never, logger,
      createPage: () => ({}) as never,
    });
    for (let index = 1; index <= 4; index++) plan.add({ id: `job-${index}`, sppId: `90000${index}`, groups: [`900${index}`], waitlist: "firstChoice" });
    const { all, fireGates } = plan.run();
    await all;
    expect(captured.map(({ spec }) => spec.id)).toEqual(["job-1", "job-2", "job-3", "job-4"]);
    expect(captured.every(({ deps }) => typeof deps.fireGate?.join === "function")).toBe(true);
    // LB-40b: keine Zeitstaffel mehr; die Reihenfolge ordnet der Wartepunkt. Stopp je Auftrag (A3).
    expect(captured.map(({ deps }) => deps.fireOffset)).toEqual([undefined, undefined, undefined, undefined]);
    plan.stop("job-3");
    expect(captured.map(({ deps }) => deps.stopRequested?.())).toEqual([false, false, true, false]);
    const order: number[] = [];
    const joins = [...captured].reverse().map(({ deps }) => deps.fireGate?.join(exactInstant(1100), 1099.98).then((r) => order.push(r.rank)));
    await Promise.all(joins);
    expect(order).toEqual([0, 1, 2, 3]);
    expect(spins).toEqual([1099.98]);
    expect(fireGates.size).toBe(1);
    expect(events).toContain("fire.gate-closed");
  });

  test("jeder Lauf hat eigene Wartepunkte (keine Vermischung über run() hinweg)", () => {
    const clock = { now: () => 1000, sleepUntil: async () => undefined };
    const plan = new Scheduler({ clock, session: {} as never, clockService: {} as never, createPage: () => ({}) as never });
    expect(plan.run().fireGates).not.toBe(plan.run().fireGates);
  });
});
