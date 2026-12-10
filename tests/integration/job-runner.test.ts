import { describe, expect, test } from "vitest";
import { clockConfig, engineConfig } from "../../src/core/config.js";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { runJob, type JobSpec } from "../../src/core/engine/job-runner.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { OPEN_LIMIT, OPEN, ANY_TIME } from "../gemeinsam/frist.js";

/** AC-08: höchstens 15 Seitenaufrufe je Auftrag in den ersten 10 s (Sanftheitszähler des Fake-LPIS). */
const acLoadLimit = 15;
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001", "9002"], waitlist: "firstChoice" };

/**
 * Öffnung auf voller Minute (Standardausrichtung, wie LPIS): Die Kursseite zeigt „ab …“ nur minutengenau, der
 * JobRunner liest die Öffnung von dort. `exact` ergäbe eine Öffnung mitten in der Minute, die die Seite nicht zeigt.
 */
function scenario(id: string, overrides: Partial<MatrixScenario> = {}): MatrixScenario {
  return { ...loadScenario(id), latency, ...overrides };
}

function run(h: ReturnType<typeof engineHarness>) {
  return runJob(spec, { clock: h.clock, page: h.page, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger });
}

function expectGentle(h: ReturnType<typeof engineHarness>) {
  const report = h.fake.getGentleness();
  expect(report.length).toBeGreaterThan(0);
  for (const entry of report) {
    expect(entry.jobPageLoadsFirst10s).toBeLessThanOrEqual(acLoadLimit);
    expect(entry.maxConcurrentRequests).toBeLessThanOrEqual(1);
    expect(entry.passed).toBe(true);
  }
}

const codes = (h: ReturnType<typeof engineHarness>) =>
  h.notices.flatMap((notice) => (notice.kind === "notify" ? [`${notice.level}:${notice.code}`] : []));
const posts = (h: ReturnType<typeof engineHarness>) => h.fake.getRequests().filter((entry) => entry.method === "POST" && entry.path.includes("DLVO"));

describe("JobRunner gegen den Fake-LPIS (Fake-Uhr, Speicherstreams)", () => {
  test("S14: Session läuft in HOLDING ab → still neu anmelden, Kurs-URL ersetzen, weiter → REGISTERED", async () => {
    const h = engineHarness(scenario("S14", { opensInSec: 400 }));
    const report = await run(h);
    expect(report.state.phase).toBe("REGISTERED");
    expect(report.phases).toEqual(expect.arrayContaining(["ARMED", "PREFLIGHT", "HOLDING", "NEEDS_ATTENTION", "FINAL_SYNC", "FIRING", "REGISTERED"]));
    const attention = report.phases.indexOf("NEEDS_ATTENTION");
    expect(report.phases.slice(attention, attention + 3)).toEqual(["NEEDS_ATTENTION", "PREFLIGHT", "HOLDING"]);
    expect(codes(h)).toContain("alarm:job.attention.login");
    expect(codes(h)).toContain("result:job.outcome.REGISTERED");
    const sessions = new Set(h.fake.getRequests().map((entry) => entry.sessionId).filter(Boolean));
    expect(sessions.size).toBeGreaterThanOrEqual(2);
    expect(posts(h)).toHaveLength(1);
    expect(h.notices).toContainEqual(expect.objectContaining({ kind: "job-finished", outcome: "REGISTERED", lv: "9001", alert: "Testanmeldung erfolgreich." }));
    expectGentle(h);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] S15: Re-Login nur interaktiv → Alarm, Login-Fenster, nach Nutzer-Login automatisch weiter → REGISTERED", async () => {
    const h = engineHarness(scenario("S15", { opensInSec: 400 }));
    let finished = false;
    const running = run(h).finally(() => {
      finished = true;
    });
    // Der Nutzer meldet sich bei jeder Aufforderung im Fenster an (S15: jeder Re-Login ist interaktiv).
    let logins = 0;
    for (let turn = 0; turn < 100_000 && !finished; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (h.session.current.phase === "INTERACTIVE_REQUIRED") {
        const base = await h.userLogin();
        expect(base).not.toBeNull();
        h.session.userLoggedIn(base ?? "", h.clock.now());
        logins += 1;
      }
    }
    const report = await running;
    expect(logins).toBeGreaterThanOrEqual(1);
    expect(codes(h).filter((code) => code === "alarm:session.interactive-required")).toHaveLength(logins);
    expect(codes(h)).toContain("alarm:session.show-login-window");
    expect(report.state.phase).toBe("REGISTERED");
    expect(report.phases).toContain("NEEDS_ATTENTION");
    expect(codes(h)).toContain("info:session.hide-login-window");
    expect(posts(h)).toHaveLength(1);
    expectGentle(h);
  });

  test("S16: Fremd-Login während FIRING → laut (Alarm), neu anmelden, weiter → REGISTERED", async () => {
    const h = engineHarness(scenario("S16", { opensInSec: 400 }));
    h.beforeNextClick(async () => {
      // Ein zweiter Login woanders entwertet den Session-Pfad zwischen Scan und Klick.
      await h.navigate("/lpis");
    });
    const report = await run(h);
    expect(report.state.phase).toBe("REGISTERED");
    const firing = report.phases.indexOf("FIRING");
    expect(report.phases.slice(firing)).toEqual(["FIRING", "NEEDS_ATTENTION", "RECOVERING", "FIRING", "REGISTERED"]);
    expect(codes(h)).toContain("alarm:job.attention.login");
    // Der erste Klick ging an die entwertete Session und wurde vom Server umgeleitet; erst danach die Anmeldung.
    const submitted = posts(h);
    expect(submitted).toHaveLength(2);
    expect(submitted[0]?.sessionId).not.toBe(submitted[1]?.sessionId);
    expectGentle(h);
  });

  test("S23: bereits offen ohne ab-Zeitstempel → Jetzt anmelden: PREFLIGHT → FIRING sofort → REGISTERED", async () => {
    const h = engineHarness(scenario("S23"));
    const started = h.clock.now();
    const report = await run(h);
    expect(report.phases).toEqual(["READY", "PREFLIGHT", "FIRING", "REGISTERED"]);
    expect(report.state).toMatchObject({ phase: "REGISTERED", immediate: true, opensAt: null });
    expect(report.fire?.firstLoadLate).toBeLessThan(1);
    expect(h.clock.now() - started).toBeLessThan(5);
    expect(posts(h)).toHaveLength(1);
    expectGentle(h);
  });

  test("S24: nur bis-Frist → keine Öffnung daraus; offen → Jetzt anmelden → REGISTERED", async () => {
    // D-061 (c): S24 im Fake mit Standard-Formular (LB-26).
    const h = engineHarness(scenario("S24"));
    const report = await run(h);
    expect(report.phases).toEqual(["READY", "PREFLIGHT", "FIRING", "REGISTERED"]);
    expect(report.state).toMatchObject({ phase: "REGISTERED", immediate: true, opensAt: null });
    expect(posts(h)).toHaveLength(1);
    expect(report.fire?.clicks).toBe(1);
    expectGentle(h);
  });

  test("D-054: S31 nur Aktionslink → Link nie geklickt (0 POST, 0 Link-GET), Lauf endet laut", async () => {
    const h = engineHarness(scenario("S31"));
    const report = await run(h);
    expect(report.state.phase).not.toBe("REGISTERED");
    expect(posts(h)).toHaveLength(0);
    expect(h.fake.getRequests().filter((entry) => entry.path.includes("LV=9001"))).toHaveLength(0);
    expect(codes(h).some((code) => code.startsWith("alarm:"))).toBe(true);
    expectGentle(h);
  });

  test("D-048: kurze absolute TTL → Erneuerung schon bei FINAL_SYNC, POST ≤ +60 ms; ohne Prüfung käme die Erholung erst in FIRING", async () => {
    const outcome = async (renewalCheckUsesActualTtl: boolean) => {
      const h = engineHarness(scenario("S14", { opensInSec: 400, session: { ttlSec: 150, mode: "silent", expiry: "absolute" } }));
      const report = await runJob(spec, {
        clock: h.clock, page: h.page, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger,
        // Frühe Erneuerung in diesem D-048-Test aus. Im Kontrolllauf läuft der Fake absichtlich früher als erwartet ab.
        timeline: { preflightBefore: 600, keepaliveEvery: 120, finalSyncBefore: 45,
          earlyRenewLead: 0, sessionTtl: renewalCheckUsesActualTtl ? 150 : engineConfig.sessionTtl },
      });
      const post = posts(h)[0]?.relativeToOpeningMs ?? Number.NaN;
      return { report, post, events: h.events, h };
    };
    const checked = await outcome(true);
    expect(checked.report.state.phase).toBe("REGISTERED");
    expect(checked.events).toContain("job.session-renew");
    expect(checked.post).toBeLessThanOrEqual(60);
    expect(checked.report.phases.slice(checked.report.phases.indexOf("FIRING"))).toEqual(["FIRING", "REGISTERED"]);
    expectGentle(checked.h);
    // Kontrolle: Mit einer TTL-Annahme, die nie greift, läuft die Session nach dem FINAL_SYNC-Reload ab.
    const unchecked = await outcome(false);
    expect(unchecked.events).not.toContain("job.session-renew");
    expect(unchecked.report.phases.slice(unchecked.report.phases.indexOf("FIRING"))).toEqual(["FIRING", "NEEDS_ATTENTION", "RECOVERING", "FIRING", "REGISTERED"]);
    expect(unchecked.post).toBeGreaterThan(60);
  });
});

describe("LB-40c-A A3 (D-115): Keepalive-Header und Sanftheitszähler des Fake", () => {
  // D-348 Punkt 6: ausdrücklich +20 ms (Vorbereitungs-GETs werden nach Zeit vor der Öffnung gezählt).
  const single: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice", arrivalOffset: clockConfig.arrivalOffsetMax };
  const runEvery = async (every: number) => {
    const h = engineHarness(scenario("S01", { opensInSec: 900 }));
    const report = await runJob(single, {
      clock: h.clock, page: h.newPage("job-1"), session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger,
      timeline: { preflightBefore: 600, keepaliveEvery: every, finalSyncBefore: 45 },
    });
    const keepalives = h.fake.getRequests().filter((entry) => entry.keepalive === true);
    return { h, report, keepalives, logged: h.events.filter((event) => event === "job.keepalive").length };
  };

  test("Keepalive alle 120 s → jeder Keepalive mit Header gezählt, Zähler bestanden", async () => {
    const { h, report, keepalives, logged } = await runEvery(120);
    expect(report.state.phase).toBe("REGISTERED");
    expect(keepalives.length).toBeGreaterThanOrEqual(2);
    expect(keepalives).toHaveLength(logged);
    // Preflight und FINAL_SYNC tragen keinen Header: weniger Keepalive-Requests als Vorbereitungs-GETs.
    const prepGets = h.fake.getRequests().filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") && entry.relativeToOpeningMs < 0);
    expect(prepGets.length).toBe(keepalives.length + 3);
    expect(h.fake.getGentleness().every((entry) => entry.passed)).toBe(true);
  });

  test("Keepalive alle 60 s → Fake-Zähler schlägt an (Mindestabstand 120 s)", async () => {
    const { report, keepalives, h } = await runEvery(60);
    expect(report.state.phase).toBe("REGISTERED");
    expect(keepalives.length).toBeGreaterThanOrEqual(2);
    expect(h.fake.getGentleness().some((entry) => !entry.passed && (entry.jobMinKeepaliveGapMs ?? Infinity) < 120_000)).toBe(true);
  });
});

describe("LB-40c-A-N1 F4 (GP15): Keepalive-Markierung nach Neuauflösung der URL", () => {
  test("erster Keepalive-Versuch wegen Sessionwechsel abgelehnt, nach Neuauflösung geladen → der geladene Keepalive trägt den Header", async () => {
    const h = engineHarness(scenario("S01", { opensInSec: 900 }));
    const real = h.newPage("job-1");
    let renewed = false;
    const page = {
      ...real,
      loadAndScan: async (url: string, admit: Parameters<typeof real.loadAndScan>[1]) => {
        if (!renewed && h.events.at(-1) === "job.keepalive") {
          renewed = true;
          // Ein anderer Auftrag erneuert die Session: die alte Kurs-URL wird abgelehnt (session-changed).
          // LB-34-AUDIT-N5 (D-260): Erholung nur mit Logout-Beleg der aktuellen Epoche (nicht über eine Neuauflösung).
          await userRelogin(h.session, "job-x");
        }
        return real.loadAndScan(url, admit, OPEN_LIMIT);
      },
      scan: () => real.scan(OPEN_LIMIT),
      clickAndWait: (target: Parameters<typeof real.clickAndWait>[0], admit: Parameters<typeof real.clickAndWait>[1]) => real.clickAndWait(target, admit, OPEN_LIMIT),
    };
    const report = await runJob({ id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" }, {
      clock: h.clock, page, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger,
      timeline: { preflightBefore: 600, keepaliveEvery: 120, finalSyncBefore: 45 },
    });
    expect(renewed).toBe(true);
    expect(report.state.phase).toBe("REGISTERED");
    expect(h.events).toContain("job.session-changed");
    const marked = h.fake.getRequests().filter((entry) => entry.keepalive === true);
    expect(marked).toHaveLength(h.events.filter((event) => event === "job.keepalive").length);
  });
});

/** D-272: Session-Wechsel während eines fremden Schutzfensters nur über den sichtbaren Login (Nutzeraktion, Grund `user-visible`). */
function userRelogin(session: ReturnType<typeof engineHarness>["session"], job: string): ReturnType<ReturnType<typeof engineHarness>["session"]["ensure"]> {
  session.reportExpired(session.epoch);
  return session.ensure(job, OPEN, ANY_TIME, { reason: "user-visible" });
}
