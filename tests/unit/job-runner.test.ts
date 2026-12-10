import { describe, expect, test } from "vitest";
import { clockConfig, engineConfig } from "../../src/core/config.js";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { combineClockSamples } from "../../src/core/clock/clock-math.js";
import { runFireLoop, type FireReport } from "../../src/core/engine/fire-loop.js";
import { courseUrl, outcomeOf, runJob, type JobClock, type JobSpec } from "../../src/core/engine/job-runner.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import type { ButtonAction, ClickTarget, PageSnapshot } from "../../src/core/lpis/model.js";
import { deadlineAt, type Deadline, type EngineNotice, type PageAdapter, type Result, type SessionPort, type SessionStatus, type TimeTransport } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { exactInstant, pageOpening, type PageOpening } from "../../src/core/lpis/opening.js";
import { rowControl } from "../gemeinsam/row-control.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import type { Classification } from "../../src/core/lpis/classify.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { OPEN, ANY_TIME } from "../gemeinsam/frist.js";
/** PR-43 A1: Messung ohne Grenze nur ausdrücklich (vorher implizit über den Standardwert). */
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

const site = "https://lpis.fake.test";
// D-348 Punkt 6: ausdrücklich +20 ms (Zählung der Fire-Loads, Vorbereitung nach Zeit); Standard −2 s eigens getestet.
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice", arrivalOffset: clockConfig.arrivalOffsetMax };
const timeline = { preflightBefore: 600, keepaliveEvery: 120, finalSyncBefore: 45 };

type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;
/** Seitenwert wie vom Parser (D-047): nur volle Minuten. */
function at(seconds: number): PageOpening {
  const value = pageOpening(seconds);
  if (value === null) throw new RangeError("keine volle Minute");
  return value;
}
function groups(id: number, action: ButtonAction | null, enabled: boolean, opensAt: number | null, alert: string | null = null): Groups {
  return {
    kind: "GROUPS", snapshotId: id, opensAt: opensAt === null ? null : at(opensAt), alert,
    rowsByLv: { "9001": { lv: "9001", free: 5, button: action ? rowControl(action, enabled) : null } },
  };
}

/** Skriptbare Umgebung: Seite, Session (stiller Login mit wechselndem Pfad), Uhr ohne Offset. */
function setup(options: {
  load: (index: number, url: string, now: number) => Result<PageSnapshot>;
  click?: (target: ClickTarget, now: number) => Result<PageSnapshot>;
  login?: (index: number) => Result<SessionStatus>;
  sinkThrows?: boolean;
}) {
  const clock = new JumpClock(1_000_000, 0.0001);
  const urls: string[] = [];
  let logins = 0;
  const page: PageAdapter = {
    loadAndScan: (url, admit) => viaAdmission(admit, () => {
      urls.push(url);
      clock.advance(0.03);
      return options.load(urls.length - 1, url, clock.time);
    }),
    scan: async () => options.load(urls.length - 1, urls.at(-1) ?? "", clock.time),
    clickAndWait: (target, admit) => viaAdmission(admit, () => {
      clock.advance(0.03);
      return options.click?.(target, clock.time) ?? { ok: false, error: { code: "io" } };
    }, "click"),
  };
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: async () => {
      logins += 1;
      return options.login?.(logins) ?? { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${logins}/`, since: clock.now() } };
    },
  };
  const transport: TimeTransport = {
    measureHttpDate: async (_target, limit) => {
      const t0 = clock.now();
      clock.advance(0.01);
      const server = Math.floor(clock.time - 0.005);
      clock.advance(0.01);
      return { ok: true, value: { limit, t0, t1: clock.now(), server } };
    },
    measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
  };
  const notices: EngineNotice[] = [];
  const events: string[] = [];
  const sink = {
    report: (notice: EngineNotice) => {
      notices.push(notice);
      if (options.sinkThrows) throw new Error("UI weg");
    },
  };
  const records: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const logger = { log: (event: string, fields?: Readonly<Record<string, string | number | boolean | null>>) => { events.push(event); records.push({ event, fields }); } };
  const session = new SessionManager(port, sink, logger);
  const clockService = new ClockService(clock, transport, clockProbeFor(`${site}/`), [], logger, sink);
  const codes = () => notices.flatMap((notice) => (notice.kind === "notify" ? [notice.code] : []));
  return { clock, page, session, clockService, notices, events, records, sink, logger, urls, codes, logins: () => logins };
}

/**
 * D-303 (OR-HOST-B, LB-HOST1-N4): Ein Login, der länger als loginMaxDuration dauert, ist im Produkt nur als sichtbarer
 * Login möglich (der Host beendet einen stillen nach 30 s). Port meldet INTERACTIVE_REQUIRED; `move` stellt die Uhr auf
 * das Ende, danach meldet sich der Nutzer an (Session `s<index>` wie zuvor beim stillen Login).
 */
function visibleLogin(env: ReturnType<typeof setup>, index: number, move: () => void, onDone?: () => void): Result<SessionStatus> {
  setTimeout(() => {
    move();
    onDone?.();
    env.session.userLoggedIn(`${site}/kdcs/i/s${index}/`, env.clock.now());
  }, 0);
  return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
}

function run(env: ReturnType<typeof setup>, overrides: Partial<Parameters<typeof runJob>[1]> = {}, job: JobSpec = spec) {
  return runJob(job, { clock: env.clock, page: env.page, session: env.session, clockService: env.clockService, sink: env.sink, logger: env.logger, timeline, ...overrides });
}

const opensAt = 1_000_000 + 920;

describe("LB-FIRE-REASON: Grund im Ergebnis der Feuerphase", () => {
  test.each(["full", "network", "button-changed", "none"] as const)("GAVE_UP meldet %s im job-finished", async (lastAnswer) => {
    const env = setup({
      load: (index, _url, now) => {
        if (now >= opensAt && lastAnswer === "network") {
          return { ok: false, error: { code: index % 2 === 0 ? "io" : "timeout" } };
        }
        const snapshot = groups(index + 1, "register", now >= opensAt, opensAt);
        if (lastAnswer === "full" || lastAnswer === "none") {
          const free = lastAnswer === "full" ? 0 : null;
          return { ok: true, value: { ...snapshot, rowsByLv: { "9001": { ...snapshot.rowsByLv["9001"]!, free } } } };
        }
        return { ok: true, value: snapshot };
      },
      click: (target) => lastAnswer === "button-changed"
        ? { ok: false, error: { code: "invalid-state", details: "button-changed" } }
        : { ok: true, value: groups(target.snapshotId, "register", true, opensAt) },
    });
    const report = await run(env, {}, { ...spec, waitlist: "none" });
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.notices.filter((notice) => notice.kind === "job-finished")).toMatchObject([{ outcome: "GAVE_UP", lastAnswer }]);
    if (lastAnswer !== "none") expect(report.state.clicksByGroup).toEqual({});
  });
});

describe("JobRunner: Fehlerpfade und Abbrüche (L5)", () => {
  test("keine Session möglich → Alarm, kein Übergang", async () => {
    const env = setup({ load: () => ({ ok: true, value: groups(1, "register", false, opensAt) }), login: () => ({ ok: false, error: { code: "io" } }) });
    const report = await run(env);
    expect(report.state.phase).toBe("DRAFT");
    expect(report.phases).toEqual([]);
    expect(env.codes()).toEqual(["session.login-failed", "job.session-unavailable"]);
  });

  test("Planpunkt ohne gewünschte Gruppe → Validierung scheitert laut", async () => {
    const env = setup({ load: () => ({ ok: true, value: { ...groups(1, null, false, opensAt), rowsByLv: {} } }) });
    const report = await run(env);
    expect(report.state.phase).toBe("DRAFT");
    expect(env.codes()).toContain("job.guard-failed");
  });

  test("L6: Kollision mit einem anderen Auftrag desselben Planpunkts → nicht READY", async () => {
    const env = setup({ load: () => ({ ok: true, value: groups(1, "register", false, opensAt) }) });
    const report = await run(env, { conflicts: () => ["job-2"] });
    expect(report.state.phase).toBe("DRAFT");
    expect(env.codes()).toContain("job.guard-failed");
  });

  test("D-047: nicht minutengenauer Seitenwert → laut abgelehnt, kein Lauf", async () => {
    const env = setup({ load: () => ({ ok: true, value: { ...groups(1, "register", false, null), openingRejected: "ab 03.12.2026 16:30:15" } }) });
    const report = await run(env);
    expect(report.state.phase).toBe("DRAFT");
    expect(env.codes()).toContain("job.opening-rejected");
    expect(env.events).toContain("job.opening-rejected");
  });

  test("D-047: exakte Öffnung (manuell) hat Vorrang vor einem abgelehnten Seitenwert", async () => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: { ...groups(index + 1, "register", now >= opensAt, null), openingRejected: "ab 03.12.2026 16:30:15" } }),
      click: () => ({ ok: true, value: groups(99, "unregister", true, null, "Testanmeldung erfolgreich.") }),
    });
    const report = await run(env, {}, { ...spec, opensAt: exactInstant(opensAt) });
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.codes()).not.toContain("job.opening-rejected");
  });

  test("ohne Öffnungszeit und nicht offen → nicht scharf", async () => {
    const env = setup({ load: () => ({ ok: true, value: groups(1, "register", false, null) }) });
    const report = await run(env);
    expect(report.state.phase).toBe("DRAFT");
    expect(env.codes()).toContain("job.guard-failed");
  });

  test.each([
    ["layout", { kind: "NO_TABLE" } as const],
    ["lv-missing", { ...groups(2, null, false, opensAt), rowsByLv: {} }],
    ["opening-changed", groups(2, "register", false, opensAt + 60)],
  ] as const)("Preflight erkennt %s → NEEDS_ATTENTION mit Alarm", async (reason, preflight) => {
    const env = setup({ load: (index) => ({ ok: true, value: index === 0 ? groups(1, "register", false, opensAt) : preflight }) });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason, from: "PREFLIGHT" } });
    expect(env.codes()).toContain(`job.attention.${reason}`);
  });

  const holdingFailures = [
    ["opening-changed", "Öffnung verschoben", { ok: true, value: groups(0, "register", false, opensAt + 60) }],
    ["layout", "Tabelle weg", { ok: true, value: { kind: "NO_TABLE" } }],
    ["lv-missing", "Wunsch-LV fehlt", { ok: true, value: { ...groups(0, null, false, opensAt), rowsByLv: {} } }],
  ] as const;
  // D-113 (LB-51-N2, GP10 F6): ein reiner Netzfehler in HOLDING/FINAL_SYNC stoppt nicht mehr (N-2 präzisiert: laut).
  test.each([
    ...holdingFailures.map(([reason, name, page]) => ["HOLDING", reason, name, page] as const),
    ...holdingFailures.map(([reason, name, page]) => ["FINAL_SYNC", reason, name, page] as const),
  ])("N-2: %s-Reload prüft wie der Preflight: %s (%s) → NEEDS_ATTENTION, kein weiterer Request", async (phase, reason, _name, page) => {
    let failedAt: number | null = null;
    let clicks = 0;
    const env = setup({
      load: (index, _url, now) => {
        // Preflight bei opensAt − 600; erster Keepalive 120 s später; FINAL_SYNC ab opensAt − 45.
        const hit = phase === "HOLDING" ? index === 2 : now >= opensAt - 45;
        if (hit && failedAt === null) failedAt = index;
        return failedAt !== null ? page : { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };
      },
      click: () => {
        clicks += 1;
        return { ok: true, value: groups(99, "unregister", true, opensAt) };
      },
    });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason, from: phase } });
    expect(env.codes()).toContain(`job.attention.${reason}`);
    expect(failedAt).not.toBeNull();
    expect(env.urls).toHaveLength((failedAt ?? 0) + 1);
    expect(clicks).toBe(0);
    expect(report.fire).toBeNull();
  });

  test.each(["HOLDING", "FINAL_SYNC"] as const)("D-113: %s-Reload mit Netzfehler (dauerhaft) → laut (Warnung, dann Alarm), kein NEEDS_ATTENTION, weiter in FIRING", async (phase) => {
    const env = setup({
      load: (index, _url, now) => {
        const failing = phase === "HOLDING" ? index >= 2 && now < opensAt - 45 : now >= opensAt - 45 && now < opensAt - 1;
        return failing ? { ok: false, error: { code: "io" } } : { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };
      },
      click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt) }),
    });
    const report = await run(env);
    expect(report.phases).not.toContain("NEEDS_ATTENTION");
    expect(report.phases).toContain("FIRING");
    // LB-40c-A 1a: eigene Texte für „bleibt scharf“; `job.attention.network` nur bei echtem NEEDS_ATTENTION.
    expect(env.codes()).toContain("job.network-warning");
    expect(env.codes()).not.toContain("job.attention.network");
    if (phase === "HOLDING") {
      // Zweiter Fehler in Folge → Alarm (der Takt ist in bindung-zaehlfenster Z9 geprüft).
      expect(env.notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "alarm", code: "job.network-alarm" }));
    }
  });

  test("OR-SESSION-D D4: Kurs-Tab hat den Login-Host geladen → laut (course-tab.login-host-loaded), Erholung mit Beleg läuft", async () => {
    const env = setup({
      load: (index) => ({ ok: true, value: index === 0 ? groups(1, "register", false, opensAt) : { kind: "LOGGED_OUT", evidence: "login-document", loginHostLoaded: true } }),
    });
    await run(env);
    expect(env.events).toContain("course-tab.login-host-loaded");
    expect(env.codes()).toContain("course-tab.login-host-loaded");
    expect(env.events).toContain("session.login-start");
  });

  test.each([
    [{ kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" }, "navigation"],
    [{ kind: "LOGGED_OUT", evidence: "login-document" }, "login-document"],
    [{ kind: "LOGGED_OUT", evidence: "logout-document" }, "logout-document"],
  ] as const)("LB-OBS1 (D-284): Beleg %j → session.logout-observed mit Klasse %s, vor dem Login, ohne Werte", async (snapshot, expected) => {
    const env = setup({ load: (index) => ({ ok: true, value: index === 0 ? groups(1, "register", false, opensAt) : snapshot }) });
    await run(env);
    const observed = env.records.filter((entry) => entry.event === "session.logout-observed");
    expect(observed.length).toBeGreaterThan(0);
    expect(observed[0]?.fields).toEqual({ evidence: expected, phase: expect.any(String), late: false });
    const first = env.events.indexOf("session.logout-observed");
    expect(env.events.indexOf("session.login-start", first)).toBeGreaterThan(first);
  });

  test("Preflight bleibt trotz Erholung ausgeloggt → NEEDS_ATTENTION login", async () => {
    const env = setup({ load: (index) => ({ ok: true, value: index === 0 ? groups(1, "register", false, opensAt) : { kind: "LOGGED_OUT", evidence: "login-document" } }) });
    const report = await run(env);
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(report.state.attention?.reason).toBe("login");
  });

  test("Erholung scheitert (Login unmöglich) → bleibt NEEDS_ATTENTION", async () => {
    const env = setup({
      load: (index) => ({ ok: true, value: index === 0 ? groups(1, "register", false, opensAt) : { kind: "LOGGED_OUT", evidence: "login-document" } }),
      login: (index) => (index === 1 ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s1/`, since: 1_000_000 } } : { ok: false, error: { code: "io" } }),
    });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "login" } });
    expect(env.codes()).toContain("session.login-failed");
  });

  test("erste Seite ausgeloggt → Erholung vor der Validierung, neue Kurs-URL", async () => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: index === 0 ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: (target) => ({ ok: true, value: groups(99, "unregister", true, opensAt, "Testanmeldung erfolgreich.") }),
    });
    const report = await run(env);
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.urls[0]).toBe(courseUrl(`${site}/kdcs/i/s1/`, "900001"));
    expect(env.urls[1]).toBe(courseUrl(`${site}/kdcs/i/s2/`, "900001"));
  });

  test("Final-Sync sieht ausgeloggt → Erholung über PREFLIGHT/HOLDING, dann feuern", async () => {
    let finalSyncSeen = false;
    const env = setup({
      load: (index, _url, now) => {
        if (index > 0 && !finalSyncSeen && now >= opensAt - 45 && now < opensAt) {
          finalSyncSeen = true;
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        return { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };
      },
      click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt, "Testanmeldung erfolgreich.") }),
    });
    const report = await run(env);
    expect(report.state.phase).toBe("REGISTERED");
    const sync = report.phases.indexOf("FINAL_SYNC");
    expect(report.phases.slice(sync, sync + 6)).toEqual(["FINAL_SYNC", "NEEDS_ATTENTION", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING"]);
  });

  test("verweigerter Klick → UNCLEAR mit Alarm job.click-refused; Empfängerfehler brechen den Lauf nicht ab", async () => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: () => ({ ok: false, error: { code: "invalid-state", details: "forbidden-action" } }),
      sinkThrows: true,
    });
    const report = await run(env);
    expect(report.state.phase).toBe("UNCLEAR");
    expect(env.codes()).toContain("job.click-refused");
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "job-finished", outcome: "UNCLEAR", lv: "9001" }));
    expect(env.events).toContain("job.sink-failed");
  });

  test("B7: BUSY über der Wartefrist nach dem Submit → UNCLEAR ohne Reload", async () => {
    const env = setup({
      load: (index) => ({ ok: true, value: groups(index + 1, "register", true, null) }),
      click: () => ({ ok: true, value: { kind: "BUSY" } }),
    });
    const report = await run(env, { page: { ...env.page, scan: async () => ({ ok: true, value: { kind: "BUSY" } }) } });
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 1 } });
    expect(report.fire).toMatchObject({ loads: 1, clicks: 1 });
    expect(env.urls).toHaveLength(2); // Validierung und der erste Load in FIRING.
    expect(env.codes()).toContain("job.click-outcome-unknown");
  });

  test.each([
    ["synthetic-signature", "job.click-synthetic-signature", 0],
    ["click-outcome-unknown", "job.click-outcome-unknown", 1],
  ] as const)("Klickabbruch %s meldet Alarm %s", async (details, code, clicks) => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: () => ({ ok: false, error: { code: "invalid-state", details } }),
    });
    const report = await run(env);
    expect(report.state.phase).toBe("UNCLEAR");
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "alarm", code }));
    expect(report.fire).toMatchObject({ loads: 1, clicks });
  });

  test.each(["crashed", "io", "timeout", "exception"] as const)("B10: unklarer dritter Submit (%s) zählt und beendet den Lauf", async (code) => {
    let attempts = 0;
    const env = setup({
      load: (index) => ({ ok: true, value: groups(index + 1, "register", true, null) }),
      click: (target) => {
        attempts += 1;
        if (attempts < 3) return { ok: true, value: groups(target.snapshotId + 100, "register", true, null) };
        if (code === "exception") throw new Error("Klickantwort fehlt");
        return { ok: false, error: { code } };
      },
    });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 3 } });
    expect(report.fire).toMatchObject({ loads: 3, clicks: 3 });
    expect(attempts).toBe(3);
    expect(env.codes()).toContain("job.click-outcome-unknown");
  });

  test("D-056: Seite bleibt nach dem Re-Login ausgeloggt → Erholung scheitert laut (NEEDS_ATTENTION), kein endloses Erholen", async () => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: now >= opensAt ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      login: (index) => {
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: 0 } };
      },
    });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "login", from: "FIRING" } });
    expect(env.codes()).toContain("job.attention.login");
    expect(report.phases).toContain("RECOVERING");
    expect(env.clock.now()).toBeLessThan(opensAt + 120);
  });
});

describe("outcomeOf: Endzustand aus Feuer-Schleife und Zielzeile (K7-3, AC-09)", () => {
  const base = { loads: 1, clicks: 1, firstLoadLate: 0, clockWarnings: [] };
  const report = (result: FireReport["result"], last: FireReport["last"] = null): FireReport => ({ ...base, result, last });

  const settled = (kind: "REGISTERED" | "WAITLISTED", classification: Classification): FireReport["result"] => ({ kind, lv: "9001", classification });
  test.each([
    ["Einstufung REGISTERED", report(settled("REGISTERED", { kind: "REGISTERED", alert: "ok" })), "REGISTERED"],
    ["Einstufung ALREADY_REGISTERED", report(settled("REGISTERED", { kind: "ALREADY_REGISTERED", alert: null })), "ALREADY_REGISTERED"],
    ["Einstufung WAITLISTED", report(settled("WAITLISTED", { kind: "WAITLISTED", alert: null, position: null })), "WAITLISTED"],
    ["Einstufung UNCLEAR", report(settled("REGISTERED", { kind: "UNCLEAR", alert: "Anmeldung nicht möglich." })), "UNCLEAR"],
    ["Einstufung NOT_REGISTERED_RETRY → unklar", report(settled("REGISTERED", { kind: "NOT_REGISTERED_RETRY", alert: null })), "UNCLEAR"],
    ["nie geöffnet", report({ kind: "NEVER_OPENED" }), "NEVER_OPENED"],
    ["aufgegeben", report({ kind: "GAVE_UP" }), "GAVE_UP"],
    ["Layout", report({ kind: "LAYOUT" }), "UNCLEAR"],
    ["verweigert", report({ kind: "CLICK_REFUSED", lv: "9001", reason: "ambiguous-button" }), "UNCLEAR"],
    ["ausgeloggt (letzter Ausweg)", report({ kind: "LOGGED_OUT", page: null, epoch: null }), "UNCLEAR"],
  ] as const)("%s", (_name, fire, outcome) => {
    expect(outcomeOf(fire).outcome).toBe(outcome);
  });
});

/** D-056 (PR-03b B1): Erholung aus FIRING über RECOVERING mit Mini-Vorprüfung. Sollwerte aus D-056 und 04 §10. */
describe("D-056: RECOVERING → FIRING", () => {
  /** 04 §10: höchstens 3 Klicks je Gruppe, über die Erholung hinweg (fester Sollwert, L3.3). */
  const triesPerGroupLimit = 3;
  const firingStarted = (now: number) => now >= opensAt - 1;

  test("Logout nach erfolgreichem Klick: kein zweiter Klick, Endzustand übernommen (REGISTERED)", async () => {
    let clicks = 0;
    let registered = false;
    const env = setup({
      load: (index, _url, now) => ({
        ok: true,
        value: firingStarted(now) && registered
          ? groups(index + 1, "unregister", true, opensAt, null)
          : groups(index + 1, "register", firingStarted(now), opensAt),
      }),
      click: () => {
        clicks += 1;
        registered = true; // der Klick ging durch …
        return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }; // … aber die Antwort zeigt die Login-Seite
      },
    });
    const report = await run(env);
    expect(clicks).toBe(1);
    expect(report.state).toMatchObject({ phase: "REGISTERED", clicksByGroup: { "9001": 1 } });
    expect(report.phases.slice(report.phases.indexOf("FIRING"))).toEqual(["FIRING", "NEEDS_ATTENTION", "RECOVERING", "REGISTERED"]);
    expect(env.events).toContain("job.recovery-check");
  });

  test("Logout vor dem Klick: Erholung, Mini-Vorprüfung, dann Klick → REGISTERED mit genau 1 Klick", async () => {
    let clicks = 0;
    let loggedOutOnce = false;
    const env = setup({
      load: (index, _url, now) => {
        if (firingStarted(now) && !loggedOutOnce) {
          loggedOutOnce = true;
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        return { ok: true, value: groups(index + 1, clicks > 0 ? "unregister" : "register", firingStarted(now), opensAt, clicks > 0 ? "Testanmeldung erfolgreich." : null) };
      },
      click: (target) => {
        clicks += 1;
        return { ok: true, value: groups(target.snapshotId + 100, "unregister", true, opensAt, "Testanmeldung erfolgreich.") };
      },
    });
    const report = await run(env);
    expect(clicks).toBe(1);
    expect(report.state).toMatchObject({ phase: "REGISTERED", clicksByGroup: { "9001": 1 } });
    expect(report.phases.slice(report.phases.indexOf("FIRING"))).toEqual(["FIRING", "NEEDS_ATTENTION", "RECOVERING", "FIRING", "REGISTERED"]);
  });

  test.each([
    ["Wunsch-LV fehlt", { ...groups(0, null, false, opensAt), rowsByLv: {} }],
    ["Warteseite über die Frist", { kind: "BUSY" } as const],
  ] as const)("B11: Mini-Vorprüfung ohne Zielzeile (%s) → NEEDS_ATTENTION lv-missing, kein Klick", async (_name, page) => {
    let clicks = 0;
    let loggedOut = false;
    const env = setup({
      load: (index, _url, now) => {
        if (firingStarted(now) && !loggedOut) {
          loggedOut = true;
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        return { ok: true, value: loggedOut ? page : groups(index + 1, "register", false, opensAt) };
      },
      click: () => {
        clicks += 1;
        return { ok: true, value: groups(99, "unregister", true, opensAt) };
      },
    });
    const report = await run(env);
    expect(clicks).toBe(0);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "lv-missing", from: "FIRING" } });
    expect(report.phases.slice(report.phases.indexOf("FIRING"))).toEqual(["FIRING", "NEEDS_ATTENTION", "RECOVERING", "NEEDS_ATTENTION"]);
    expect(env.codes()).toContain("job.attention.lv-missing");
  });

  test("Erholung scheitert (kein stiller Login) → laut NEEDS_ATTENTION, kein Klick", async () => {
    let clicks = 0;
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: now >= opensAt ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      click: () => {
        clicks += 1;
        return { ok: false, error: { code: "io" } };
      },
      login: (index) => (index === 1 ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s1/`, since: 1_000_000 } } : { ok: false, error: { code: "io" } }),
    });
    const report = await run(env);
    expect(clicks).toBe(0);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "login", from: "FIRING" } });
    expect(env.codes()).toContain("job.attention.login");
  });

  test("Klickgrenze zählt über die Erholung hinweg: 2 Klicks vorher, danach höchstens 1 weiterer (3 je Gruppe)", async () => {
    let clicks = 0;
    let loggedOut = false;
    const env = setup({
      load: (index, _url, now) => {
        if (clicks === 2 && !loggedOut) {
          loggedOut = true;
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        return { ok: true, value: groups(index + 1, "register", firingStarted(now), opensAt) };
      },
      click: (target) => {
        clicks += 1;
        return { ok: true, value: groups(target.snapshotId + 100, "register", true, opensAt) };
      },
    });
    const report = await run(env);
    expect(loggedOut).toBe(true);
    expect(clicks).toBe(triesPerGroupLimit);
    expect(report.state.clicksByGroup).toEqual({ "9001": triesPerGroupLimit });
    expect(report.phases).toContain("RECOVERING");
  });
});

/** D-049 a: Session-Fehlerbremse im JobRunner. */
describe("D-049 a: Session-Fehlerbremse", () => {
  test("doppelte Schleife (derselbe Auftrag läuft zweimal) → Bremse greift, beide halten laut an (NEEDS_ATTENTION), keine weiteren Aufrufe", async () => {
    const env = setup({ load: (index) => ({ ok: true, value: groups(index + 1, "register", false, opensAt) }) });
    const brake = new SessionBrake();
    const reports = await Promise.all([run(env, { brake }), run(env, { brake })]);
    for (const report of reports) {
      expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "load-brake", from: "FIRING" } });
    }
    expect(env.codes()).toContain("job.attention.load-brake");
    expect(env.events).toContain("job.session-brake");
    expect(brake.isTripped(openingKey(opensAt, spec.id))).toBe(true);
    const loadsAtTrip = env.urls.length;
    await Promise.resolve();
    expect(env.urls).toHaveLength(loadsAtTrip);
  });

  test("Normalbetrieb: ein Auftrag mit Bremse läuft unverändert, die Bremse greift nie", async () => {
    let clicked = false;
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: groups(index + 1, clicked ? "unregister" : "register", now >= opensAt, opensAt) }),
      click: (target) => {
        clicked = true;
        return { ok: true, value: groups(target.snapshotId + 100, "unregister", true, opensAt, "Testanmeldung erfolgreich.") };
      },
    });
    const report = await run(env, { brake: new SessionBrake() });
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.events).not.toContain("gate.session-brake");
  });
});

describe("LB-42: Abwarten nach möglichem Klick (GP1, GP2) und Feuerfrist in der Erholung (GP5)", () => {
  const open = (index: number): Result<PageSnapshot> => ({ ok: true, value: groups(index + 1, "register", true, null) });

  test("GP2: Warteseite nach dem Klick, Tab stürzt ab, recreatePage würde werfen → 1 Klick, gezählt, UNCLEAR, Alarm, 0 Folge-Loads, kein neuer Tab", async () => {
    let clicks = 0;
    let recreated = 0;
    const env = setup({ load: open, click: () => { clicks += 1; return { ok: true, value: { kind: "BUSY" } }; } });
    env.page.scan = async () => (clicks > 0 ? { ok: false, error: { code: "crashed" } } : open(0));
    const loadsBefore = () => env.urls.length;
    let loadsAtClick = -1;
    const click = env.page.clickAndWait;
    env.page.clickAndWait = async (target, admit, limit) => { loadsAtClick = loadsBefore(); return click(target, admit, limit); };
    const report = await run(env, { recreatePage: () => { recreated += 1; throw new Error("Tab nicht erzeugbar"); } });
    expect(clicks).toBe(1);
    expect(recreated).toBe(0);
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 1 } });
    expect(report.fire).toMatchObject({ clicks: 1 });
    expect(env.codes()).toContain("job.click-outcome-unknown");
    expect(env.codes()).not.toContain("job.attention.exception");
    expect(env.urls.length).toBe(loadsAtClick);
  });

  test("GP2: Ausnahme aus dem lokalen Lesen nach BUSY (nicht nur aus dem Klick) → gezählt, UNCLEAR, Alarm", async () => {
    let clicks = 0;
    const env = setup({ load: open, click: () => { clicks += 1; return { ok: true, value: { kind: "BUSY" } }; } });
    const gateLogs: string[] = [];
    env.page.takeSelfNavigations = () => { if (clicks > 0) throw new Error("Zähler weg"); return 0; };
    const report = await run(env, { logger: { log: (event) => void gateLogs.push(event) } });
    expect(clicks).toBe(1);
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 1 } });
    expect(env.codes()).toContain("job.click-outcome-unknown");
    expect(gateLogs).toContain("gate.click-outcome-unknown");
  });

  test("GP1: BUSY länger als busyTimeout bei toleriertem Navigationsverlust → 1 Klick, kein Folge-Load, unknown", async () => {
    let clicks = 0;
    let scans = 0;
    const env = setup({ load: open, click: () => { clicks += 1; return { ok: true, value: { kind: "BUSY" } }; } });
    env.page.scan = async () => {
      scans += 1;
      env.clock.advance(1);
      return scans % 2 === 0 ? { ok: false, error: { code: "io", details: "navigation-in-progress" } } : { ok: true, value: { kind: "BUSY" } };
    };
    let loadsAtClick = -1;
    const click = env.page.clickAndWait;
    env.page.clickAndWait = async (target, admit, limit) => { loadsAtClick = env.urls.length; return click(target, admit, limit); };
    const report = await run(env);
    expect(clicks).toBe(1);
    expect(scans).toBeGreaterThan(4);
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 1 } });
    expect(env.codes()).toContain("job.click-outcome-unknown");
    expect(env.urls.length).toBe(loadsAtClick);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] GP5: verzögerter stiller Login dauert über das Fensterende → nach dem Login 0 Kursnavigationen, GAVE_UP mit Alarm", async () => {
    let loginDone = -1;
    const env = setup({
      load: (index, url, now) => ({ ok: true, value: url.includes("/s1/") && now >= opensAt ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      // D-303: Login über 30 s nur sichtbar (vorher stiller 200-s-Login, im Produkt durch die Host-Grenze ausgeschlossen).
      login: (index) => {
        if (index >= 2) return visibleLogin(env, index, () => env.clock.advance(200), () => { loginDone = env.urls.length; });
        loginDone = env.urls.length;
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: env.clock.now() } };
      },
    });
    const report = await run(env);
    expect(report.phases).toContain("RECOVERING");
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.codes()).toContain("job.outcome.GAVE_UP");
    expect(env.codes()).toContain("job.attention.login");
    expect(env.events).toContain("job.recovery-deadline");
    expect(env.codes()).toContain("job.recovery-deadline");
    expect(env.urls.length).toBe(loginDone);
    expect(env.urls.some((url) => url.includes("/s2/"))).toBe(false);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] H1 (PR-17): zweites LOGGED_OUT in der Erholung, zweiter Re-Login über das Fensterende → 0 Navigationen danach, GAVE_UP mit recovery-deadline", async () => {
    let loginDone = -1;
    const env = setup({
      load: (index, url, now) => ({ ok: true, value: (url.includes("/s1/") && now >= opensAt) || url.includes("/s2/") ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      // D-303: Login über 30 s nur sichtbar (vorher stiller 200-s-Login, im Produkt durch die Host-Grenze ausgeschlossen).
      login: (index) => {
        if (index >= 3) return visibleLogin(env, index, () => env.clock.advance(200), () => { loginDone = env.urls.length; });
        loginDone = env.urls.length;
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: env.clock.now() } };
      },
    });
    const report = await run(env);
    expect(env.logins()).toBe(3);
    expect(env.urls.some((url) => url.includes("/s2/"))).toBe(true);
    expect(report.state).toMatchObject({ phase: "GAVE_UP", clicksByGroup: {} });
    expect(env.codes()).toEqual(expect.arrayContaining(["job.recovery-deadline", "job.outcome.GAVE_UP"]));
    expect(env.codes()).not.toContain("job.click-outcome-unknown");
    expect(env.urls.length).toBe(loginDone);
    expect(env.urls.some((url) => url.includes("/s3/"))).toBe(false);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] K1 (PR-17): Klick, Antwort LOGGED_OUT, Re-Login 200 s → UNCLEAR mit Alarm statt „kein Platz“, 0 Navigationen nach dem Login", async () => {
    let loginDone = -1;
    let clicks = 0;
    const env = setup({
      load: (index) => ({ ok: true, value: groups(index + 1, "register", true, null) }),
      click: () => { clicks += 1; return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }; },
      // D-303: Login über 30 s nur sichtbar (vorher stiller 200-s-Login, im Produkt durch die Host-Grenze ausgeschlossen).
      login: (index) => {
        if (index >= 2) return visibleLogin(env, index, () => env.clock.advance(200), () => { loginDone = env.urls.length; });
        loginDone = env.urls.length;
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: env.clock.now() } };
      },
    });
    const report = await run(env);
    expect(clicks).toBe(1);
    expect(report.phases).toEqual(expect.arrayContaining(["NEEDS_ATTENTION", "RECOVERING"]));
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 1 } });
    expect(env.codes()).toEqual(expect.arrayContaining(["job.click-outcome-unknown", "job.outcome.UNCLEAR"]));
    expect(env.codes()).not.toContain("job.outcome.GAVE_UP");
    expect(env.codes()).not.toContain("job.recovery-deadline");
    expect(env.events).toContain("job.recovery-deadline");
    expect(env.urls.length).toBe(loginDone);
  });
});

describe("LB-42b-N1: werfender Logger (R4) und echter interaktiver Login nach Fristende (GP5-Nachweis)", () => {
  const throwing = { log: () => { throw new Error("Log-Ziel weg"); } };

  test.each(["exception", "crashed"] as const)("R4: Logger wirft bei jedem Eintrag, Klick endet unklar (%s) → 1 Klick gezählt, UNCLEAR, Alarm", async (code) => {
    let clicks = 0;
    const env = setup({
      load: (index) => ({ ok: true, value: groups(index + 1, "register", true, null) }),
      click: () => { clicks += 1; if (code === "exception") throw new Error("Klickantwort fehlt"); return { ok: false, error: { code } }; },
    });
    const report = await run(env, { logger: throwing });
    expect(clicks).toBe(1);
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 1 } });
    expect(report.fire).toMatchObject({ clicks: 1 });
    expect(env.codes()).toContain("job.click-outcome-unknown");
    expect(env.codes()).not.toContain("job.attention.exception");
  });

  test("R4: gate.submit wirft und der Logger wirft → Feuer-Schleife zählt den Klick, CLICK_REFUSED unknown", async () => {
    const env = setup({ load: (index) => ({ ok: true, value: groups(index + 1, "register", true, null) }) });
    const clock = env.clock;
    const gate = boundGate(env.page, clock, { fireAt: clock.now() }).gate;
    gate.submit = async () => { throw new Error("Abwarten gescheitert"); };
    const clicked: string[] = [];
    const report = await runFireLoop({ target: course("u"), groups: ["9001"], fireAt: clock.now(), waitlist: "firstChoice", onClick: (lv) => void clicked.push(lv) }, gate, clock, undefined, throwing);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
    expect(report.clicks).toBe(1);
    expect(clicked).toEqual(["9001"]);
  });

  /** Login ab `slowFrom` braucht Passwort/2FA: INTERACTIVE_REQUIRED, der Nutzer meldet sich erst 200 s später an. */
  const interactive = (env: ReturnType<typeof setup>, slowFrom: number, marks: { done: number }) => (index: number): Result<SessionStatus> => {
    if (index < slowFrom) {
      return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: env.clock.now() } };
    }
    setTimeout(() => {
      env.clock.advance(200);
      marks.done = env.urls.length;
      env.session.userLoggedIn(`${site}/kdcs/i/u${index}/`, env.clock.now());
    }, 0);
    return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
  };

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] GP5: echter interaktiver Übergang (INTERACTIVE_REQUIRED, userLoggedIn nach Fristende) → 0 Kursnavigationen danach, GAVE_UP", async () => {
    const marks = { done: -1 };
    const env = setup({
      load: (index, url, now) => ({ ok: true, value: url.includes("/s1/") && now >= opensAt ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      login: (index) => interactive(env, 2, marks)(index),
    });
    const report = await run(env);
    expect(env.session.current.phase).toBe("LOGGED_IN");
    expect(env.codes()).toEqual(expect.arrayContaining(["job.attention.login", "session.show-login-window", "job.recovery-deadline", "job.outcome.GAVE_UP"]));
    expect(report.state.phase).toBe("GAVE_UP");
    expect(marks.done).toBeGreaterThan(0);
    expect(env.urls.length).toBe(marks.done);
    expect(env.urls.some((url) => url.includes("/u2/"))).toBe(false);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] GP5: Recovery-Load erneut ausgeloggt, nächster (interaktiver) Login kehrt erst nach Fristende zurück → 0 Navigationen danach, GAVE_UP", async () => {
    const marks = { done: -1 };
    const env = setup({
      load: (index, url, now) => ({ ok: true, value: (url.includes("/s1/") && now >= opensAt) || url.includes("/s2/") ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      login: (index) => interactive(env, 3, marks)(index),
    });
    const report = await run(env);
    expect(env.urls.some((url) => url.includes("/s2/"))).toBe(true);
    expect(env.codes()).toEqual(expect.arrayContaining(["session.show-login-window", "job.recovery-deadline"]));
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.urls.length).toBe(marks.done);
    expect(env.urls.some((url) => url.includes("/u3/"))).toBe(false);
  });
});

describe("LB-40b R2: ein Fristanker für Feuer-Schleife, Erholung und Gate-Fenster", () => {
  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] Versatz 5 s: Re-Login endet 122,5 s nach der Öffnung → Erholung lädt noch (Frist Anker + 120 s), keine zweite, kürzere Frist", async () => {
    const env = setup({
      load: (index, url, now) => ({ ok: true, value: url.includes("/s1/") && now >= opensAt ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      // D-303: Re-Login über 30 s nur sichtbar (vorher still bis Öffnung + 122,5 s).
      login: (index) => {
        if (index >= 2) return visibleLogin(env, index, () => { env.clock.time = opensAt + 122.5; });
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: env.clock.now() } };
      },
    });
    const report = await run(env, { fireOffset: 5 });
    expect(env.events).not.toContain("job.recovery-deadline");
    expect(env.urls.some((url) => url.includes("/s2/"))).toBe(true);
    // Die Feuer-Schleife endet an derselben Frist (Anker + 120 s), nicht 5 s früher oder später. GAVE_UP statt
    // NEVER_OPENED (LB-20, D-052 (1)): Die erste gesperrte Antwort kommt erst nach dem Re-Login (122,5 s), die 30 s
    // ab dieser Antwort laufen vor der Frist nicht ab.
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.urls.filter((url) => url.includes("/s2/")).length).toBeGreaterThan(1);
    expect(env.clock.now()).toBeGreaterThan(opensAt + 123);
    expect(env.clock.now()).toBeLessThan(opensAt + 126);
  });
});

describe("LB-40c-A (OR-40c Teil A): Preflight, Keepalive-Log, Signatur, Position, Erholung", () => {
  const firing = (now: number) => now >= opensAt;
  const ok = (index: number, now: number): Result<PageSnapshot> => ({ ok: true, value: groups(index + 1, "register", firing(now), opensAt) });
  const registered = (): Result<PageSnapshot> => ({ ok: true, value: groups(99, "unregister", true, opensAt) });
  const level = (env: ReturnType<typeof setup>, code: string) =>
    env.notices.flatMap((notice) => (notice.kind === "notify" && notice.code === code ? [notice.level] : []));

  test("2 (D-173): Netzfehler im Preflight → Warnung, HOLDING, nächster Load ≥ 120 s nach dem Versuch, Vermerk im Log", async () => {
    const times: number[] = [];
    const env = setup({
      load: (index, _url, now) => { times.push(now); return index === 1 ? { ok: false, error: { code: "io" } } : ok(index, now); },
      click: registered,
    });
    const report = await run(env);
    expect(report.phases).toEqual(expect.arrayContaining(["PREFLIGHT", "HOLDING", "FIRING"]));
    expect(report.phases).not.toContain("NEEDS_ATTENTION");
    expect(level(env, "job.network-warning")).toEqual(["info"]);
    expect(env.events).toContain("job.preflight-unchecked");
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(timeline.keepaliveEvery - 0.05);
  });

  test("2 (D-173): gemeinsamer Folgezähler – Preflight-Fehler, dann Keepalive-Fehler → Warnung, dann Alarm; Erfolg setzt zurück", async () => {
    const env = setup({
      load: (index, _url, now) => (index === 1 || index === 2 || index === 4 ? { ok: false, error: { code: "timeout" } } : ok(index, now)),
      click: registered,
    });
    const report = await run(env);
    expect(report.phases).not.toContain("NEEDS_ATTENTION");
    expect(report.state.phase).toBe("REGISTERED");
    const network = env.notices.flatMap((notice) => (notice.kind === "notify" && notice.code.startsWith("job.network-") ? [notice.code] : []));
    expect(network).toEqual(["job.network-warning", "job.network-alarm", "job.network-warning"]);
  });

  test("2: Inhaltsbefund im Preflight stoppt weiter sofort (NEEDS_ATTENTION layout)", async () => {
    const env = setup({ load: (index, _url, now) => (index === 1 ? { ok: true, value: { kind: "NO_TABLE" } } : ok(index, now)), click: registered });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "layout" } });
    expect(env.codes()).not.toContain("job.network-warning");
  });

  test("2: Netzfehler beim ersten Load der Anlage bleibt laut und anhaltend (kein HOLDING, kein zweiter Load)", async () => {
    const env = setup({ load: (index, _url, now) => (index === 0 ? { ok: false, error: { code: "io" } } : ok(index, now)), click: registered });
    const report = await run(env);
    expect(report.phases).not.toContain("HOLDING");
    expect(env.urls).toHaveLength(1);
    expect(env.notices.some((notice) => notice.kind === "notify" && notice.level === "alarm")).toBe(true);
    expect(env.codes()).not.toContain("job.network-warning");
  });

  test("3: `job.keepalive` steht direkt vor jedem Keepalive-Load, nicht vor Preflight, FINAL_SYNC oder Feuer-Load", async () => {
    const trace: string[] = [];
    const env = setup({ load: (index, _url, now) => { trace.push(`load:${index}`); return ok(index, now); }, click: registered });
    const report = await run(env, { logger: { log: (event) => { if (event === "job.keepalive" || event === "job.preflight-unchecked") trace.push(event); } } });
    expect(report.state.phase).toBe("REGISTERED");
    const keepalives = trace.flatMap((entry, index) => (entry === "job.keepalive" ? [trace[index + 1]] : []));
    // Erster Load (0), Preflight (1), dann Keepalives bis vor FINAL_SYNC: 920 − 600 = 320 → 440, 560, 680, 800.
    expect(keepalives).toEqual(["load:2", "load:3", "load:4", "load:5"]);
    expect(trace[0]).toBe("load:0");
    expect(trace[1]).toBe("load:1");
  });

  test("5: Scharfschalten im Live-Modus ohne erkundete Signatur → Alarm vor dem Feuern; Klickfreigabe unverändert", async () => {
    const env = setup({ load: (index, _url, now) => ok(index, now), click: registered });
    const order: string[] = [];
    const sink = { report: (notice: EngineNotice) => { env.sink.report(notice); if (notice.kind === "notify") order.push(notice.code); } };
    const report = await run(env, { sink, clickMode: "live" });
    expect(level(env, "job.synthetic-signature-live")).toEqual(["alarm"]);
    expect(order.indexOf("job.synthetic-signature-live")).toBeLessThan(order.indexOf("job.outcome.REGISTERED"));
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("5: bestätigte (erkundete) Signatur bzw. Fake-Modus → kein Alarm", async () => {
    const confirmed = (["register", "waitlist"] as const).map((action) => ({
      formPrefix: "X_", tag: "button" as const, type: "submit" as const, label: "x", action, quelle: "erkundung" as const,
    }));
    for (const extra of [{ clickMode: "live" as const, signatures: confirmed }, { clickMode: "fake" as const }]) {
      const env = setup({ load: (index, _url, now) => ok(index, now), click: registered });
      await run(env, extra);
      expect(env.codes()).not.toContain("job.synthetic-signature-live");
    }
  });

  const waitlisted = (position: string | null): Result<PageSnapshot> => ({
    ok: true,
    value: {
      kind: "GROUPS", snapshotId: 99, opensAt: at(opensAt), alert: null,
      rowsByLv: { "9001": { lv: "9001", free: 0, button: rowControl("leave-waitlist", true), status: "Wartelisteneintrag", ...(position === null ? {} : { waitlistPositionText: position }) } as Groups["rowsByLv"][string] & object },
    },
  });

  test("6: Wartelistenposition 3/40 im Zustand und im Ereignis job-finished (Feuer-Ergebnis)", async () => {
    const env = setup({ load: (index, _url, now) => ok(index, now), click: () => waitlisted("3 / 40") });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "WAITLISTED", outcome: { position: { position: 3, total: 40 } } });
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "job-finished", outcome: "WAITLISTED", position: { position: 3, total: 40 } }));
  });

  test("6: ohne Positionsfeld → position null", async () => {
    const env = setup({ load: (index, _url, now) => ok(index, now), click: () => waitlisted(null) });
    await run(env);
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "job-finished", outcome: "WAITLISTED", position: null }));
  });

  test("6: Position auch über recoveryCheck (settled nach Erholung)", async () => {
    let clicks = 0;
    const env = setup({
      load: (index, url, now) => (url.includes("/s2/") && clicks > 0 ? waitlisted("3 / 40") : ok(index, now)),
      click: () => { clicks += 1; return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }; },
    });
    const report = await run(env);
    expect(report.phases).toContain("RECOVERING");
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "job-finished", outcome: "WAITLISTED", position: { position: 3, total: 40 } }));
  });

  test.each([
    ["mit Klick → UNCLEAR", true, "UNCLEAR", "job.click-outcome-unknown"],
    ["ohne Klick → GAVE_UP", false, "GAVE_UP", "job.recovery-deadline"],
  ] as const)("7 (GP3 F1): Frist abgelaufen bei ausgeloggter Seite in der Erholung → kein neuer Login, %s", async (_name, withClick, phase, code) => {
    let clicks = 0;
    let slow = true;
    const env = setup({
      load: (index, url, now) => {
        if (url.includes("/s2/")) {
          // Erholungs-Load: Antwort LOGGED_OUT kommt erst nach Fristende (giveUpAfter).
          if (slow) { slow = false; env.clock.advance(200); }
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        if (!withClick && firing(now)) return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        return ok(index, now);
      },
      click: () => { clicks += 1; return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }; },
    });
    const report = await run(env);
    expect(clicks).toBe(withClick ? 1 : 0);
    expect(env.logins()).toBe(2);
    expect(env.urls.some((url) => url.includes("/s3/"))).toBe(false);
    expect(report.state.phase).toBe(phase);
    expect(env.codes()).toContain(code);
  });

  test("10 (GP3 F4): Erholung zeigt eine andere Öffnungszeit → opening-changed, kein weiterer Fire-Load", async () => {
    let afterRecovery = -1;
    const env = setup({
      load: (index, url, now) => {
        if (url.includes("/s1/") && firing(now)) return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        if (url.includes("/s2/")) {
          afterRecovery = index;
          return { ok: true, value: groups(index + 1, "register", true, opensAt + 3600) };
        }
        return ok(index, now);
      },
      click: registered,
    });
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "opening-changed" } });
    expect(env.urls.length).toBe(afterRecovery + 1);
    expect(env.codes()).toContain("job.attention.opening-changed");
  });
});

describe("LB-40c-A G1/G2 (PR-24b, Punkte 17/18): ungeklärter Start schon beim ersten Load", () => {
  test("erster Load ohne Zulassung (Vertragsbruch, Timeout) → NEEDS_ATTENTION unclear-start, Text job.unclear-start, kein zweiter Load", async () => {
    const env = setup({ load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }) });
    let calls = 0;
    env.page.loadAndScan = async () => {
      calls += 1;
      env.clock.advance(1);
      return { ok: false, error: { code: "timeout" } };
    };
    const report = await run(env);
    expect(calls).toBe(1);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "unclear-start", from: "DRAFT" } });
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "alarm", code: "job.unclear-start" }));
    expect(env.codes()).not.toContain("job.attention.exception");
    expect(env.events).toContain("job.unclear-start");
  });
});

describe("LB-40c-A-N1 (GP15): erste Seite, Frist vor Login-Einstieg", () => {
  test("F1: erste Seite zeigt eine andere Öffnung als spec.opensAt → laut angehalten (opening-changed), kein weiterer Load, auch wenn spätere Loads scheitern", async () => {
    const env = setup({
      load: (index, _url, now) => {
        if (index === 0) return { ok: true, value: groups(1, "register", false, opensAt + 3600) };
        return now < opensAt ? { ok: false, error: { code: "io" } } : { ok: true, value: groups(index + 1, "register", true, opensAt) };
      },
      click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt) }),
    });
    const report = await run(env, {}, { ...spec, opensAt: exactInstant(opensAt) });
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "opening-changed", from: "DRAFT", details: "initial-load" } });
    expect(env.codes()).toContain("job.attention.opening-changed");
    expect(env.urls).toHaveLength(1);
    expect(report.phases).not.toContain("FIRING");
  });

  test("F1: erste Seite mit derselben Öffnung bzw. ohne Seitenwert → kein Halt", async () => {
    for (const shown of [opensAt, null]) {
      const env = setup({
        load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, index === 0 ? shown : opensAt) }),
        click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt) }),
      });
      const report = await run(env, {}, { ...spec, opensAt: exactInstant(opensAt) });
      expect(report.state.phase, String(shown)).toBe("REGISTERED");
    }
  });

  test.each([
    ["mit Klick → UNCLEAR", true, "UNCLEAR", "job.click-outcome-unknown"],
    ["ohne Klick → GAVE_UP", false, "GAVE_UP", "job.recovery-deadline"],
  ] as const)("F3: verzögert zurückgegebenes session-changed in der Erholung nach Fristende → kein rebaseUrl, kein Login, %s", async (_name, withClick, phase, code) => {
    let clicks = 0;
    const env = setup({
      load: (index, url, now) => (!withClick && url.includes("/s1/") && now >= opensAt ? { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } } : { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: () => { clicks += 1; return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }; },
    });
    const original = env.page.loadAndScan;
    let delayed = false;
    env.page.loadAndScan = async (url, admit, limit) => {
      if (url.includes("/s2/") && !delayed) {
        delayed = true;
        // Die Session geht verloren, die Zulassung meldet session-changed; die Antwort kommt erst nach der Frist.
        env.session.reportExpired();
        const admitted = admit();
        env.clock.advance(200);
        return admitted.ok ? { ok: false, error: { code: "io" } } : { ok: false, error: admitted.error };
      }
      return original(url, admit, limit);
    };
    const report = await run(env);
    expect(delayed).toBe(true);
    expect(clicks).toBe(withClick ? 1 : 0);
    expect(env.logins()).toBe(2);
    expect(env.events.filter((event) => event === "job.session-changed")).toEqual([]);
    expect(report.state.phase).toBe(phase);
    expect(env.codes()).toContain(code);
  });
});

describe("LB-40c-A-N2 (PR-26 I1): Gesamtfrist für die Uhrmessung bei FINAL_SYNC", () => {
  /**
   * Langsamer Fake-Transport (PR-26 I1, schlimmster Fall): jede HTTP-Stichprobe dauert 2,5 s (nahe einer Zeitgrenze
   * von 3 s), jeder NTP-Versuch endet nach 2,5 s ohne Antwort. Offset 0. Ohne Frist dauert die Messung > 45 s (mit
   * 1,9 s wären es gemessen 40,5 s, weil die Kantensuche nach 5 Stichproben endet).
   */
  function slowClock(env: ReturnType<typeof setup>, slowFrom: () => boolean) {
    const transport: TimeTransport = {
      measureHttpDate: async (_target, limit) => {
        const t0 = env.clock.now();
        const trip = slowFrom() ? 2.5 : 0.02;
        env.clock.advance(trip / 2);
        const server = Math.floor(env.clock.time);
        env.clock.advance(trip / 2);
        return { ok: true, value: { limit, t0, t1: env.clock.now(), server } };
      },
      measureNtp: async () => {
        if (slowFrom()) env.clock.advance(2.5);
        return { ok: false, error: { code: "timeout" } };
      },
    };
    return new ClockService(env.clock, transport, clockProbeFor(`${site}/`), ["ntp.fake.test"], env.logger, env.sink);
  }

  test("langsamer Transport bei FINAL_SYNC → Messung abgeschnitten, Warnung sichtbar, erster Fire-Load rechtzeitig an der Öffnung", async () => {
    const loads: number[] = [];
    const env = setup({
      load: (index, _url, now) => { loads.push(now); return { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }; },
      click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt) }),
    });
    const clockService = slowClock(env, () => env.clock.time >= opensAt - timeline.finalSyncBefore - 1);
    const report = await run(env, { clockService });
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.events).toContain("job.clock-measure-truncated");
    expect(env.notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "info", code: "job.clock-measure-truncated" }));
    const firstFire = loads.find((at) => at >= opensAt - 0.5) ?? Number.NaN;
    expect(firstFire - opensAt).toBeGreaterThanOrEqual(-0.5);
    expect(firstFire - opensAt).toBeLessThan(1);
  });

  test("ohne HTTP-Stichprobe innerhalb der Frist → letzte gültige Messung, Warnung, rechtzeitig", async () => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt) }),
    });
    let slow = false;
    // Ab FINAL_SYNC hängt die erste Stichprobe bis über die Frist und scheitert dann (Zeitgrenze des Transports).
    const transportFail: TimeTransport = {
      measureHttpDate: async (_target, limit) => {
        if (env.clock.time >= opensAt - timeline.finalSyncBefore - 1) { slow = true; env.clock.advance(13); return { ok: false, error: { code: "timeout" } }; }
        const t0 = env.clock.now(); env.clock.advance(0.01); const server = Math.floor(env.clock.time); env.clock.advance(0.01);
        return { ok: true, value: { limit, t0, t1: env.clock.now(), server } };
      },
      measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
    };
    const service = new ClockService(env.clock, transportFail, clockProbeFor(`${site}/`), [], env.logger, env.sink);
    const loads: number[] = [];
    const page = env.page.loadAndScan;
    env.page.loadAndScan = async (url, admit, limit) => { loads.push(env.clock.time); return page(url, admit, limit); };
    const report = await run(env, { clockService: service });
    expect(slow).toBe(true);
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.codes()).toContain("job.clock-measure-truncated");
    const firstFire = loads.find((at) => at >= opensAt - 0.5) ?? Number.NaN;
    expect(firstFire - opensAt).toBeLessThan(1);
  });

  test("Budget lässt den Vorlauf: finalSyncBefore − Budget − größte Transport-Zeitgrenze ≥ 30 s, jede ≤ 3 s (PR-28 A1)", () => {
    const transport = Math.max(clockConfig.httpTimeoutMs, clockConfig.ntpTimeoutMs);
    expect(clockConfig.transportTimeoutMaxMs).toBeLessThanOrEqual(3_000);
    expect(transport).toBeLessThanOrEqual(clockConfig.transportTimeoutMaxMs);
    expect(engineConfig.finalSyncBefore - engineConfig.finalSyncMeasureBudgetMs / 1000 - transport / 1000).toBeGreaterThanOrEqual(30);
    // Auch mit der größten zulässigen Zeitgrenze bleibt der Vorlauf.
    expect(engineConfig.finalSyncBefore - engineConfig.finalSyncMeasureBudgetMs / 1000 - clockConfig.transportTimeoutMaxMs / 1000).toBeGreaterThanOrEqual(30);
  });
});

describe("LB-40c-A-N3 (GP17 F3-Rest, PR-28 G4/G5): Feuerfrist vor jedem Login-Einstieg, Folgezähler", () => {
  const fireOk = (index: number, _url: string, now: number): Result<PageSnapshot> => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) });
  const registered = (): Result<PageSnapshot> => ({ ok: true, value: groups(99, "unregister", true, opensAt) });

  test("F3-Rest: FINAL_SYNC-Reload liefert LOGGED_OUT erst nach der Feuerfrist → kein recover(\"login\"), GAVE_UP laut, kein weiterer Load", async () => {
    const env = setup({ load: fireOk, click: registered });
    const original = env.page.loadAndScan;
    let hit = false;
    let loginsAtHit = -1;
    let loadsAfter = 0;
    env.page.loadAndScan = async (url, admit, limit) => {
      if (hit) {
        loadsAfter += 1;
        return original(url, admit, limit);
      }
      if (env.clock.time >= opensAt - timeline.finalSyncBefore) {
        // FINAL_SYNC-Reload: zugelassen vor Z.start, Antwort (z. B. nach BUSY-Warten) erst lange nach der Feuerfrist.
        hit = true;
        const admitted = admit();
        if (!admitted.ok) return { ok: false, error: admitted.error };
        admitted.value.start();
        env.clock.advance(300);
        loginsAtHit = env.logins();
        return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
      }
      return original(url, admit, limit);
    };
    const report = await run(env);
    expect(hit).toBe(true);
    expect(env.logins()).toBe(loginsAtHit);
    expect(loadsAfter).toBe(0);
    expect(report.state.phase).toBe("GAVE_UP");
    // LB-40c-A-N5 (OR-GP18 §2.2 c): Die Antwort kommt nach der Frist des Reloads (Z.start − tabReplaceReserve) und wird
    // schon im Gate verworfen (`gate.late-result`); die Seite ist ungeprüft, also gar kein Login-Anlass mehr.
    expect(env.events).toContain("gate.late-result");
    expect(env.codes()).toContain("job.final-sync-unchecked");
    expect(env.codes()).toContain("job.outcome.GAVE_UP");
  });

  test("F3-Rest: FINAL_SYNC-Reload LOGGED_OUT vor der Frist → Erholung wie bisher (Login, weiter, REGISTERED)", async () => {
    const env = setup({ load: fireOk, click: registered });
    const original = env.page.loadAndScan;
    let hit = false;
    env.page.loadAndScan = async (url, admit, limit) => {
      if (!hit && env.clock.time >= opensAt - timeline.finalSyncBefore) {
        hit = true;
        return viaAdmission(admit, () => ({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }));
      }
      return original(url, admit, limit);
    };
    const report = await run(env);
    expect(hit).toBe(true);
    expect(env.logins()).toBe(2);
    expect(report.state.phase).toBe("REGISTERED");
  });

  /** Wartestelle vor dem ersten Feuer-Load, die erst lange nach der Frist zurückkehrt (verspätetes Aufwachen). */
  function lateWake(env: ReturnType<typeof setup>, during: () => Promise<void>) {
    const inner = env.clockService;
    return {
      measure: (deadline: Deadline) => inner.measure(deadline),
      current: () => inner.current(openDeadline),
      fireAt: (...args: Parameters<typeof inner.fireAt>) => inner.fireAt(...args),
      waitPrecisely: async (deadline: number) => {
        const late = await inner.waitPrecisely(deadline);
        await during();
        env.clock.advance(300);
        return late;
      },
    };
  }

  test("G4 (b): Session während des Wartens erneuert, Aufwachen nach der Frist → kein rebaseUrl (keine session-changed-Meldung), GAVE_UP", async () => {
    const env = setup({ load: fireOk, click: registered });
    let loginsBefore = -1;
    const clockService = lateWake(env, async () => {
      env.session.reportExpired();
      await env.session.ensure(spec.id, OPEN, ANY_TIME);
      loginsBefore = env.logins();
    });
    const urls = env.urls.length;
    const report = await run(env, { clockService });
    expect(loginsBefore).toBeGreaterThan(0);
    expect(env.logins()).toBe(loginsBefore);
    expect(env.events).not.toContain("job.session-changed");
    expect(env.urls.length).toBeGreaterThan(urls);
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.codes()).toContain("job.recovery-deadline");
  });

  test("G4 (c): Session vor der Freigabe verloren, Aufwachen nach der Frist → Feuer-Schleife ohne Login-Einstieg, GAVE_UP, kein Load", async () => {
    const env = setup({ load: fireOk, click: registered });
    let urlsBefore = -1;
    let loginsBefore = -1;
    const clockService = lateWake(env, async () => {
      env.session.reportExpired();
      urlsBefore = env.urls.length;
      loginsBefore = env.logins();
    });
    const report = await run(env, { clockService });
    expect(env.logins()).toBe(loginsBefore);
    expect(env.urls.length).toBe(urlsBefore);
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.codes()).toContain("job.recovery-deadline");
  });

  test("G5 (D-173): nicht-netzbedingtes Preflight-Ergebnis setzt den Folgezähler zurück → nächster Netzfehler nur Warnung", async () => {
    // Letzter Keepalive (≈ +800 s) scheitert am Netz (1), FINAL_SYNC-Reload ausgeloggt → Erholung → Preflight: erst
    // ausgeloggt (setzt zurück), dann Netzfehler → wieder 1 (Warnung), nicht 2 (Alarm).
    let stage = 0;
    const env = setup({
      load: (index, url, now) => {
        if (stage === 0 && now >= opensAt - timeline.finalSyncBefore - timeline.keepaliveEvery && now < opensAt - timeline.finalSyncBefore) {
          return { ok: false, error: { code: "timeout" } };
        }
        if (stage === 0 && now >= opensAt - timeline.finalSyncBefore) {
          stage = 1;
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        if (stage === 1) {
          stage = 2;
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        if (stage === 2) {
          stage = 3;
          return { ok: false, error: { code: "timeout" } };
        }
        return fireOk(index, url, now);
      },
      click: registered,
    });
    const report = await run(env);
    expect(stage).toBe(3);
    const network = env.notices.flatMap((notice) => (notice.kind === "notify" && notice.code.startsWith("job.network-") ? [notice.code] : []));
    expect(network).toEqual(["job.network-warning", "job.network-warning"]);
    expect(report.state.phase).toBe("REGISTERED");
  });
});

describe("PR-35 G-2/G-3 (LB-40c-A-N4-G): Messfrist ab FINAL_SYNC, Rückfallart im Log", () => {
  const fireOk = (index: number, _url: string, now: number): Result<PageSnapshot> => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) });
  const registered = (): Result<PageSnapshot> => ({ ok: true, value: groups(99, "unregister", true, opensAt) });

  test("G-2 (I1b): Session-Erneuerung in FINAL_SYNC dauert 8 s → die Messung bekommt nur noch die Restfrist (~4 s)", async () => {
    let slowLogin: (() => void) | null = null;
    const env = setup({
      load: fireOk,
      click: registered,
      login: (index) => {
        slowLogin?.();
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: 0 } };
      },
    });
    slowLogin = () => { if (env.clock.time >= opensAt - timeline.finalSyncBefore) env.clock.advance(8); };
    const calls: { deadline: number; now: number }[] = [];
    const inner = env.clockService;
    const clockService = {
      measure: (deadline: Deadline) => {
        if (Number.isFinite(deadline.at)) calls.push({ deadline: deadline.at, now: env.clock.time });
        return inner.measure(deadline);
      },
      current: () => inner.current(openDeadline),
      fireAt: (...args: Parameters<typeof inner.fireAt>) => inner.fireAt(...args),
      waitPrecisely: (deadline: number) => inner.waitPrecisely(deadline),
    };
    // Session älter als TTL − Marge → Erneuerung bei FINAL_SYNC (D-048).
    const report = await run(env, { clockService, timeline: { ...timeline, earlyRenewLead: 0, sessionTtl: engineConfig.sessionRenewMargin + 1 } });
    expect(env.events).toContain("job.session-renew");
    // LB-40c-A-N5: Auch die erste Messung (ARMED) hat jetzt eine Frist (Z.start); hier zählt die Messung in FINAL_SYNC.
    const finalSync = calls.filter(({ now }) => now >= opensAt - timeline.finalSyncBefore);
    expect(finalSync).toHaveLength(1);
    const rest = finalSync[0]!.deadline - finalSync[0]!.now;
    expect(rest).toBeGreaterThan(engineConfig.finalSyncMeasureBudgetMs / 1000 - 8 - 0.5);
    expect(rest).toBeLessThan(engineConfig.finalSyncMeasureBudgetMs / 1000 - 8 + 0.5);
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("G-3 (G7): abgeschnittene Messung mit Rückfall auf die letzte Messung → job.clock-measure-truncated meldet fallback „last“", async () => {
    const env = setup({ load: fireOk, click: registered });
    const inner = env.clockService;
    let attempt = 0;
    const clockService = {
      measure: async () => {
        const measured = await inner.measure(openDeadline);
        // G7 betrifft FINAL_SYNC. Die erste Messung im Zustand ARMED ist in diesem Fall vollständig.
        attempt += 1;
        return attempt === 2 ? { ...measured, truncated: true as const, fallback: "last" as const } : measured;
      },
      current: () => inner.current(openDeadline),
      fireAt: (...args: Parameters<typeof inner.fireAt>) => inner.fireAt(...args),
      waitPrecisely: (deadline: number) => inner.waitPrecisely(deadline),
    };
    const logged: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
    const report = await run(env, { clockService, logger: { log: (event, fields) => logged.push({ event, fields: fields ?? {} }) } });
    expect(logged.filter(({ event }) => event === "job.clock-measure-truncated").map(({ fields }) => fields.fallback)).toEqual(["last"]);
    expect(env.codes()).toContain("job.clock-measure-truncated");
    expect(report.state.phase).toBe("REGISTERED");
  });
});

describe("LB-40c-A-N4 (OR-HOST §3 b): Phasen-Rückruf im Runner", () => {
  test("werfender onPhase ändert den Ablauf nicht (Fehler nur im Log)", async () => {
    const fireOk = (index: number, _url: string, now: number): Result<PageSnapshot> => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) });
    const registered = (): Result<PageSnapshot> => ({ ok: true, value: groups(99, "unregister", true, opensAt) });
    const seen: string[] = [];
    const reference = await run(setup({ load: fireOk, click: registered }), { onPhase: (phase) => { seen.push(phase); } });
    const env = setup({ load: fireOk, click: registered });
    const report = await run(env, { onPhase: () => { throw new Error("Anzeige kaputt"); } });
    expect(report.phases).toEqual(reference.phases);
    expect(report.state.phase).toBe("REGISTERED");
    expect(seen).toEqual(reference.phases);
    expect(env.events).toContain("job.on-phase-failed");
  });
});

describe("LB-40c-A-N5 (OR-GP18 §5): Frist als Wert im Runner", () => {
  const fireOk = (index: number, _url: string, now: number): Result<PageSnapshot> => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) });
  const registered = (): Result<PageSnapshot> => ({ ok: true, value: groups(99, "unregister", true, opensAt) });
  /** Uhr des Runners, deren Schlaf bis FINAL_SYNC erst bei `wakeAt` endet (verspätetes Aufwachen aus HOLDING). */
  const lateWake = (env: ReturnType<typeof setup>, wakeAt: (planned: number) => number) => ({
    now: () => env.clock.now(),
    sleepUntil: async (deadline: number) => {
      if (Math.abs(deadline - (opensAt - timeline.finalSyncBefore)) < 1) {
        env.clock.time = Math.max(env.clock.time, wakeAt(deadline));
        return;
      }
      return env.clock.sleepUntil(deadline);
    },
  });

  test("D3 (F3): HOLDING wacht erst nach der Feuerfrist zu FINAL_SYNC auf, Session laut D-048 fällig → kein Login, kein Load, GAVE_UP laut", async () => {
    const env = setup({ load: fireOk, click: registered });
    let loginsAtWake = -1;
    let loadsAtWake = -1;
    const clock = lateWake(env, () => {
      loginsAtWake = env.logins();
      loadsAtWake = env.urls.length;
      return opensAt + engineConfig.giveUpAfter + engineConfig.openingUncertainty + 60;
    });
    const report = await run(env, { clock, timeline: { ...timeline, earlyRenewLead: 0, sessionTtl: engineConfig.sessionRenewMargin + 1 } });
    expect(loginsAtWake).toBe(1);
    expect(env.logins()).toBe(loginsAtWake);
    expect(env.urls.length).toBe(loadsAtWake);
    expect(report.state).toMatchObject({ phase: "GAVE_UP", clicksByGroup: {} });
    expect(report.phases).toContain("FINAL_SYNC");
    expect(env.codes()).toEqual(expect.arrayContaining(["job.too-late-for-login", "job.outcome.GAVE_UP"]));
    expect(env.events).toContain("job.too-late-for-login");
    // Die gemeinsame Session wird nach der Frist nicht verworfen (kein reportExpired ohne möglichen Login).
    expect(env.session.current.phase).toBe("LOGGED_IN");
    expect(env.notices.filter((notice) => notice.kind === "job-finished")).toMatchObject([{ outcome: "GAVE_UP" }]);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] D4: Login aus der Keepalive-Erholung wird erst nach notAfter fertig → Session gilt, aber kein Load dieses Auftrags mehr", async () => {
    let loadsAtLogin = -1;
    const env = setup({
      // Keepalive in HOLDING sieht eine ausgeloggte Seite (alte Session s1).
      // D-303: Ein Login über 30 s ist nur sichtbar möglich (Frist des Vorgangs userLoginMaxDuration). Damit er nach
      // notAfter fertig wird, sieht erst der letzte Keepalive (E − 120 s) die Abmeldung; sichtbarer Login 250 s (vorher
      // stiller 800-s-Login ab E − 480 s, im Produkt durch die Host-Grenze ausgeschlossen).
      load: (index, url, now) => ({ ok: true, value: url.includes("/s1/") && now > opensAt - 130 && now < opensAt - 100 ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: registered,
      login: (index) => {
        if (index >= 2) {
          loadsAtLogin = env.urls.length;
          return visibleLogin(env, index, () => env.clock.advance(250));
        }
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: env.clock.now() } };
      },
    });
    const report = await run(env);
    expect(env.logins()).toBe(2);
    expect(loadsAtLogin).toBeGreaterThan(0);
    expect(env.urls.length).toBe(loadsAtLogin);
    expect(env.urls.some((url) => url.includes("/s2/"))).toBe(false);
    expect(env.session.current.phase).toBe("LOGGED_IN");
    expect(report.phases).toContain("NEEDS_ATTENTION");
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.codes()).toContain("job.too-late-for-login");
    expect(env.events).toContain("session.result-after-deadline");
  });

  test("D7 (I1b, Aufruferseite): Aufwachen 5 s verspätet → Messfrist ab geplantem Beginn von FINAL_SYNC (Rest ≈ 7 s), erster Fire-Load pünktlich", async () => {
    const env = setup({ load: fireOk, click: registered });
    const planned = opensAt - timeline.finalSyncBefore;
    const clock = lateWake(env, (deadline) => deadline + 5);
    const calls: { deadline: number; now: number }[] = [];
    const inner = env.clockService;
    const clockService = {
      measure: (deadline: Deadline) => {
        calls.push({ deadline: deadline.at, now: env.clock.time });
        return inner.measure(deadline);
      },
      current: () => inner.current(openDeadline),
      fireAt: (...args: Parameters<typeof inner.fireAt>) => inner.fireAt(...args),
      waitPrecisely: (deadline: number) => inner.waitPrecisely(deadline),
    };
    const fireLoads: number[] = [];
    const page = env.page.loadAndScan;
    env.page.loadAndScan = async (url, admit, limit) => {
      if (env.clock.time >= opensAt - 1) fireLoads.push(env.clock.time);
      return page(url, admit, limit);
    };
    const report = await run(env, { clock, clockService });
    const finalSync = calls.filter(({ now }) => now >= planned);
    expect(finalSync).toHaveLength(1);
    // Geplanter Beginn auf der Engine-Uhr (LPIS-Zeit − gemessener Offset von wenigen ms).
    expect(finalSync[0]!.deadline).toBeCloseTo(planned + engineConfig.finalSyncMeasureBudgetMs / 1000, 1);
    expect(finalSync[0]!.deadline - finalSync[0]!.now).toBeLessThan(engineConfig.finalSyncMeasureBudgetMs / 1000 - 4.9);
    expect(env.events).toContain("job.final-sync-late-wake");
    expect(fireLoads[0]! - opensAt).toBeLessThan(0.06);
    expect(report.state.phase).toBe("REGISTERED");
  });
});

describe("LB-40c-A-N6 (OR-N5, D-215): Klickantwort mit eigener Frist `click-outcome`", () => {
  /** Zeile erst ab A + 100 s anklickbar; die Klickantwort braucht `delay` Sekunden. */
  const lateClick = (delay: number) => {
    let clickedAt = Number.NaN;
    let loadsAtClick = -1;
    const env = setup({
      // Ab der Öffnung bis A + 100 s scheitern die Loads (LPIS unter Last, kein „gesperrt“, also kein NEVER_OPENED);
      // danach ist der Anmeldeknopf aktiv.
      load: (index, _url, now): Result<PageSnapshot> => now >= opensAt - 1 && now < opensAt + 100
        ? { ok: false, error: { code: "timeout", details: "domcontentloaded" } }
        : { ok: true, value: groups(index + 1, "register", now >= opensAt + 100, opensAt) },
      click: () => {
        clickedAt = env.clock.time;
        loadsAtClick = env.urls.length;
        env.clock.advance(delay);
        return { ok: true, value: groups(99, "unregister", true, opensAt, "Anmeldung erfolgreich.") };
      },
    });
    return { env, clickedAt: () => clickedAt, loadsAtClick: () => loadsAtClick };
  };

  test("Klick bei A + 100 s, Antwort nach 30 s (über die Feuerfrist A + 120 s) → REGISTERED, während des Wartens kein Request", async () => {
    const run1 = lateClick(30);
    const report = await run(run1.env);
    expect(run1.clickedAt() - opensAt).toBeGreaterThanOrEqual(100);
    expect(run1.clickedAt() + 30).toBeGreaterThan(opensAt + engineConfig.giveUpAfter);
    expect(report.state.phase).toBe("REGISTERED");
    expect(run1.env.urls.length).toBe(run1.loadsAtClick());
    expect(run1.env.logins()).toBe(1);
  });

  test("Antwort erst nach click-outcome (Klickstart + navTimeout) → UNCLEAR mit Alarm, kein weiterer Request", async () => {
    const run2 = lateClick(engineConfig.navTimeout + 5);
    const report = await run(run2.env);
    expect(report.state).toMatchObject({ phase: "UNCLEAR", clicksByGroup: { "9001": 1 } });
    expect(run2.env.codes()).toContain("job.click-outcome-unknown");
    expect(run2.env.events).toContain("gate.click-outcome-unknown");
    expect(run2.env.urls.length).toBe(run2.loadsAtClick());
    expect(run2.env.logins()).toBe(1);
  });
});

describe("LB-40c-A-N7 (PR-41 M-1, G-1, G-3): Vorbereitungs-Loads enden vor Z", () => {
  const zoneStart = opensAt - engineConfig.openingUncertainty;
  const prepEnd = zoneStart - engineConfig.tabReplaceReserve;
  const registered = (): Result<PageSnapshot> => ({ ok: true, value: groups(99, "unregister", true, opensAt) });
  /**
   * Adapter-Nachbau: protokolliert jeden Vorbereitungs-Load (Start, spätestes Ende laut Budget). `hangs` lässt einen Load
   * hängen; er endet wie im Adapter am Budget (höchstens navTimeout) mit `timeout`.
   */
  const watch = (env: ReturnType<typeof setup>, hangs: (start: number) => boolean) => {
    const prep: { start: number; end: number }[] = [];
    const fireLoads: number[] = [];
    const inner = env.page.loadAndScan;
    env.page.loadAndScan = async (url, admit, limit) => {
      const start = env.clock.time;
      if (start >= opensAt - 1) {
        fireLoads.push(start);
        return inner(url, admit, limit);
      }
      prep.push({ start, end: start + Math.min(engineConfig.navTimeout, limit.budgetMs / 1000) });
      if (!hangs(start)) return inner(url, admit, limit);
      return viaAdmission(admit, () => {
        env.urls.push(url);
        env.clock.advance(Math.min(engineConfig.navTimeout, limit.budgetMs / 1000));
        return { ok: false, error: { code: "timeout", details: "domcontentloaded" } } as Result<PageSnapshot>;
      });
    };
    return { prep, fireLoads };
  };
  const loggedOutIn = (from: number, to: number) => (index: number, url: string, now: number): Result<PageSnapshot> =>
    ({ ok: true, value: url.includes("/s1/") && now >= from && now < to ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", now >= opensAt, opensAt) });
  /** Zweiter Login endet kurz vor der Öffnung (stiller Login unter Last). */
  const slowRelogin = (env: () => ReturnType<typeof setup>) => (index: number): Result<SessionStatus> => {
    // D-303: Dauert der Re-Login bis E − 10 s länger als loginMaxDuration (Keepalive-Erholung in HOLDING, b1), ist er
    // nur sichtbar möglich; sonst (FINAL_SYNC, b2) still wie bisher.
    if (index >= 2 && opensAt - 10 - env().clock.time > engineConfig.loginMaxDuration) {
      return visibleLogin(env(), index, () => { env().clock.time = Math.max(env().clock.time, opensAt - 10); });
    }
    if (index >= 2) env().clock.time = Math.max(env().clock.time, opensAt - 10);
    return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: env().clock.now() } };
  };

  test.each([1, 2])("LB-40c-A-N8 M-1-Rest: GET %i beim Start E − 10 s hängt und endet vor Z.start − 2 s", async (hangsAt) => {
    const env = setup({ load: () => ({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }) });
    env.clock.time = opensAt - 10;
    let attempts = 0;
    const seen = watch(env, () => ++attempts === hangsAt);
    await run(env, {}, { ...spec, opensAt: exactInstant(opensAt) });
    expect(seen.prep).toHaveLength(hangsAt);
    expect(seen.prep[0]!.start).toBeCloseTo(opensAt - 10, 2);
    expect(seen.prep.at(-1)!.end).toBeLessThanOrEqual(prepEnd + 1e-9);
    expect(env.logins()).toBe(hangsAt);
  });

  test("(a) normales Raster: kein Vorbereitungs-Load nach dem ersten belegt den Tab über Z.start − 2 s hinaus", async () => {
    const env = setup({ load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }), click: registered });
    const seen = watch(env, () => false);
    const report = await run(env);
    expect(report.state.phase).toBe("REGISTERED");
    expect(seen.prep.length).toBeGreaterThan(3);
    for (const load of seen.prep.slice(1)) expect(load.end).toBeLessThanOrEqual(prepEnd + 1e-9);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] (b1) Erholung in HOLDING: Keepalive ausgeloggt, Login bis E − 10 s, Preflight-Load hängt → Ende ≤ Z.start − 2 s, erster Fire-Load pünktlich", async () => {
    let env!: ReturnType<typeof setup>;
    env = setup({ load: loggedOutIn(opensAt - 200, opensAt - timeline.finalSyncBefore), click: registered, login: slowRelogin(() => env) });
    const seen = watch(env, (start) => start >= opensAt - 15 && start < zoneStart);
    const report = await run(env);
    const hung = seen.prep.filter(({ start }) => start >= opensAt - 15);
    expect(env.logins()).toBe(2);
    expect(hung.length).toBeGreaterThan(0);
    for (const load of hung) expect(load.end).toBeLessThanOrEqual(prepEnd + 1e-9);
    expect(seen.fireLoads[0]! - opensAt).toBeLessThan(0.1);
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("(b2) FINAL_SYNC-Reload ausgeloggt, Login bis E − 10 s, Preflight-Load hängt → Ende ≤ Z.start − 2 s, erster Fire-Load pünktlich", async () => {
    let env!: ReturnType<typeof setup>;
    env = setup({ load: loggedOutIn(opensAt - timeline.finalSyncBefore, opensAt - 15), click: registered, login: slowRelogin(() => env) });
    const seen = watch(env, (start) => start >= opensAt - 15 && start < zoneStart);
    const report = await run(env);
    const hung = seen.prep.filter(({ start }) => start >= opensAt - 15);
    expect(env.logins()).toBe(2);
    expect(report.phases).toContain("FINAL_SYNC");
    expect(hung.length).toBeGreaterThan(0);
    for (const load of hung) expect(load.end).toBeLessThanOrEqual(prepEnd + 1e-9);
    expect(seen.fireLoads[0]! - opensAt).toBeLessThan(0.1);
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("G-3: Einstieg in der Feuerphase abgelehnt, obwohl die Uhr noch vor der Frist steht → trotzdem terminal (GAVE_UP laut)", async () => {
    const env = setup({ load: loggedOutIn(opensAt - 1, opensAt + 60), click: registered });
    const ensure = env.session.ensure.bind(env.session);
    let refusedAt = Number.NaN;
    const session = Object.assign(Object.create(env.session) as SessionManager, {
      ensure: async (...args: Parameters<SessionManager["ensure"]>) => {
        if (env.clock.time < opensAt - 1) return ensure(...args);
        refusedAt = env.clock.time;
        return { ok: false, error: { code: "timeout", details: "too-late:fire-deadline" } } as const;
      },
    });
    const report = await run(env, { session });
    expect(refusedAt).toBeLessThan(opensAt + engineConfig.giveUpAfter);
    expect(report.phases).toContain("FIRING");
    expect(env.events).toContain("job.too-late-for-login");
    expect(report.state.phase).toBe("GAVE_UP");
    expect(env.codes()).toContain("job.recovery-deadline");
  });

  test("G-1: Keepalive-Ergebnis nach seiner Frist verworfen → still wie unterdrückt (job.prep-late-result), keine Netzwarnung", async () => {
    let lateDone = false;
    const env = setup({
      load: (index, _url, now) => {
        // Ein Keepalive in HOLDING kommt erst nach Z.start − 2 s zurück (gestartet, gebucht, zu spät).
        if (!lateDone && now > opensAt - 300 && now < opensAt - timeline.finalSyncBefore) {
          lateDone = true;
          env.clock.time = prepEnd + 0.5;
        }
        return { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };
      },
      click: registered,
    });
    const report = await run(env);
    expect(lateDone).toBe(true);
    expect(env.events).toContain("gate.late-result");
    expect(env.events).toContain("job.prep-late-result");
    expect(env.events).not.toContain("job.network-error");
    expect(env.codes()).not.toContain("job.network-warning");
    expect(report.state.phase).toBe("REGISTERED");
  });
});

test("LB-CLK1-N1 F3: Sofortpfad übergibt eine endliche Messfrist und meldet den Rückfall", async () => {
  const env = setup({
    load: (index) => ({ ok: true, value: groups(index + 1, "register", true, null) }),
    click: () => ({ ok: true, value: groups(99, "unregister", true, null, "Testanmeldung erfolgreich.") }),
  });
  const inner = env.clockService;
  const seen: { deadline: Deadline; at: number }[] = [];
  const clockService: JobClock = {
    measure: (seconds, signal) => inner.measure(seconds, signal),
    async current(deadline) {
      seen.push({ deadline, at: env.clock.time });
      return {
        ...combineClockSamples([], []), measuredAt: env.clock.time, tripOrigin: null,
        truncated: true, fallback: "no-fallback",
      };
    },
    fireAt: (...args) => inner.fireAt(...args),
    waitPrecisely: (deadline) => inner.waitPrecisely(deadline),
  };
  const report = await run(env, { clockService });
  expect(seen).toHaveLength(1);
  expect(seen[0]?.deadline).toMatchObject({ reason: "measure" });
  expect(seen[0]!.deadline.at - seen[0]!.at).toBeCloseTo(engineConfig.finalSyncMeasureBudgetMs / 1000, 3);
  expect(env.codes()).toContain("job.clock-measure-truncated");
  expect(report.fire?.clockWarnings).toContain("local-fallback");
  expect(report.state).toMatchObject({ phase: "REGISTERED", immediate: true });
});

test("LB-TTL1: übergroße Timeline-TTL wird im Lauf gekappt und gemeldet", async () => {
  const env = setup({ load: () => ({ ok: false, error: { code: "io" } }) });
  const fields: Readonly<Record<string, unknown>>[] = [];
  await run(env, {
    timeline: { ...timeline, sessionTtl: 1801 },
    logger: { log: (event, data) => { if (event === "job.session-ttl-capped" && data) fields.push(data); } },
  });
  expect(fields).toEqual([{ job: spec.id, requested: 1801, ttl: 1800 }]);
  expect(env.codes()).toContain("job.session-ttl-capped");
});

describe("LB-TTL1: frühzeitige absolute Session-Erneuerung", () => {
  function oldSession(failEarly: boolean) {
    const logins: number[] = [];
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt, "Testanmeldung erfolgreich.") }),
      login: (index) => {
        logins.push(env.clock.time);
        if (failEarly && index === 2) return { ok: false, error: { code: "io" } };
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`,
          since: index === 1 ? opensAt - 1640 : env.clock.now() } };
      },
    });
    return { env, logins };
  }

  test("LB-TTL1: prüft das Alter am Ende des Feuerfensters und erneuert bei T−300 s", async () => {
    const { env, logins } = oldSession(false);
    const report = await run(env, {}, { ...spec, opensAt: exactInstant(opensAt) });
    expect(report.state.phase).toBe("REGISTERED");
    expect(logins).toHaveLength(2);
    expect(logins[1]).toBeCloseTo(opensAt - 300, 0);
    expect(env.events).not.toContain("job.session-renew");
    expect(env.urls.at(-1)).toContain("/s2/");
  });

  test("LB-TTL1: früher Fehler wird gemeldet und der Rückfall versucht erst in FINAL_SYNC erneut", async () => {
    const { env, logins } = oldSession(true);
    const report = await run(env, {}, { ...spec, opensAt: exactInstant(opensAt) });
    expect(report.state.phase).toBe("REGISTERED");
    expect(logins).toHaveLength(3);
    expect(logins[1]).toBeCloseTo(opensAt - 300, 0);
    expect(logins[2]).toBeCloseTo(opensAt - timeline.finalSyncBefore, 0);
    expect(env.codes()).toContain("job.early-session-renewal-failed");
  });

  test("LB-TTL1: ein erfolgreicher Keepalive nach 20 Minuten verschiebt das Ablaufende nicht", async () => {
    const since = opensAt - 1390;
    const ages: number[] = [];
    const expiries: Array<number | null | undefined> = [];
    const env = setup({
      load: (index, _url, now) => {
        if (now >= since + 1200 && now < opensAt - timeline.finalSyncBefore) {
          ages.push(now - since);
          expiries.push(env.session.absoluteExpiry?.(1800));
        }
        return { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };
      },
      login: () => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s1/`, since } }),
      click: () => ({ ok: true, value: groups(99, "unregister", true, opensAt, "Testanmeldung erfolgreich.") }),
    });
    const report = await run(env, {}, { ...spec, opensAt: exactInstant(opensAt) });
    expect(report.state.phase).toBe("REGISTERED");
    expect(ages.length).toBeGreaterThan(0);
    expect(expiries).toEqual(ages.map(() => since + 1800));
    expect(env.session.absoluteExpiry?.(1800)).toBe(since + 1800);
    expect(env.logins()).toBe(1);
  });
});

describe("OR-SESSION-E: session-suspect → planmäßige Erneuerung über die Lease; später Beleg (R2-Rest)", () => {
  const suspect: PageSnapshot = { kind: "UNEXPECTED_PAGE", pageClass: "session-suspect" };
  const registered = () => ({ ok: true as const, value: groups(99, "unregister", true, opensAt, "Testanmeldung erfolgreich.") });
  /** Erster Keepalive (nach dem Preflight) liefert `count`-mal `session-suspect`, sonst die Kursseite. */
  const suspectAt = (count: number) => (index: number, _url: string, now: number): Result<PageSnapshot> =>
    index >= 1 && index <= count && now < opensAt - timeline.finalSyncBefore
      ? { ok: true, value: suspect }
      : { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };

  test("E2: Einzelauftrag, Abbruch ohne loaderId (session-suspect) → planmäßiger Login sofort, neue Kurs-URL, REGISTERED", async () => {
    const env = setup({ load: suspectAt(1), click: registered });
    const report = await run(env);
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.logins()).toBe(2);
    expect(env.events).toContain("job.session-suspect");
    expect(env.events).toContain("session.scheduled-renewal");
    expect(env.urls).toContain(courseUrl(`${site}/kdcs/i/s2/`, "900001"));
    expect(env.codes()).toContain("job.unexpected-page");
  });

  test("E1: fremdes Schutzfenster aktiv → kein Beleg, kein Ausnahme-Login, Erneuerung verschoben, Auftrag läuft weiter", async () => {
    const env = setup({ load: suspectAt(1), click: registered });
    env.session.enterProtection("job-a", 0);
    const report = await run(env);
    expect(env.logins()).toBe(1);
    expect(env.events).toContain("job.session-suspect");
    expect(env.events).not.toContain("session.scheduled-renewal");
    expect(env.events).not.toContain("session.expired");
    expect(env.urls.every((url) => url === courseUrl(`${site}/kdcs/i/s1/`, "900001"))).toBe(true);
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("E4: zweimal session-suspect in Folge im fremden Schutzfenster → NEEDS_ATTENTION mit Alarm, kein Login", async () => {
    const env = setup({ load: suspectAt(2), click: registered });
    env.session.enterProtection("job-a", 0);
    const report = await run(env);
    expect(report.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "layout", details: "unexpected-page" } });
    expect(env.codes()).toContain("job.attention.layout");
    expect(env.logins()).toBe(1);
  });

  test("E5: Beleg der Epoche kommt erst nach der Vorbereitungsfrist an → vom SessionManager angenommen, Erholung mit demselben Beleg", async () => {
    let late = false;
    const env = setup({
      load: (index, _url, now) => {
        if (!late && index > 0 && now >= opensAt - timeline.finalSyncBefore && now < opensAt) {
          late = true;
          env.clock.advance(timeline.finalSyncBefore + 5);
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        return { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };
      },
      click: registered,
    });
    const report = await run(env);
    expect(late).toBe(true);
    expect(env.events).toContain("gate.late-result");
    expect(env.events).toContain("session.evidence-reported");
    expect(env.logins()).toBe(2);
    expect(report.state.phase).toBe("REGISTERED");
  });
});

describe("D-272 (D-271 Folgeregel): kein Ausnahme-Login bei fremdem Schutzfenster", () => {
  const registered = () => ({ ok: true as const, value: groups(99, "unregister", true, opensAt, "Testanmeldung erfolgreich.") });

  test("F1 (GP47): Klickantwort ist eine Abmeldeseite (z. B. Formularnavigation konkurriert mit dem Klick), fremdes Fenster aktiv → kein Login, session-suspect", async () => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: () => ({ ok: true, value: { kind: "LOGGED_OUT", evidence: "logout-document" } }),
    });
    env.session.enterProtection("job-a", 0);
    const report = await run(env);
    expect(env.logins()).toBe(1);
    expect(env.events).toContain("gate.evidence-deferred");
    expect(env.events).not.toContain("session.expired");
    expect(env.session.current.phase).toBe("LOGGED_IN");
    expect(report.state.phase).not.toBe("REGISTERED");
  });

  test("Keepalive sieht eine Abmeldeseite, B's Fenster ist nur angekündigt (fern) → kein Ausnahme-Login, planmäßige Erneuerung über die Lease, REGISTERED", async () => {
    let seen = false;
    const env = setup({
      load: (index, _url, now) => {
        if (!seen && index >= 1 && now < opensAt - timeline.finalSyncBefore - 60) {
          seen = true;
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        return { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) };
      },
      click: registered,
    });
    env.session.protectRenewalFrom(opensAt + 3600, "job-b");
    const report = await run(env);
    expect(seen).toBe(true);
    expect(env.events).toContain("gate.evidence-deferred");
    expect(env.events).toContain("session.scheduled-renewal");
    expect(env.logins()).toBe(2);
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("ohne fremdes Fenster bleibt der Beleg ein Beleg (Einzelauftrag, AC-11 wie N11)", async () => {
    const env = setup({
      load: (index, _url, now) => ({ ok: true, value: index === 1 ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", now >= opensAt, opensAt) }),
      click: registered,
    });
    const report = await run(env);
    expect(env.events).not.toContain("gate.evidence-deferred");
    expect(env.events).not.toContain("session.evidence-deferred");
    expect(env.logins()).toBe(2);
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("Eigenschaft: zufällige Abläufe (Load, Klick, Abbruch, Selbstnavigation) – kein Login-Start und keine Lease im aktiven fremden Schutzfenster", async () => {
    let seed = 272;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const violations: string[] = [];
    let loginsWithoutWindow = 0;
    for (let round = 0; round < 40; round++) {
      const window = pick(["active", "announced", "none", "late"] as const);
      const answers: Result<PageSnapshot>[] = [
        { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } },
        { ok: true, value: { kind: "LOGGED_OUT", evidence: "logout-document" } },
        { ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass: "session-suspect" } },
        { ok: false, error: { code: "io", details: "Page.navigate: net::ERR_ABORTED" } },
      ];
      // Beginn des fremden Fensters (aktiv ab 0, angekündigt kurz vor bzw. lange nach der Öffnung, oder keines).
      const windowAt = window === "active" ? 0 : window === "announced" ? opensAt - timeline.finalSyncBefore - 10 : window === "late" ? opensAt + 600 : Number.POSITIVE_INFINITY;
      let env: ReturnType<typeof setup> | null = null;
      env = setup({
        load: (index, _url, now) => (index > 0 && random() < 0.3 ? pick(answers) : { ok: true, value: groups(index + 1, "register", now >= opensAt, opensAt) }),
        click: () => (random() < 0.5 ? pick(answers) : registered()),
        login: (index) => {
          const current = env!;
          // Login-Start nach dem Erst-Login: weder im fremden Fenster noch mit einer Lease, die in es hineinreicht.
          if (index > 1 && current.clock.now() + engineConfig.loginMaxDuration > windowAt) violations.push(`Runde ${round} (${window}): Login ${index} bei t=${current.clock.now()}`);
          if (index > 1 && window === "none") loginsWithoutWindow += 1;
          return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: current.clock.now() } };
        },
      });
      if (window === "active") env.session.enterProtection("job-a", 0);
      if (window === "announced" || window === "late") env.session.protectRenewalFrom(windowAt, "job-a");
      await run(env);
    }
    expect(violations).toEqual([]);
    // Der Generator erreicht den Login überhaupt (ohne fremdes Fenster startet die Erholung).
    expect(loginsWithoutWindow).toBeGreaterThan(0);
  });
});

describe("OR-HOST-C I1 (D-306, LB-HOST1-N6): INTERACTIVE_REQUIRED des stillen Ports endet sofort laut", () => {
  test("I1 Erholung: Feuer-Load ausgeloggt, stiller Re-Login meldet INTERACTIVE_REQUIRED → sofort NEEDS_ATTENTION login mit Alarm, danach kein Load, kein Login", async () => {
    let interactiveAt: { time: number; loads: number } | null = null;
    let env!: ReturnType<typeof setup>;
    env = setup({
      load: (index, url, now) => ({ ok: true, value: url.includes("/s1/") && now >= opensAt ? { kind: "LOGGED_OUT", evidence: "login-document" } : groups(index + 1, "register", false, opensAt) }),
      login: (index) => {
        if (index < 2) return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: 0 } };
        // Der letzte Übergang zählt (eine vorherige Früh-Erneuerung behält die alte Session, D-098).
        interactiveAt = { time: env.clock.time, loads: env.urls.length };
        return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      },
    });
    const report = await run(env);
    expect(interactiveAt).not.toBeNull();
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(report.state.attention?.reason).toBe("login");
    expect(env.codes()).toContain("job.attention.login");
    expect(env.codes()).toContain("session.interactive-required");
    // Sofort: keine Wartezeit bis zu einer sichtbaren Frist, kein weiterer Kurs-Load, genau ein Login nach dem Übergang.
    expect(env.clock.time - interactiveAt!.time).toBeLessThan(1);
    expect(env.urls.length).toBe(interactiveAt!.loads);
  });

  test("I1 Erholung nach Klick: Antwort LOGGED_OUT, Re-Login INTERACTIVE_REQUIRED → NEEDS_ATTENTION login, Klick gezählt, keine weitere Navigation", async () => {
    let clicks = 0;
    let loadsAtInteractive = -1;
    let env!: ReturnType<typeof setup>;
    env = setup({
      load: (index) => ({ ok: true, value: groups(index + 1, "register", true, null) }),
      click: () => { clicks += 1; return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }; },
      login: (index) => {
        if (index < 2) return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: 0 } };
        if (loadsAtInteractive < 0) loadsAtInteractive = env.urls.length;
        return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      },
    });
    const report = await run(env);
    expect(clicks).toBe(1);
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(report.state.attention?.reason).toBe("login");
    expect(report.state.clicksByGroup).toEqual({ "9001": 1 });
    expect(env.urls.length).toBe(loadsAtInteractive);
  });

  test("I1 Initial-Login: Port meldet INTERACTIVE_REQUIRED → Auftrag endet sofort laut (job.session-unavailable), kein Load, ein Login", async () => {
    let logins = 0;
    const env = setup({ load: () => ({ ok: true, value: groups(1, "register", false, opensAt) }), login: () => { logins += 1; return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } }; } });
    const started = env.clock.time;
    const report = await run(env);
    expect(report.state.phase).toBe("DRAFT");
    expect(env.codes()).toContain("job.session-unavailable");
    expect(env.urls).toHaveLength(0);
    expect(logins).toBe(1);
    expect(env.clock.time - started).toBeLessThan(1);
  });
});
