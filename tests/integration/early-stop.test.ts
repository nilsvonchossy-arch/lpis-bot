import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import type { JobClock, JobSpec } from "../../src/core/engine/job-runner.js";
import type { JobPhase } from "../../src/core/engine/job-machine.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import type { Clock, NavigationAdmission, PageAdapter } from "../../src/core/ports.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import type { Result } from "../../src/core/ports.js";
import { OPEN_LIMIT, OPEN } from "../gemeinsam/frist.js";

/**
 * LB-40c-A-N4 (OR-HOST §3, D-191, D-193): Entschärfen wirkt sofort in jeder Phase. Pflichttests T1–T8 und der
 * Phasen-Rückruf (FIRING vor der Zulassung des ersten Feuer-Loads).
 */
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const s18 = (): MatrixScenario => ({ ...loadScenario("S18"), latency });
/** Öffnung in 15 min: Preflight, Keepalives (alle 120 s), FINAL_SYNC und Feuern in einem Lauf. */
const long = (): MatrixScenario => ({ ...loadScenario("S18"), opensInSec: 900, latency });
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
          const result = await target.loadAndScan(url, wrap(admit), OPEN_LIMIT);
          hooks.onSettled?.(result);
          return result;
        };
      }
      if (property === "clickAndWait") {
        return (clickTarget: Parameters<PageAdapter["clickAndWait"]>[0], admit: NavigationAdmission) => target.clickAndWait(clickTarget, wrap(admit), OPEN_LIMIT);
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
  readonly clockService?: JobClock;
} = {}) {
  const trace: Trace[] = [];
  const scheduler = new Scheduler({
    clock: options.clock ?? h.clock, session: h.session, clockService: options.clockService ?? h.clockService, sink: h.sink,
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
/** Alarme außer dem Signaturhinweis des Testsystems (synthetische Klicksignatur im Modus live, unabhängig vom Stopp). */
const alarmsOf = (h: Harness, jobId: string) => noticesOf(h, jobId)
  .filter((notice) => notice.level === "alarm" && !notice.code.includes("signature"));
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
    expect(alarmsOf(h, "job-1")).toEqual([]);
  });

  test("T2: Stopp während eines laufenden Keepalive-Loads → der Load endet normal, danach keine Anfrage mehr", async () => {
    const h = engineHarness(long());
    let keepaliveDue = false;
    let stopped = false;
    let startsAfterStop = 0;
    let requestsAtStop = -1;
    let inFlight: Result<PageSnapshot> | null = null;
    let scheduler: Scheduler | null = null;
    const planned = plan(h, 1, {
      onEvent: (event) => { if (event === "job.keepalive" && !stopped) keepaliveDue = true; },
      page: (_id, inner) => observedPage(inner, {
        onStart: () => {
          if (stopped) {
            startsAfterStop += 1;
            return;
          }
          if (keepaliveDue) {
            // Die Keepalive-Anfrage ist zugelassen und gebucht, aber noch nicht beim Server: Stopp jetzt.
            stopped = true;
            requestsAtStop = h.fake.getRequests().length;
            scheduler?.stop("job-1");
          }
        },
        onSettled: (result) => { if (stopped && inFlight === null) inFlight = result; },
      }),
    });
    scheduler = planned.scheduler;
    const report = await scheduler.run().each.get("job-1")!;
    await realTick();
    expect(stopped).toBe(true);
    expect(inFlight).toMatchObject({ ok: true });
    expect(startsAfterStop).toBe(0);
    const after = h.fake.getRequests().slice(requestsAtStop);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ jobId: "job-1", method: "GET" });
    expect(report.state.phase).toBe("GAVE_UP");
    expect(alarmsOf(h, "job-1")).toEqual([]);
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
    expect((await gate.load(course(), "fire", OPEN)).ok).toBe(true);
    const stats = gate.stats;
    const starts = gate.starts.length;
    stop = true;
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "stopped" } });
    expect(await gate.load(course(), "prep", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "stopped" } });
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0, OPEN, OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "stopped" } });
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
    // Unverändert: nicht später als ohne den Stopp (ohne den zweiten Auftrag eher früher), gleiche Phasenfolge.
    expect(withStop.post!.relativeToOpeningMs).toBeLessThanOrEqual(alone.post!.relativeToOpeningMs + 1);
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

describe("LB-40c-A-N4: Stopp während der Uhrmessung", () => {
  test("T8b: Stopp direkt nach dem Start der Messung → die laufende Stichprobe endet, danach keine weitere", async () => {
    const h = engineHarness(long());
    let scheduler: Scheduler | null = null;
    let requestsAtStop = -1;
    const clockService: JobClock = {
      measure: (deadline, signal) => {
        const measuring = h.clockService.measure(deadline, signal);
        if (requestsAtStop < 0) {
          // Die erste Stichprobe ist gesendet; jetzt entschärft Nils.
          requestsAtStop = h.fake.getRequests().length;
          scheduler?.stop("job-1");
        }
        return measuring;
      },
      current: (deadline, signal) => h.clockService.current(deadline, signal),
      fireAt: (opensAt, sync, fireUrl, arrivalOffset) => h.clockService.fireAt(opensAt, sync, fireUrl, arrivalOffset),
      waitPrecisely: (deadline) => h.clockService.waitPrecisely(deadline),
      get latest() { return h.clockService.latest; },
    };
    const planned = plan(h, 1, { clockService });
    scheduler = planned.scheduler;
    const report = await scheduler.run().each.get("job-1")!;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(report.state.phase).toBe("GAVE_UP");
    expect(requestsAtStop).toBeGreaterThanOrEqual(0);
    expect(h.fake.getRequests().length - requestsAtStop).toBeLessThanOrEqual(1);
    expect(planned.trace.map(({ event }) => event)).toContain("clock.shared-stopped");
  });
});

describe("PR-35 G-1: vor run() gestoppter Auftrag startet nicht", () => {
  test("Probe des Prüfers: 5 Aufträge einer Öffnung, stop(job-3) vor run(), zwei Nachrücker → job-3 ohne Tab, ohne Request, ohne opening-full", async () => {
    const h = engineHarness(s18());
    const opened: string[] = [];
    const scheduler = new Scheduler({
      clock: h.clock, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger,
      createPage: (id) => { opened.push(id); return h.newPage(id); },
    });
    const opensAt = exactInstant(h.fake.opensAtMs / 1000);
    for (const spec of jobsFor(5)) expect(scheduler.add({ ...spec, opensAt }).ok).toBe(true);
    scheduler.stop("job-3");
    // Nachrücker auf dem Planpunkt des gestoppten Auftrags; ein zweiter ist über der Grenze.
    expect(scheduler.add({ ...jobsFor(3)[2]!, id: "job-6", opensAt }).ok).toBe(true);
    expect(scheduler.add({ ...jobsFor(3)[2]!, id: "job-7", opensAt }).ok).toBe(false);
    const results = await scheduler.run().all;
    expect(results.get("job-3")?.state.phase).toBe("GAVE_UP");
    expect(opened).not.toContain("job-3");
    expect(h.fake.getRequests().filter((entry) => entry.jobId === "job-3")).toEqual([]);
    expect(noticesOf(h, "job-3").map((notice) => `${notice.level}:${notice.code}`)).toEqual(["info:job.stopped-by-user"]);
    for (const id of ["job-1", "job-2", "job-4", "job-5", "job-6"]) expect(results.get(id)?.state.phase, id).toBe("REGISTERED");
    expect(h.notices.filter((notice) => notice.kind === "notify" && notice.code === "job.opening-full").map((notice) => notice.kind === "notify" ? notice.jobId : "")).toEqual(["job-7"]);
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
    /** Stopp-Kandidaten: jedes Logger-Ereignis, jeder Schlaf (Stopp im Schlaf), jeder Navigationsstart (Anfrage unterwegs). */
    const instrumented = (h: Harness, point: () => void) => {
      const clock: Clock = { now: () => h.clock.now(), sleepUntil: (deadline) => { point(); return h.clock.sleepUntil(deadline); } };
      return { clock, onEvent: () => point() };
    };
    let total = 0;
    {
      const h = engineHarness(long());
      const probe = instrumented(h, () => { total += 1; });
      const reference = plan(h, 1, { clock: probe.clock, onEvent: probe.onEvent, page: (_id, inner) => observedPage(inner, { onStart: () => { total += 1; } }) });
      const report = await reference.scheduler.run().each.get("job-1")!;
      expect(report.state.phase).toBe("REGISTERED");
    }
    expect(total).toBeGreaterThan(40);
    const next = random(4711);
    const failures: string[] = [];
    const phasesAtStop = new Set<string>();
    for (let run = 0; run < runs; run++) {
      const k = 1 + Math.floor(next() * total);
      const h = engineHarness(long());
      let count = 0;
      let stopped = false;
      let startsAfterStop = 0;
      let inFlight = 0;
      let inFlightAtStop = 0;
      let loggingInAtStop = false;
      let requestsAtStop = 0;
      let eventsAtStop = 0;
      let phase: JobPhase = "DRAFT";
      let measuring = 0;
      let measuringAtStop = false;
      let scheduler: Scheduler | null = null;
      // Laufende Uhrmessung zählen: eine schon gesendete Stichprobe darf zu Ende laufen.
      const counted = <T>(promise: Promise<T>) => { measuring += 1; return promise.finally(() => { measuring -= 1; }); };
      const clockService: JobClock = {
        measure: (deadline, signal) => counted(h.clockService.measure(deadline, signal)),
        current: (deadline, signal) => counted(h.clockService.current(deadline, signal)),
        fireAt: (opensAt, sync, fireUrl, arrivalOffset) => h.clockService.fireAt(opensAt, sync, fireUrl, arrivalOffset),
        waitPrecisely: (deadline) => h.clockService.waitPrecisely(deadline),
        get latest() { return h.clockService.latest; },
      };
      const point = () => {
        count += 1;
        if (count === k && !stopped) {
          stopped = true;
          inFlightAtStop = inFlight;
          measuringAtStop = measuring > 0;
          loggingInAtStop = h.session.current.phase === "LOGGING_IN";
          requestsAtStop = h.fake.getRequests().length;
          eventsAtStop = h.events.length;
          phasesAtStop.add(phase);
          scheduler?.stop("job-1");
        }
      };
      const probe = instrumented(h, point);
      const planned = plan(h, 1, {
        clock: probe.clock,
        clockService,
        onEvent: probe.onEvent,
        onPhase: (_id, next) => { phase = next; },
        page: (_id, inner) => observedPage(inner, {
          onStart: () => {
            if (stopped) startsAfterStop += 1;
            inFlight += 1;
            point();
          },
          onSettled: () => { inFlight = Math.max(0, inFlight - 1); },
        }),
      });
      scheduler = planned.scheduler;
      const report = await scheduler.run().each.get("job-1")!;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const newRequests = h.fake.getRequests().slice(requestsAtStop);
      const newLogins = h.events.slice(eventsAtStop).filter((event) => event === "session.transition").length;
      const terminal = ["GAVE_UP", "UNCLEAR", "REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED"].includes(report.state.phase);
      // Erlaubt ist nur, was beim Stopp schon unterwegs war: höchstens eine Anfrage dieses Tabs bzw. ein laufender Login.
      const allowed = (inFlightAtStop > 0 ? 1 : 0) + (measuringAtStop ? 1 : 0) + (loggingInAtStop ? 10 : 0);
      if (!stopped || startsAfterStop > 0 || newRequests.length > allowed || (!loggingInAtStop && newLogins > 0) || !terminal) {
        failures.push(`Lauf ${run} (k=${k}/${total}, Phase ${[...phasesAtStop].at(-1)}): starts=${startsAfterStop} neu=${newRequests.length} inFlight=${inFlightAtStop} messung=${measuringAtStop} logins=${newLogins} Ende=${report.state.phase}`);
      }
    }
    expect(failures).toEqual([]);
    // Die Stoppzeitpunkte decken die Phasen ab (vor dem Lauf bis zum Feuern).
    expect([...phasesAtStop]).toEqual(expect.arrayContaining(["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING"]));
  }, 600_000);
});
