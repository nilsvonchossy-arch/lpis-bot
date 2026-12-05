import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import type { JobSpec } from "../../src/core/engine/job-runner.js";
import type { JobPhase } from "../../src/core/engine/job-machine.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import type { Clock, NavigationAdmission, PageAdapter, PageSnapshot } from "../../src/core/ports.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import type { Result } from "../../src/core/ports.js";

/**
 * LB-40c-A-N4 (OR-HOST §3, D-191, D-193): Entschärfen wirkt sofort in jeder Phase. Pflichttests T1–T8 und der
 * Phasen-Rückruf (FIRING vor der Zulassung des ersten Feuer-Loads).
 */
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const s18 = (): MatrixScenario => ({ ...loadScenario("S18"), latency });
const jobsFor = (count: number): JobSpec[] => Array.from({ length: count }, (_, index) => ({
  id: `job-${index + 1}`, sppId: `90000${index + 1}`, groups: [`900${index + 1}`], waitlist: "firstChoice",
}));
type Harness = ReturnType<typeof engineHarness>;
type Trace = { readonly event: string; readonly fields: Readonly<Record<string, unknown>> };

/** Tab, der jede Zulassung meldet (`onAdmit`) und gestartete Navigationen zählt. */
function observedPage(inner: PageAdapter, hooks: {
  readonly onAdmit?: (admitted: boolean) => void;
  readonly onStart?: () => void;
  readonly onSettled?: (result: Result<PageSnapshot>) => void;
}): PageAdapter {
  const wrap = (admit: NavigationAdmission): NavigationAdmission => () => {
    const result = admit();
    hooks.onAdmit?.(result.ok);
    if (!result.ok) {
      return result;
    }
    return { ok: true, value: { start: () => { result.value.start(); hooks.onStart?.(); } } };
  };
  return new Proxy(inner, {
    get(target, property) {
      if (property === "loadAndScan") {
        return async (url: string, admit: NavigationAdmission) => {
          const result = await target.loadAndScan(url, wrap(admit));
          hooks.onSettled?.(result);
          return result;
        };
      }
      if (property === "clickAndWait") {
        return (clickTarget: Parameters<PageAdapter["clickAndWait"]>[0], admit: NavigationAdmission) => target.clickAndWait(clickTarget, wrap(admit));
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Uhr, die den ersten passenden Schlaf festhält, bis der Test ihn freigibt (Stopp „im Schlaf“). */
function holdingClock(h: Harness, when: (deadline: number) => boolean) {
  let held: (() => void) | null = null;
  let reached!: () => void;
  const atHold = new Promise<void>((resolve) => { reached = resolve; });
  let used = false;
  const clock: Clock = {
    now: () => h.clock.now(),
    sleepUntil: (deadline) => {
      if (!used && when(deadline)) {
        used = true;
        return new Promise<void>((resolve) => {
          held = () => { void h.clock.sleepUntil(deadline).then(resolve); };
          reached();
        });
      }
      return h.clock.sleepUntil(deadline);
    },
  };
  return { clock, atHold, release: () => held?.() };
}

function plan(h: Harness, count: number, options: {
  readonly clock?: Clock;
  readonly onEvent?: (event: string, fields: Readonly<Record<string, unknown>>) => void;
  readonly onPhase?: (jobId: string, phase: JobPhase) => void;
  readonly page?: (jobId: string, inner: PageAdapter) => PageAdapter;
} = {}) {
  const trace: Trace[] = [];
  const scheduler = new Scheduler({
    clock: options.clock ?? h.clock, session: h.session, clockService: h.clockService, sink: h.sink,
    logger: { log: (event, fields) => { h.logger.log(event, fields); trace.push({ event, fields: fields ?? {} }); options.onEvent?.(event, fields ?? {}); } },
    createPage: (id) => (options.page ? options.page(id, h.newPage(id)) : h.newPage(id)),
    ...(options.onPhase ? { onPhase: options.onPhase } : {}),
  });
  for (const spec of jobsFor(count)) expect(scheduler.add(spec).ok).toBe(true);
  return { scheduler, trace };
}

const courseRequests = (h: Harness, jobId?: string) => h.fake.getRequests()
  .filter((entry) => entry.path.includes("DLVO") && (jobId === undefined || entry.jobId === jobId));
const noticesOf = (h: Harness, jobId: string) => h.notices.flatMap((notice) => (notice.kind === "notify" && notice.jobId === jobId ? [notice] : []));
const realTick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("LB-40c-A-N4: früher Stopp (OR-HOST §3)", () => {
  test("T1: Stopp im Schlaf vor dem Preflight → keine weitere Anfrage, gestoppt innerhalb von 50 ms Fake-Zeit", async () => {
    const h = engineHarness(s18());
    // Der erste lange Schlaf (> 30 s) ist ARMED → Preflight.
    const hold = holdingClock(h, (deadline) => deadline - h.clock.time > 30);
    const { scheduler } = plan(h, 1, { clock: hold.clock });
    const running = scheduler.run();
    await hold.atHold;
    const before = h.fake.getRequests().length;
    const stoppedAt = h.clock.time;
    scheduler.stop("job-1");
    const report = await running.each.get("job-1")!;
    const endedAt = h.clock.time;
    // Gegenprobe: Ohne frühen Stopp würde der Lauf nach der Freigabe des Schlafs weiterladen.
    await realTick();
    hold.release();
    await running.all;
    await realTick();
    expect(report.state.phase).toBe("GAVE_UP");
    expect(endedAt - stoppedAt).toBeLessThanOrEqual(0.05);
    expect(h.fake.getRequests().length).toBe(before);
    expect(noticesOf(h, "job-1")).toContainEqual(expect.objectContaining({ code: "job.stopped-by-user", level: "info" }));
    expect(noticesOf(h, "job-1").filter((notice) => notice.level === "alarm")).toEqual([]);
  });

  test("T2: Stopp während eines laufenden Keepalive-Loads → der Load endet normal, danach keine Anfrage mehr", async () => {
    const h = engineHarness(s18());
    let keepaliveDue = false;
    let stopAfterStart = false;
    let startsAfterStop = 0;
    let stopped = false;
    let inFlight: Result<PageSnapshot> | null = null;
    let requestsAtSettle = -1;
    const { scheduler } = plan(h, 1, {
      onEvent: (event) => { if (event === "job.keepalive") keepaliveDue = true; },
      page: (_id, inner) => observedPage(inner, {
        onStart: () => {
          if (stopped) startsAfterStop += 1;
          if (keepaliveDue && !stopped) {
            keepaliveDue = false;
            stopAfterStart = true;
          }
        },
        onSettled: (result) => {
          if (stopAfterStart && inFlight === null) {
            inFlight = result;
            requestsAtSettle = h.fake.getRequests().length;
          }
        },
      }),
    });
    // Stopp unmittelbar nach dem Start des Keepalive-Loads (die Anfrage ist unterwegs).
    const original = scheduler.stop.bind(scheduler);
    const running = scheduler.run();
    const poll = setInterval(() => {
      if (stopAfterStart && !stopped) {
        stopped = true;
        original("job-1");
      }
    }, 0);
    const report = await running.each.get("job-1")!;
    clearInterval(poll);
    await realTick();
    expect(stopped).toBe(true);
    expect(inFlight).toMatchObject({ ok: true });
    expect(startsAfterStop).toBe(0);
    expect(h.fake.getRequests().length).toBe(requestsAtSettle);
    expect(report.state.phase).toBe("GAVE_UP");
    expect(noticesOf(h, "job-1").filter((notice) => notice.level === "alarm")).toEqual([]);
  });

  test("T3: admit für einen gestoppten Auftrag → abgelehnt (stopped), nicht gestartet, nicht gebucht, Zähler unverändert", async () => {
    const clock = new JumpClock(1000, 0);
    let navigations = 0;
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => {
        navigations += 1;
        return { ok: true, value: { kind: "GROUPS", snapshotId: 1, opensAt: null, alert: null, rowsByLv: {} } };
      }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => ({ ok: false, error: { code: "invalid-state", details: "stale-snapshot" } }), "click"),
      scan: () => Promise.resolve({ ok: false, error: { code: "invalid-state" } }),
    };
    let stop = false;
    const { gate } = boundGate(page, clock, { fireAt: 1000, stopped: () => stop });
    expect((await gate.load(course(), "fire")).ok).toBe(true);
    const stats = gate.stats;
    const starts = gate.starts.length;
    stop = true;
    expect(await gate.load(course(), "fire")).toEqual({ ok: false, error: { code: "invalid-state", details: "stopped" } });
    expect(await gate.load(course(), "prep")).toEqual({ ok: false, error: { code: "invalid-state", details: "stopped" } });
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0)).toEqual({ ok: false, error: { code: "invalid-state", details: "stopped" } });
    expect(navigations).toBe(1);
    expect(gate.stats).toEqual(stats);
    expect(gate.starts.length).toBe(starts);
  });

  test("T4: Stopp beim Einstieg in die Erholung → kein Login, keine Anfrage", async () => {
    const h = engineHarness(s18());
    let scheduler: Scheduler | null = null;
    let at = -1;
    let eventsAt = -1;
    const planned = plan(h, 1, {
      onEvent: (event) => {
        if (event === "fire.gate-closed") h.session.reportExpired();
        if (event === "fire.session-lost-before-release" && at < 0) {
          at = h.fake.getRequests().length;
          eventsAt = h.events.length;
          scheduler?.stop("job-1");
        }
      },
    });
    scheduler = planned.scheduler;
    const report = await scheduler.run().each.get("job-1")!;
    await realTick();
    expect(at).toBeGreaterThan(0);
    expect(report.state.phase).toBe("GAVE_UP");
    expect(h.fake.getRequests().length).toBe(at);
    expect(h.events.slice(eventsAt).filter((event) => event.startsWith("session."))).toEqual([]);
    expect(h.session.current.phase).not.toBe("LOGGING_IN");
  });

  test("T5: alle Aufträge einer Öffnung gestoppt → Scheduler.run() endet, der Wartepunkt hat kein Mitglied mehr", async () => {
    const h = engineHarness(s18());
    let scheduler: Scheduler | null = null;
    let left: Readonly<Record<string, unknown>>[] = [];
    const planned = plan(h, 3, {
      onEvent: (event, fields) => {
        if (event === "fire.gate-closed") for (const id of ["job-1", "job-2", "job-3"]) scheduler?.stop(id);
        if (event === "fire.gate-left") left = [...left, fields];
      },
    });
    scheduler = planned.scheduler;
    const results = await scheduler.run().all;
    expect([...results.values()].map((report) => report.state.phase)).toEqual(["GAVE_UP", "GAVE_UP", "GAVE_UP"]);
    expect(left).toHaveLength(3);
    expect(left.at(-1)).toMatchObject({ remaining: 0 });
    expect(courseRequests(h).filter((entry) => entry.relativeToOpeningMs >= 0)).toEqual([]);
  });

  test("T6: Stopp eines von zwei Aufträgen derselben Öffnung → der andere feuert pünktlich (POST ≤ +60 ms) und unverändert", async () => {
    const firstPost = async (stop: boolean) => {
      const h = engineHarness(s18());
      let scheduler: Scheduler | null = null;
      const planned = plan(h, 2, { onEvent: (event) => { if (stop && event === "fire.gate-closed") scheduler?.stop("job-2"); } });
      scheduler = planned.scheduler;
      const results = await scheduler.run().all;
      const posts = courseRequests(h, "job-1").filter((entry) => entry.method === "POST");
      return { results, post: posts[0], job2: courseRequests(h, "job-2").filter((entry) => entry.relativeToOpeningMs >= 0).length };
    };
    const alone = await firstPost(false);
    const withStop = await firstPost(true);
    expect(withStop.results.get("job-1")?.state.phase).toBe("REGISTERED");
    expect(withStop.results.get("job-2")?.state.phase).toBe("GAVE_UP");
    expect(withStop.job2).toBe(0);
    expect(withStop.post).toBeDefined();
    expect(withStop.post!.relativeToOpeningMs).toBeLessThanOrEqual(60);
    expect(withStop.post!.relativeToOpeningMs).toBeCloseTo(alone.post!.relativeToOpeningMs, 0);
    expect(withStop.results.get("job-1")?.phases).toEqual(alone.results.get("job-1")?.phases);
  });

  test("T7: onPhase meldet ARMED → PREFLIGHT ohne anderes Ereignis; ein werfender Rückruf ändert den Ablauf nicht", async () => {
    const seen: [string, JobPhase][] = [];
    const h1 = engineHarness(s18());
    const reference = await plan(h1, 2, { onPhase: (id, phase) => { seen.push([id, phase]); } }).scheduler.run().all;
    const own = seen.filter(([id]) => id === "job-1").map(([, phase]) => phase);
    const armed = own.indexOf("ARMED");
    expect(armed).toBeGreaterThanOrEqual(0);
    expect(own[armed + 1]).toBe("PREFLIGHT");
    expect(own).toEqual(reference.get("job-1")?.phases);
    const h2 = engineHarness(s18());
    const planned = plan(h2, 2, { onPhase: () => { throw new Error("Anzeige kaputt"); } });
    const throwing = await planned.scheduler.run().all;
    expect([...throwing.values()].map((report) => report.phases)).toEqual([...reference.values()].map((report) => report.phases));
    expect(planned.trace.map(({ event }) => event)).toContain("scheduler.on-phase-failed");
  });

  test("PHASE (D-193): FIRING wird synchron vor der Zulassung des ersten Feuer-Loads gemeldet", async () => {
    const h = engineHarness(s18());
    const order: string[] = [];
    const { scheduler } = plan(h, 1, {
      onPhase: (_id, phase) => order.push(`phase:${phase}`),
      onEvent: (event, fields) => { if (event === "gate.navigate") order.push(`nav:${String(fields.purpose)}`); },
      page: (_id, inner) => observedPage(inner, { onAdmit: () => order.push("admit") }),
    });
    await scheduler.run().all;
    const firstFire = order.indexOf("nav:fire");
    expect(firstFire).toBeGreaterThan(0);
    const admitOfFirstFire = order.lastIndexOf("admit", firstFire);
    expect(order.indexOf("phase:FIRING")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("phase:FIRING")).toBeLessThan(admitOfFirstFire);
    // Kein Feuer-Load vor FIRING.
    expect(order.slice(0, order.indexOf("phase:FIRING")).filter((entry) => entry === "nav:fire")).toEqual([]);
  });
});

describe("LB-40c-A-N4 T8: Eigenschaftstest über zufällige Stoppzeitpunkte", () => {
  /** Deterministischer Zufall (mulberry32), damit ein roter Lauf nachvollziehbar ist. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const runs = 200;

  test(`nach dem Stopp keine neue Anfrage, kein Login, Lauf endet (${runs} Läufe, Seed 4711)`, async () => {
    // Länge eines vollständigen Laufs in Logger-Ereignissen (Stopp-Kandidaten).
    const reference = plan(engineHarness(s18()), 1);
    await reference.scheduler.run().all;
    const total = reference.trace.length;
    expect(total).toBeGreaterThan(20);
    const next = random(4711);
    const failures: string[] = [];
    for (let run = 0; run < runs; run++) {
      const k = 1 + Math.floor(next() * total);
      const h = engineHarness(s18());
      let count = 0;
      let stopped = false;
      let startsAfterStop = 0;
      let inFlight = 0;
      let inFlightAtStop = 0;
      let loggingInAtStop = false;
      let requestsAtStop = 0;
      let eventsAtStop = 0;
      let scheduler: Scheduler | null = null;
      const planned = plan(h, 1, {
        onEvent: () => {
          count += 1;
          if (count === k && !stopped) {
            stopped = true;
            inFlightAtStop = inFlight;
            loggingInAtStop = h.session.current.phase === "LOGGING_IN";
            requestsAtStop = h.fake.getRequests().length;
            eventsAtStop = h.events.length;
            scheduler?.stop("job-1");
          }
        },
        page: (_id, inner) => observedPage(inner, {
          onStart: () => { inFlight += 1; if (stopped) startsAfterStop += 1; },
          onSettled: () => { inFlight = Math.max(0, inFlight - 1); },
        }),
      });
      scheduler = planned.scheduler;
      const report = await scheduler.run().each.get("job-1")!;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const newRequests = h.fake.getRequests().length - requestsAtStop;
      const newLogins = h.events.slice(eventsAtStop).filter((event) => event === "session.transition").length;
      const finished = ["GAVE_UP", "UNCLEAR", "REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED"].includes(report.state.phase);
      const allowedInFlight = inFlightAtStop > 0 || loggingInAtStop;
      if (!stopped || startsAfterStop > 0 || (!allowedInFlight && newRequests > 0) || (!loggingInAtStop && newLogins > 0) || !finished) {
        failures.push(`Lauf ${run} (k=${k}/${total}): starts=${startsAfterStop} neu=${newRequests} inFlight=${inFlightAtStop} logins=${newLogins} phase=${report.state.phase}`);
      }
    }
    expect(failures).toEqual([]);
  }, 600_000);
});
