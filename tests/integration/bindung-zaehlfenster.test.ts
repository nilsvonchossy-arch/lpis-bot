import { describe, expect, test } from "vitest";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { engineConfig } from "../../src/core/config.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { runJob, type JobClock, type JobSpec } from "../../src/core/engine/job-runner.js";
import { OpeningRegister, countWindowAround, openingUncertaintyProblems } from "../../src/core/engine/opening-binding.js";
import { RequestGate } from "../../src/core/engine/request-gate.js";
import { openingKey } from "../../src/core/engine/session-brake.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import type { ButtonAction, PageSnapshot } from "../../src/core/lpis/model.js";
import { exactInstant, pageOpening } from "../../src/core/lpis/opening.js";
import { deadlineAt, type EngineNotice, type Logger, type PageAdapter, type Result, type SessionPort, type TimeTransport } from "../../src/core/ports.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { boundGate } from "../gemeinsam/gate.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { rowControl } from "../gemeinsam/row-control.js";
import { OPEN_LIMIT, OPEN, ANY_TIME } from "../gemeinsam/frist.js";
/** PR-43 A1: Messung ohne Grenze nur ausdrücklich (vorher implizit über den Standardwert). */
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/**
 * LB-51 (OR-N3 §3): Bindung und Zählfenster im echten Ablauf (Scheduler + JobRunner + RequestGate). Die Tests benutzen
 * nur die öffentliche Scheduler-Schnittstelle, damit dieselben Szenarien als Gegenprobe auf 84b717c laufen.
 * „Server-Zähler“ ist die Liste der tatsächlichen Navigationen der Fake-Tabs (Zeit, Auftrag, Art).
 */
const site = "https://lpis.fake.test";
const start = 1_000_000;
const opensAt = start + 920;
type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;

function locked(id: number, lv: string, action: ButtonAction = "register"): Groups {
  const opening = pageOpening(opensAt);
  if (opening === null) throw new RangeError("keine volle Minute");
  // Die Zielzeile bleibt gesperrt: Die Feuer-Schleife lädt bis zur Grenze nach (AC-08), ohne zu klicken.
  return { kind: "GROUPS", snapshotId: id, opensAt: opening, alert: null, rowsByLv: { [lv]: { lv, free: 0, button: rowControl(action, false) } } };
}

interface Navigation { readonly job: string; readonly at: number; readonly kind: "load" | "click"; readonly url: string }

function environment() {
  const clock = new JumpClock(start, 0.0001);
  const server: Navigation[] = [];
  const events: { event: string; at: number; fields: Record<string, unknown> }[] = [];
  const logger: Logger = { log: (event, fields) => events.push({ event, at: clock.time, fields: { ...fields } }) };
  const notices: EngineNotice[] = [];
  const sink = { report: (notice: EngineNotice) => notices.push(notice) };
  let logins = 0;
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: async () => {
      logins += 1;
      return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${logins}/`, since: clock.now() } };
    },
  };
  const transport: TimeTransport = {
    measureHttpDate: async (_target, limit) => {
      const t0 = clock.now();
      clock.advance(0.01);
      const serverTime = Math.floor(clock.time - 0.005);
      clock.advance(0.01);
      return { ok: true, value: { limit, t0, t1: clock.now(), server: serverTime } };
    },
    measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
  };
  const session = new SessionManager(port, sink, logger);
  const clockService = new ClockService(clock, transport, clockProbeFor(`${site}/`), [], logger, sink);
  /** Fake-Tab: jede Navigation geht in den Server-Zähler; `hold` darf vor der Zulassung warten (Tab-Bereitstellung). */
  const page = (job: string, lv: string, hold?: (index: number) => Promise<void>, loggedOut?: (index: number) => boolean): PageAdapter => {
    let loads = 0;
    return {
      loadAndScan: async (url, admit) => {
        const index = loads++;
        await hold?.(index);
        return viaAdmission(admit, () => {
          server.push({ job, at: clock.time, kind: "load", url });
          clock.advance(0.03);
          if (loggedOut?.(index)) return { ok: true, value: { kind: "LOGGED_OUT" } } as Result<PageSnapshot>;
          return { ok: true, value: locked(index + 1, lv) } as Result<PageSnapshot>;
        });
      },
      scan: async () => ({ ok: true, value: locked(loads, lv) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => {
        server.push({ job, at: clock.time, kind: "click", url: "" });
        return { ok: false, error: { code: "io" } } as Result<PageSnapshot>;
      }, "click"),
    };
  };
  const codes = (job: string) => notices.flatMap((notice) => (notice.kind === "notify" && notice.jobId === job ? [notice.code] : []));
  /** Erster festgelegter Anker der Öffnung (Logereignis `fire.anchor`). */
  const anchor = () => {
    const fixed = events.find(({ event }) => event === "fire.anchor");
    return typeof fixed?.fields.start === "number" ? fixed.fields.start : Number.NaN;
  };
  /** Aktuelles Zählfenster Z (letztes `opening.window` bzw. `opening.window-widened`). */
  const window = () => {
    const last = events.filter(({ event }) => event === "opening.window" || event === "opening.window-widened").at(-1);
    const { start: from, end: to } = last?.fields ?? {};
    if (typeof from !== "number" || typeof to !== "number") throw new Error("kein Zählfenster");
    return { start: from, end: to };
  };
  return { clock, server, events, logger, notices, sink, session, clockService, page, codes, anchor, window };
}

const specOf = (id: string, lv: string): JobSpec => ({ id, sppId: `spp-${id}`, groups: [lv], waitlist: "firstChoice", opensAt: exactInstant(opensAt) });

describe("LB-51 Z1 (F1): später erster Anker, vorgezogener Adapterstart", () => {
  test("A hängt in der Tab-Bereitstellung bis nach der Öffnung, Bs FINAL_SYNC-Messung legt den Anker danach vor As GET → je Auftrag ≤ 15 Starts in [A, A + 10 s), Server = Gates", async () => {
    const env = environment();
    let measuring: () => void = () => undefined;
    const bMeasuring = new Promise<void>((resolve) => { measuring = resolve; });
    let aDone: () => void = () => undefined;
    const aNavigated = new Promise<void>((resolve) => { aDone = resolve; });
    // Eine echte Messung, danach dieselbe ohne Zeitverbrauch (sonst verschiebt die springende Uhr jede Messung um Sekunden).
    let measured: ReturnType<JobClock["measure"]> | null = null;
    const clockService: JobClock = {
      measure: async () => {
        if (env.clock.time >= opensAt - engineConfig.finalSyncBefore - 5 && env.clock.time < opensAt) {
          // B ist in FINAL_SYNC: Die Messung kommt erst zurück, nachdem A nach der Öffnung navigiert hat.
          measuring();
          await aNavigated;
        }
        measured ??= env.clockService.measure(openDeadline);
        return measured;
      },
      current: () => env.clockService.current(openDeadline),
      fireAt: (opening, sync, url, arrivalOffset) => env.clockService.fireAt(opening, sync, url, arrivalOffset),
      waitPrecisely: (deadline) => env.clockService.waitPrecisely(deadline),
    };
    const scheduler = new Scheduler({
      clock: env.clock, session: env.session, clockService, sink: env.sink, logger: env.logger,
      createPage: (id) => (id === "job-a"
        ? env.page(id, "9001", async (index) => {
          if (index !== 0) return;
          // As erster Load: Tab-Bereitstellung hängt, bis B misst; dann ist es kurz nach der Öffnung.
          await bMeasuring;
          env.clock.time = Math.max(env.clock.time, opensAt + 0.5);
          queueMicrotask(aDone);
        })
        : env.page(id, "9002")),
    });
    expect(scheduler.add(specOf("job-b", "9002")).ok).toBe(true);
    expect(scheduler.add(specOf("job-a", "9001")).ok).toBe(true);
    await scheduler.run().all;

    const anchor = env.anchor();
    expect(Number.isFinite(anchor)).toBe(true);
    const inBudget = (job: string) => env.server.filter((entry) => entry.job === job && entry.at >= anchor && entry.at < anchor + 10);
    // AC-08: je Auftrag höchstens 15 Navigationen in [A, A + 10 s), gezählt am Server.
    expect(inBudget("job-a").length).toBeLessThanOrEqual(15);
    expect(inBudget("job-b").length).toBeLessThanOrEqual(15);
    // As GET nach der Öffnung lag im Fenster: entweder gar nicht gestartet oder gezählt (dann bleibt As Rest im Budget).
    const aEarly = env.server.filter((entry) => entry.job === "job-a" && entry.at >= opensAt && entry.at < opensAt + 1);
    expect(aEarly.length + inBudget("job-a").filter((entry) => entry.at >= opensAt + 1).length).toBeLessThanOrEqual(15);
    // Server-Zähler = Summe der Gate-Starts (jede gebuchte Navigation protokolliert das Gate als `gate.navigate`).
    expect(env.events.filter(({ event }) => event === "gate.navigate")).toHaveLength(env.server.length);
    // Kein Start im Fenster fehlt im Gate: Jedes Gate hat mindestens so viele Fensterstarts gezählt, wie der Server von
    // seinem Auftrag in [A, A + 10 s) gesehen hat (`gate.navigate` trägt den Gate-Zähler, Zuordnung über den Zeitpunkt).
    for (const job of ["job-a", "job-b"]) {
      const times = new Set(env.server.filter((entry) => entry.job === job).map((entry) => entry.at));
      const counted = env.events
        .filter(({ event, at, fields }) => event === "gate.navigate" && times.has(typeof fields.at === "number" ? fields.at : at))
        .reduce((max, { fields }) => Math.max(max, typeof fields.inWindow === "number" ? fields.inWindow : 0), 0);
      expect(inBudget(job).length, job).toBeLessThanOrEqual(counted);
    }
  });
});

/** Uhrmessung ohne Zeitverbrauch nach der ersten echten (die springende Uhr verschiebt sonst jede Messung um Sekunden). */
function cachedClock(env: ReturnType<typeof environment>, before?: () => Promise<void> | void, shift = 0): JobClock {
  let measured: ReturnType<JobClock["measure"]> | null = null;
  return {
    measure: async () => {
      await before?.();
      // `shift`: Uhrsprung der Messung gegenüber der Bindungsschätzung (Offset größer → Öffnung früher auf der Engine-Uhr).
      measured ??= env.clockService.measure(openDeadline).then((sync) => ({ ...sync, offset: sync.offset + shift }));
      return measured;
    },
    current: () => env.clockService.current(openDeadline),
    fireAt: (opening, sync, url, arrivalOffset) => env.clockService.fireAt(opening, sync, url, arrivalOffset),
    waitPrecisely: (deadline) => env.clockService.waitPrecisely(deadline),
  };
}

/** Server-Starts eines Auftrags in [start, end). */
const startsIn = (server: readonly Navigation[], job: string, window: { start: number; end: number }) =>
  server.filter((entry) => entry.job === job && entry.at >= window.start && entry.at < window.end).length;

describe("LB-51 Z2: Anker vor der Navigation (übliche Reihenfolge)", () => {
  test("zwei Aufträge ohne Verzögerung: ein Anker, Server = Gates in Z, je Auftrag ≤ 15 in Z", async () => {
    const env = environment();
    const scheduler = new Scheduler({
      clock: env.clock, session: env.session, clockService: cachedClock(env), sink: env.sink, logger: env.logger,
      createPage: (id) => env.page(id, id === "job-a" ? "9001" : "9002"),
    });
    expect(scheduler.add(specOf("job-a", "9001")).ok).toBe(true);
    expect(scheduler.add(specOf("job-b", "9002")).ok).toBe(true);
    const run = scheduler.run();
    await run.all;
    const key = openingKey(exactInstant(opensAt), "job-a");
    const window = run.openings.window(key);
    if (window === null) throw new Error("kein Zählfenster");
    expect(env.events.filter(({ event }) => event === "fire.anchor")).toHaveLength(1);
    const anchor = env.anchor();
    expect(anchor).toBeGreaterThanOrEqual(window.start);
    expect(anchor + 10).toBeLessThanOrEqual(window.end);
    for (const job of ["job-a", "job-b"]) expect(startsIn(env.server, job, window), job).toBeLessThanOrEqual(15);
    expect(run.brake.count(key, window)).toBe(env.server.filter((entry) => entry.at >= window.start && entry.at < window.end).length);
  });

  test("später Beitritt übernimmt Z und A unverändert (auch mit abweichender Schätzung innerhalb von ε)", () => {
    const clock = new JumpClock(900, 0);
    const events: string[] = [];
    const register = new OpeningRegister(clock, { log: (event) => events.push(event) });
    const key = openingKey(exactInstant(1020), "a");
    register.open(key, 1000);
    const anchor = register.fix(key, 1000.2);
    register.open(key, 1001);
    expect(register.window(key)).toEqual(countWindowAround(1000));
    expect(register.fix(key, 1001.3)).toBe(anchor);
    expect(events).toContain("fire.anchor-kept");
    expect(events).not.toContain("opening.window-widened");
  });
});

describe("LB-51 Z3 (F2): opens:-Auftrag, Seite schon offen ohne Countdown", () => {
  const openGroups = (id: number, lv: string, action: ButtonAction = "register"): Groups =>
    ({ kind: "GROUPS", snapshotId: id, opensAt: null, alert: null, rowsByLv: { [lv]: { lv, free: 3, button: rowControl(action) } } });
  function openPage(env: ReturnType<typeof environment>, lv: string, firstLoadTakes: number): PageAdapter {
    let loads = 0;
    return {
      loadAndScan: async (url, admit) => viaAdmission(admit, () => {
        env.server.push({ job: "job-a", at: env.clock.time, kind: "load", url });
        env.clock.advance(loads++ === 0 ? firstLoadTakes : 0.03);
        return { ok: true, value: openGroups(loads, lv) } as Result<PageSnapshot>;
      }),
      scan: async () => ({ ok: true, value: openGroups(loads, lv) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => {
        env.server.push({ job: "job-a", at: env.clock.time, kind: "click", url: "" });
        return { ok: true, value: { ...openGroups(100, lv, "unregister"), alert: "Testanmeldung erfolgreich." } } as Result<PageSnapshot>;
      }, "click"),
    };
  }
  const deps = (env: ReturnType<typeof environment>, page: PageAdapter) =>
    ({ clock: env.clock, page, session: env.session, clockService: cachedClock(env), sink: env.sink, logger: env.logger });

  test("jetzt in Z → Feuern unter opens:, nur ein Schlüssel; Anker = max(Schätzung, jetzt) in Z", async () => {
    const env = environment();
    env.clock.time = opensAt - engineConfig.openingUncertainty - 0.2; // erster Load startet vor Z.start, die Seite kommt in Z zurück
    const report = await runJob(specOf("job-a", "9001"), deps(env, openPage(env, "9001", 0.5)));
    expect(report.phases).toContain("FIRING");
    expect(report.state.phase).toBe("REGISTERED");
    const keys = new Set(env.events.filter(({ event }) => event === "fire.anchor" || event === "opening.window").map(({ fields }) => fields.key));
    expect([...keys]).toEqual([`opens:${opensAt}`]);
    // Die Messung beim Feuern verbraucht auf der springenden Uhr Zeit: A = max(Schätzung, jetzt), in Z.
    const window = { start: opensAt - engineConfig.openingUncertainty, end: opensAt + engineConfig.openingUncertainty + 10 };
    expect(env.anchor()).toBeGreaterThanOrEqual(opensAt);
    expect(env.anchor()).toBeLessThan(window.end);
    expect(env.server.filter((entry) => entry.at >= window.start && entry.at < window.end).length).toBeLessThanOrEqual(15);
  });

  test("Seite erst nach Z offen zurück → NEEDS_ATTENTION (laut und anhalten), kein weiterer Load", async () => {
    const env = environment();
    env.clock.time = opensAt - engineConfig.openingUncertainty - 0.2;
    const report = await runJob(specOf("job-a", "9001"), deps(env, openPage(env, "9001", 20)));
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(report.state.attention).toMatchObject({ reason: "opening-changed", details: "opening-passed" });
    expect(env.server).toHaveLength(1);
    expect(env.codes("job-a")).toContain("job.missed");
  });

  test("Auftrag beginnt erst hinter Z → kein Load, laut angehalten (NEEDS_ATTENTION, job.started-too-late)", async () => {
    const env = environment();
    env.clock.time = opensAt + 30;
    const report = await runJob(specOf("job-a", "9001"), deps(env, openPage(env, "9001", 0.5)));
    expect(env.server).toHaveLength(0);
    expect(report.phases).not.toContain("FIRING");
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "started-too-late", from: "DRAFT" } });
    expect(env.codes("job-a")).toContain("job.started-too-late");
  });
});

describe("LB-51 Z4 (F3): Session-Epoche", () => {
  test("Ablauf, während der Fire-Load vor goto wartet → session-changed, kein Request mit der alten URL, neue URL danach", async () => {
    const env = environment();
    let expiredAt = Number.NaN;
    let oldBase = "";
    const page = env.page("job-a", "9001", async () => {
      if (Number.isNaN(expiredAt) && env.clock.time >= opensAt - 1) {
        oldBase = env.session.current.baseUrl ?? "";
        expiredAt = env.clock.time;
        // LB-34-AUDIT-N6 (OR-SESSION-C §2): Ein Verlust nur aus dem Zustand ist kein Beleg; ein anderer Auftrag sieht die
        // Logout-Seite und erholt sich mit Beleg der aktuellen Epoche.
        void userRelogin(env.session, "job-x");
      }
    });
    const report = await runJob(specOf("job-a", "9001"), {
      clock: env.clock, page, session: env.session, clockService: cachedClock(env), sink: env.sink, logger: env.logger,
    });
    expect(oldBase).not.toBe("");
    expect(env.server.filter((entry) => entry.at >= expiredAt && entry.url.startsWith(oldBase))).toHaveLength(0);
    expect(env.server.some((entry) => entry.at >= expiredAt)).toBe(true);
    // Abgelehnt am Navigationspunkt (laut), danach neue URL. LB-34-AUDIT-N6 (Regel-6-Meldung): Die Erholung hat der
    // Auftrag mit dem Beleg gemacht; job-a übernimmt die neue Session laut (`job.session-changed`) statt selbst einen
    // Login zu starten (ein Verlust nur aus dem Zustand ist kein Beleg, OR-SESSION-C §2).
    expect(env.events.map(({ event }) => event)).toContain("gate.session-changed");
    expect(env.codes("job-a")).toContain("job.session-changed");
    const fresh = env.session.current.baseUrl ?? "";
    expect(fresh).not.toBe(oldBase);
    expect(env.server.some((entry) => entry.at >= expiredAt && entry.url.startsWith(fresh))).toBe(true);
  });

  test("während LOGGING_IN: alte Epoche wird abgelehnt, auch nach dem neuen Login", async () => {
    const clock = new JumpClock(1000, 0);
    let release: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let logins = 0;
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async () => {
        logins += 1;
        if (logins === 2) await pending;
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${logins}/`, since: clock.now() } };
      },
    };
    const session = new SessionManager(port, { report: () => undefined });
    expect((await session.ensure("job-a", OPEN, ANY_TIME)).ok).toBe(true);
    const old = session.epoch;
    expect(session.isCurrent(old)).toBe(true);
    session.reportExpired(old);
    // LB-34-AUDIT-N5 (D-260): Erholung mit Logout-Beleg der abgemeldeten Epoche.
    const renewing = session.ensure("job-a", OPEN, ANY_TIME, { reason: "logout-observed", evidence: { epoch: old, evidence: "logout-document" } });
    expect(session.current.phase).toBe("LOGGING_IN");
    expect(session.isCurrent(old)).toBe(false);
    const navigations: number[] = [];
    const tab: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => { navigations.push(clock.time); return { ok: true, value: locked(1, "9001") }; }),
      scan: async () => ({ ok: true, value: locked(1, "9001") }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const { gate } = boundGate(tab, clock, { fireAt: 1000, session });
    expect(await gate.load({ url: `${site}/kdcs/i/s1/DLVO`, epoch: old }, "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-changed" } });
    release();
    expect((await renewing).ok).toBe(true);
    expect(await gate.load({ url: `${site}/kdcs/i/s1/DLVO`, epoch: old }, "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-changed" } });
    expect((await gate.load({ url: `${site}/kdcs/i/s2/DLVO`, epoch: session.epoch }, "fire", OPEN)).ok).toBe(true);
    expect(navigations).toHaveLength(1);
  });
});

describe("LB-51 Z5: Z wird erweitert, nie verkleinert; Invariante zu ε", () => {
  test("Uhrsprung > ε erweitert Z laut, kleinere Schätzung verkleinert nie; Anker außerhalb erweitert ebenfalls", () => {
    const clock = new JumpClock(900, 0);
    const events: string[] = [];
    const register = new OpeningRegister(clock, { log: (event) => events.push(event) });
    const key = openingKey(exactInstant(1020), "a");
    register.open(key, 1000);
    // Innerhalb von Z deckt ε die Abweichung: Z bleibt, keine Warnung.
    register.refine(key, 1002);
    expect(register.window(key)).toEqual(countWindowAround(1000));
    expect(events).not.toContain("opening.window-widened");
    // Außerhalb von Z (Sprung > ε): Hülle, laut.
    register.refine(key, 1015);
    const hull = { start: countWindowAround(1000).start, end: countWindowAround(1015).end };
    expect(register.window(key)).toEqual(hull);
    expect(events).toContain("opening.window-widened");
    register.refine(key, 1000);
    expect(register.window(key)).toEqual(hull);
    // Ein Anker, dessen [A, A + 10 s) über Z hinausgeht, erweitert ebenfalls.
    register.fix(key, 1020);
    expect(register.window(key)).toEqual({ start: hull.start, end: 1030 });
  });

  test("Invariante: Standard erfüllt, ε unter Uhrfehler + Vorlauf + Spin schlägt fehl", () => {
    expect(openingUncertaintyProblems()).toEqual([]);
    // LB-VORLAUF (D-346, D-347 A3): Anker = Standard-Feuerzeitpunkt, Vorlauf-Request bis 3 s + 0,02 s davor →
    // ε ≥ 2 × 0,5 + 0,02 + 3,02 + 0,03 = 4,07 s; Konfiguration 4,1 s.
    expect(engineConfig.openingSendLead).toBe(3);
    expect(engineConfig.openingUncertainty).toBe(4.1);
    expect(openingUncertaintyProblems({ openingUncertainty: 4.07, openingSendLead: 3 })).toEqual([]);
    expect(openingUncertaintyProblems({ openingUncertainty: 4.06, openingSendLead: 3 })).toHaveLength(1);
    // Gegenprobe: das alte ε (3 s) trägt den neuen Vorlauf nicht.
    expect(openingUncertaintyProblems({ openingUncertainty: 3, openingSendLead: 3 })).toHaveLength(1);
    expect(openingUncertaintyProblems({ openingUncertainty: 2, openingSendLead: 1 })).toHaveLength(1);
    expect(openingUncertaintyProblems({ openingUncertainty: 3, openingSendLead: 1 }, { maxWebUncertainty: 1, localUncertainty: 0.5, safetyMargin: 0.02, spinLead: 0.04 })).toHaveLength(1);
    expect(openingUncertaintyProblems({ openingUncertainty: 3, openingSendLead: -1 })).toHaveLength(1);
  });
});

describe("LB-51 Z6: Anker ohne Messung bis Z.start", () => {
  test("Register: ab Z.start Schätzung als Anker mit Warnung; eine spätere Messung ändert A nicht", () => {
    const clock = new JumpClock(990, 0);
    const events: string[] = [];
    const register = new OpeningRegister(clock, { log: (event) => events.push(event) });
    const key = openingKey(exactInstant(1020), "a");
    register.open(key, 1000);
    expect(register.anchor(key)).toBeNull();
    clock.time = 997;
    expect(register.anchor(key)?.start).toBe(1000);
    expect(events).toContain("opening.anchor-estimated");
    register.refine(key, 1001);
    expect(register.fix(key, 1001.4).start).toBe(1000);
    expect(events).toContain("opening.estimate-after-anchor");
  });

  test("Ablauf: FINAL_SYNC-Messung kommt erst nach Z.start zurück → Anker = Schätzung, Warnung, Server ≤ 15 in Z", async () => {
    const env = environment();
    const clockService = cachedClock(env, () => {
      // Zweite Messung (FINAL_SYNC) hängt bis kurz vor der Öffnung, also nach Z.start.
      if (env.clock.time >= opensAt - engineConfig.finalSyncBefore - 5 && env.clock.time < opensAt) env.clock.time = opensAt - 1;
    });
    const report = await runJob(specOf("job-a", "9001"), {
      clock: env.clock, page: env.page("job-a", "9001"), session: env.session, clockService, sink: env.sink, logger: env.logger,
    });
    expect(env.events.map(({ event }) => event)).toContain("opening.anchor-estimated");
    expect(env.events.filter(({ event }) => event === "fire.anchor")).toHaveLength(1);
    expect(report.phases).toContain("FIRING");
    const anchor = env.anchor();
    const window = env.window();
    expect(anchor).toBeGreaterThanOrEqual(window.start);
    expect(anchor + 10).toBeLessThanOrEqual(window.end);
    expect(startsIn(env.server, "job-a", window)).toBeLessThanOrEqual(15);
    expect(startsIn(env.server, "job-a", { start: anchor, end: anchor + 10 })).toBeLessThanOrEqual(15);
  });
});

describe("LB-51 Z8 (F5): Frist verstreicht zwischen Prüfung und Zulassung des Klicks", () => {
  test("kein Klick gezählt, kein unklarer Ausgang", async () => {
    const clock = new JumpClock(1000, 0);
    const openRow: Groups = { kind: "GROUPS", snapshotId: 1, opensAt: null, alert: null, rowsByLv: { "9001": { lv: "9001", free: 3, button: rowControl("register") } } };
    const clicks: number[] = [];
    let loads = 0;
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => {
        loads += 1;
        clock.time = 1119.9; // der Load endet kurz vor der Frist
        return { ok: true, value: { ...openRow, snapshotId: loads } };
      }),
      scan: async () => ({ ok: true, value: openRow }),
      clickAndWait: async (_target, admit) => {
        clock.time = 1120.3; // Tab-Bereitstellung bis hinter die Feuerfrist
        return viaAdmission(admit, () => { clicks.push(clock.time); return { ok: true, value: openRow }; }, "click");
      },
    };
    const { gate } = boundGate(page, clock, { fireAt: 1000 });
    const events: string[] = [];
    const report = await runFireLoop({ target: { url: "u", epoch: 0 }, groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, gate, clock, undefined, { log: (event) => events.push(event) });
    expect(clicks).toHaveLength(0);
    expect(report.clicks).toBe(0);
    expect(report.result).not.toMatchObject({ reason: "click-outcome-unknown" });
    expect(events).not.toContain("gate.click-outcome-unknown");
    expect(gate.stats.submits).toBe(0);
  });
});

describe("LB-51 Z9 (F6) + N2 (GP10, D-113): Netzfehler in der Vorbereitung", () => {
  /** Auftrag, dessen Loads mit den Nummern in `failing` nach der Zulassung mit einem Timeout enden (oder `page` liefern). */
  async function runWith(failing: ReadonlySet<number>, replace?: (index: number) => Result<PageSnapshot> | null, unasked?: ReadonlySet<number>) {
    const env = environment();
    let loads = 0;
    const real = env.page("job-a", "9001");
    const page: PageAdapter = {
      loadAndScan: async (url, admit) => {
        loads += 1;
        const custom = replace?.(loads) ?? null;
        if (unasked?.has(loads)) {
          // Adapter mit verletzter Port-Semantik: lädt ohne `admit` und meldet einen Timeout ohne `not-started`.
          env.server.push({ job: "job-a", at: env.clock.time, kind: "load", url });
          env.clock.advance(1);
          return { ok: false, error: { code: "timeout" } };
        }
        if (!failing.has(loads) && custom === null) return real.loadAndScan(url, admit, OPEN_LIMIT);
        const admitted = admit();
        if (!admitted.ok) return { ok: false, error: admitted.error };
        admitted.value.start();
        env.server.push({ job: "job-a", at: env.clock.time, kind: "load", url });
        return custom ?? { ok: false, error: { code: "timeout", details: "Timeout 60000ms exceeded" } };
      },
      scan: () => real.scan(OPEN_LIMIT),
      clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
    };
    const report = await runJob(specOf("job-a", "9001"), {
      clock: env.clock, page, session: env.session, clockService: cachedClock(env), sink: env.sink, logger: env.logger,
    });
    // LB-40c-A 1a: Warnung `job.network-warning` (info), Alarm `job.network-alarm`; `job.attention.network` ist nie dabei.
    const network = env.notices.flatMap((notice) => (notice.kind === "notify" && notice.code.startsWith("job.network-") ? [`${notice.level}:${notice.code}`] : []))
      .map((entry) => ({ "info:job.network-warning": "info", "alarm:job.network-alarm": "alarm" })[entry] ?? entry);
    expect(env.codes("job-a")).not.toContain("job.attention.network");
    const errors = env.events.filter(({ event }) => event === "job.network-error").map(({ fields }) => fields.at);
    return { env, report, network, errors, loads: () => loads };
  }

  test("Keepalive: Adapter-Timeout nach Zulassung ist ein Netzfehler (nicht unterdrückt): Warnung, im Takt weiter, kein Stopp", async () => {
    const { env, report, network, errors } = await runWith(new Set([3]));
    expect(env.events.map(({ event }) => event)).not.toContain("job.prep-suppressed");
    expect(errors).toEqual(["keepalive"]);
    expect(network).toEqual(["info"]);
    expect(report.phases).not.toContain("NEEDS_ATTENTION");
    expect(report.phases).toContain("FIRING");
    // Im Takt: der nächste Keepalive kommt frühestens `keepaliveEvery` nach dem gescheiterten Versuch.
    const loadsAt = env.server.filter((entry) => entry.kind === "load").map((entry) => entry.at);
    expect((loadsAt[3] ?? 0) - (loadsAt[2] ?? 0)).toBeGreaterThanOrEqual(30 - 1e-6);
  });

  test("zwei Netzfehler in Folge → Warnung, dann Alarm; der Auftrag bleibt scharf; Zähler nach Erfolg zurück", async () => {
    const { report, network, errors } = await runWith(new Set([3, 4, 6]));
    expect(errors).toEqual(["keepalive", "keepalive", "keepalive"]);
    expect(network).toEqual(["info", "alarm", "info"]);
    expect(report.phases).not.toContain("NEEDS_ATTENTION");
    expect(report.phases).toContain("FIRING");
  });

  test("Netzfehler im FINAL_SYNC-Reload → Warnung, weiter in die Feuer-Schleife", async () => {
    const probe = await runWith(new Set());
    // Anzahl der Vorbereitungs-Loads bis FINAL_SYNC aus einem ungestörten Lauf: der letzte vor dem ersten Fire-Load.
    const prep = probe.env.events.filter(({ event, fields }) => event === "gate.navigate" && fields.purpose === "prep").length;
    const { report, errors, network } = await runWith(new Set([prep]));
    expect(errors).toEqual(["final-sync"]);
    expect(network).toEqual(["info"]);
    expect(report.phases).toContain("FIRING");
    expect(report.phases).not.toContain("NEEDS_ATTENTION");
  });

  test.each([
    ["Keepalive", "keepalive"],
    ["FINAL_SYNC", "final-sync"],
    ["erster Fire-Load", "fire"],
  ] as const)("N3 (GP11 R1): ungeklärter GET-Start im %s → laut anhalten (Alarm, unclear-start), keine weitere Navigation", async (_name, index) => {
    const probe = await runWith(new Set());
    const prep = probe.env.events.filter(({ event, fields }) => event === "gate.navigate" && fields.purpose === "prep").length;
    const at = index === "keepalive" ? 3 : index === "final-sync" ? prep : prep + 1;
    const { env, report, errors } = await runWith(new Set(), undefined, new Set([at]));
    expect(errors).toEqual([]);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "unclear-start" } });
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "alarm", code: "job.unclear-start" }));
    expect(env.server.filter((entry) => entry.kind === "load")).toHaveLength(at);
    expect(env.server.filter((entry) => entry.kind === "click")).toHaveLength(0);
  });

  test("Inhaltsbefund im Keepalive stoppt weiter sofort (layout → NEEDS_ATTENTION)", async () => {
    const { report, errors } = await runWith(new Set(), (index) => (index === 3 ? { ok: true, value: { kind: "NO_TABLE" } } : null));
    expect(errors).toEqual([]);
    expect(report.state.attention).toMatchObject({ reason: "layout" });
  });
});

describe("LB-51 Z10 (F7): synchroner Wurf im stillen Login", () => {
  test("→ FAILED, nicht LOGGING_IN; ein Folgeauftrag bekommt einen neuen Login", async () => {
    let calls = 0;
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: (() => {
        calls += 1;
        if (calls === 1) throw new Error("synchron");
        return Promise.resolve({ ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${calls}/`, since: 0 } });
      }) as SessionPort["silentLogin"],
    };
    const session = new SessionManager(port, { report: () => undefined });
    const first = await session.ensure("job-a", OPEN, ANY_TIME);
    expect(first.ok).toBe(false);
    expect(session.current.phase).not.toBe("LOGGING_IN");
    const second = await Promise.race([
      session.ensure("job-b", OPEN, ANY_TIME),
      new Promise<"hängt">((resolve) => setTimeout(() => resolve("hängt"), 1000)),
    ]);
    expect(second).toMatchObject({ ok: true });
    expect(calls).toBe(2);
  });
});

describe("LB-51 Z10b: Ausnahme nach dem Port-Aufruf", () => {
  test("Ergebnis des Ports wirft beim Lesen → FAILED, Wartende erhalten einen Fehler, kein Hängen in LOGGING_IN", async () => {
    let calls = 0;
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async () => {
        calls += 1;
        if (calls === 1) {
          return { ok: true, get value(): never { throw new Error("kaputtes Ergebnis"); } } as unknown as Awaited<ReturnType<SessionPort["silentLogin"]>>;
        }
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${calls}/`, since: 0 } };
      },
    };
    const codes: string[] = [];
    const session = new SessionManager(port, { report: (notice) => { if (notice.kind === "notify") codes.push(notice.code); } });
    expect(await session.ensure("job-a", OPEN, ANY_TIME)).toMatchObject({ ok: false, error: { code: "io", details: "kaputtes Ergebnis" } });
    expect(session.current.phase).not.toBe("LOGGING_IN");
    expect((await session.ensure("job-b", OPEN, ANY_TIME)).ok).toBe(true);
  });
});

describe("LB-51-N1 Testnachtrag PR-23 (H1, H2, H4)", () => {
  test("H1: zwischen ensure und Fortsetzung schließt ein anderer Login ab → die URL kommt aus dem neuen Pfad, nie der alte Pfad mit neuer Epoche", async () => {
    const env = environment();
    const ensure = env.session.ensure.bind(env.session);
    let raced = false;
    // Der erste ensure-Aufruf liefert den alten Pfad; bevor der Auftrag fortsetzt, erneuert ein anderer Auftrag die Session.
    env.session.ensure = async (job: string) => {
      const result = await ensure(job, OPEN, ANY_TIME);
      if (!raced && result.ok) {
        raced = true;
        // D-272: Im fremden Schutzfenster startet ein Beleg keinen Login; der Wechsel kommt vom sichtbaren Login (Nutzeraktion).
        expect((await (env.session.reportExpired(env.session.epoch), ensure("job-x", OPEN, ANY_TIME, { reason: "user-visible" }))).ok).toBe(true);
      }
      return result;
    };
    await runJob(specOf("job-a", "9001"), {
      clock: env.clock, page: env.page("job-a", "9001"), session: env.session, clockService: cachedClock(env), sink: env.sink, logger: env.logger,
    });
    expect(raced).toBe(true);
    expect(env.server.length).toBeGreaterThan(0);
    expect(env.server.filter((entry) => entry.kind === "load" && !entry.url.startsWith(`${site}/kdcs/i/s2/`))).toEqual([]);
  });

  test("H2: Ausnahme nach dem Port-Aufruf beendet alle Wartenden mit Fehler (zweites Netz hinter safeLogger)", async () => {
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async () => ({ ok: true, get value(): never { throw new Error("kaputt"); } }) as unknown as Awaited<ReturnType<SessionPort["silentLogin"]>>,
    };
    const session = new SessionManager(port, { report: () => undefined });
    const waiting = Promise.all([session.ensure("job-a", OPEN, ANY_TIME), session.ensure("job-b", OPEN, ANY_TIME)]);
    const settled = await Promise.race([waiting, new Promise<"hängt">((resolve) => setTimeout(() => resolve("hängt"), 1000))]);
    expect(settled).toEqual([
      { ok: false, error: { code: "io", details: "kaputt" } },
      { ok: false, error: { code: "io", details: "kaputt" } },
    ]);
  });

  test("H4: Session erneuert während der Tab-Bereitstellung des Klicks → session-changed, kein Klick mit alter Epoche, neue URL, dann angemeldet", async () => {
    const env = environment();
    const open = (id: number, action: ButtonAction = "register"): Groups =>
      ({ kind: "GROUPS", snapshotId: id, opensAt: env.clock.time >= opensAt ? null : pageOpening(opensAt), alert: null,
        rowsByLv: { "9001": { lv: "9001", free: 3, button: rowControl(action, env.clock.time >= opensAt) } } });
    let loads = 0;
    let renewed = false;
    const clicks: { at: number; url: string }[] = [];
    let current = "";
    const page: PageAdapter = {
      loadAndScan: async (url, admit) => viaAdmission(admit, () => {
        current = url;
        env.server.push({ job: "job-a", at: env.clock.time, kind: "load", url });
        env.clock.advance(0.03);
        return { ok: true, value: open(++loads) } as Result<PageSnapshot>;
      }),
      scan: async () => ({ ok: true, value: open(loads) }),
      clickAndWait: async (_target, admit) => {
        if (!renewed) {
          renewed = true;
          // D-272: Im fremden Schutzfenster startet ein Beleg keinen Login; der Wechsel kommt vom sichtbaren Login (Nutzeraktion).
          expect((await userRelogin(env.session, "job-x")).ok).toBe(true);
        }
        return viaAdmission(admit, () => {
          clicks.push({ at: env.clock.time, url: current });
          return { ok: true, value: { ...open(100, "unregister"), alert: "Testanmeldung erfolgreich." } } as Result<PageSnapshot>;
        }, "click");
      },
    };
    const report = await runJob(specOf("job-a", "9001"), {
      clock: env.clock, page, session: env.session, clockService: cachedClock(env), sink: env.sink, logger: env.logger,
    });
    expect(renewed).toBe(true);
    expect(env.events.filter(({ event, fields }) => event === "fire.session-changed" && fields.at === "submit")).toHaveLength(1);
    expect(clicks).toHaveLength(1);
    expect(clicks[0]?.url.startsWith(`${site}/kdcs/i/s2/`)).toBe(true);
    expect(env.codes("job-a")).toContain("job.session-changed");
    expect(report.state.phase).toBe("REGISTERED");
  });
});

describe("LB-51 Z11: alte Fensterpfade entfernt", () => {
  test("RequestGate hat weder setWindow noch bind noch openWindow", () => {
    for (const name of ["setWindow", "bind", "openWindow"]) expect(name in RequestGate.prototype, name).toBe(false);
  });
});

/** Deterministischer Zufall (mulberry32), fester Seed. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("LB-51 Z13: Eigenschaftstest über zufällige Reihenfolgen (fester Seed)", () => {
  const seed = 51;
  const runs = 30;
  test(`${runs} Läufe, Seed ${seed}: kein Engine-Start in Z fehlt in der Historie, je Auftrag ≤ 15 Starts in Z`, async () => {
    const next = random(seed);
    // LB-51-N2 (GP10 H1): eigener Strom für „zwei frühe Starts, dann refine nach links“, die übrigen Läufe bleiben gleich.
    const left = random(seed + 1);
    let leftRuns = 0;
    let leftCovered = 0;
    for (let run = 0; run < runs; run++) {
      const env = environment();
      // Frühe Starts kurz vor Z (Initial-GET und Login-Rücksprung), danach Messung mit Öffnung 18–22 s früher (> ε).
      const leftward = left() < 0.4;
      const shift = leftward ? 18 + left() * 4 : 0;
      if (leftward) {
        leftRuns += 1;
        env.clock.time = opensAt - 20;
      }
      const jobs = ["job-a", "job-b", "job-c", "job-d"].slice(0, 2 + Math.floor(next() * 3));
      // Zufällige Tab-Bereitstellung je Load (0–6 s, gelegentlich bis über die Öffnung), Messdauer und Login-Wechsel.
      const holds = new Map(jobs.map((job) => [job, Array.from({ length: 6 }, () => ({ index: Math.floor(next() * 40), by: next() * 6, toOpening: next() < 0.3 }))]));
      const measureDelay = next() < 0.5 ? next() * 60 : 0;
      const expireAt = next() < 0.6 ? opensAt - 60 + next() * 80 : Number.POSITIVE_INFINITY;
      let expired = false;
      const clockService = cachedClock(env, () => {
        if (!leftward && env.clock.time >= opensAt - engineConfig.finalSyncBefore - 5 && env.clock.time < opensAt) env.clock.advance(measureDelay);
      }, shift);
      const scheduler = new Scheduler({
        clock: env.clock, session: env.session, clockService, sink: env.sink, logger: env.logger,
        createPage: (id) => env.page(id, "9001", async (index) => {
          for (const hold of holds.get(id) ?? []) {
            if (hold.index !== index) continue;
            env.clock.time = hold.toOpening ? Math.max(env.clock.time, opensAt + hold.by - 3) : env.clock.time + hold.by;
          }
          if (!expired && env.clock.time >= expireAt) {
            expired = true;
            env.session.reportExpired();
          }
          await Promise.resolve();
        }, (index) => leftward && index === 0),
      });
      for (const job of jobs) expect(scheduler.add(specOf(job, "9001")).ok).toBe(true);
      const result = scheduler.run();
      await result.all;
      const key = openingKey(exactInstant(opensAt), jobs[0] ?? "");
      const window = result.openings.window(key);
      if (window === null) throw new Error(`Lauf ${run}: kein Zählfenster`);
      const inZ = env.server.filter((entry) => entry.at >= window.start && entry.at < window.end);
      // Geprüfter Fall aus GP10: Z wurde links erweitert und umfasst die beiden frühen Starts eines Auftrags.
      const early = env.server.filter((entry) => entry.at < opensAt - 15);
      if (leftward && early.length >= 2 && early.every((entry) => entry.at >= window.start)) leftCovered += 1;
      const context = `Lauf ${run}${leftward ? ` (links +${shift.toFixed(1)} s)` : ""} (Aufträge ${jobs.length}, Messung +${measureDelay.toFixed(1)} s, Ablauf ${Number.isFinite(expireAt) ? (expireAt - opensAt).toFixed(1) : "nie"})`;
      expect(result.brake.count(key, window), context).toBe(inZ.length);
      for (const job of jobs) expect(startsIn(env.server, job, window), `${context} ${job}`).toBeLessThanOrEqual(15);
      // Jede Navigation ist auch im Gate gebucht (Server = Summe der Gate-Starts).
      expect(env.events.filter(({ event }) => event === "gate.navigate"), context).toHaveLength(env.server.length);
    }
    // Der Strom erzeugt den GP10-Ablauf tatsächlich (sonst prüft der Test ihn nicht).
    expect(leftRuns).toBeGreaterThan(5);
    expect(leftCovered).toBeGreaterThan(0);
  }, 120_000);
});

/** D-272: Session-Wechsel während eines fremden Schutzfensters nur über den sichtbaren Login (Nutzeraktion, Grund `user-visible`). */
function userRelogin(session: SessionManager, job: string): Promise<Result<string>> {
  session.reportExpired(session.epoch);
  return session.ensure(job, OPEN, ANY_TIME, { reason: "user-visible" });
}
