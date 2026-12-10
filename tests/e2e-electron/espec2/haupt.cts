/**
 * LB-ESPEC2 (D-269 D1, GP45 R2, OR-SESSION-E E2/E3): eigener **Test**-Hauptprozess für Electron, nur aus der Spec
 * `tests/e2e-electron/espec2-filterabbruch.spec.ts` gestartet (Electron nur in CI, P-008). Die App (`src/main/main.cts`)
 * lädt diese Datei nie; sie wird von der Spec in einen eigenen Testbau übersetzt (`espec2/tsconfig.json`).
 *
 * Ablauf: Einzelauftrag „Jetzt anmelden“ (Fake-Szenario S23) mit dem echten `ElectronPageAdapter` in einem versteckten
 * Fenster, `SessionManager` und `runJob` aus dem Kern. Die erste Session ist abgelaufen: LPIS (Fake) antwortet auf die
 * Kurs-Anfrage mit 302 auf `https://bach-id.wu.ac.at/…`; der Kurs-Tab-Filter bricht diese Weiterleitung ab
 * (`net::ERR_BLOCKED_BY_CLIENT`). Erwartet: Abweisung erkannt (E3 `login-document` mit loaderId bzw. E2
 * `session-suspect` ohne), Erholung über einen zweiten stillen Login, REGISTERED (AC-11).
 *
 * Kurs-Tab-Filter: Der LPIS-Ursprung der App ist `https://lpis.wu.ac.at`; im Test steht der Loopback-Ursprung des
 * Fakes an seiner Stelle (⚠ Ersetzung nur hier). Für jede andere Anfrage wird die Regel der App
 * (`canLoadCourseRequest`, unverändert) ausgewertet und protokolliert; abgebrochen wird jede Nicht-Loopback-Anfrage
 * (P-001). Zusätzlich lösen die Host-Regeln außer 127.0.0.1 keinen Namen auf.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, session as electronSession } from "electron";
import type { JobWindow } from "../../../src/adapters/electron-page-adapter.js";
import type { EngineNotice, Logger, SessionPort, TimeTransport } from "../../../src/core/ports.js";

/** Ergebnis für die Spec: nur Klassen, Zähler und Ereignisnamen, keine Adressen (P-003). */
export interface Espec2Result {
  readonly error: string | null;
  readonly phase: string | null;
  readonly phases: readonly string[];
  readonly logins: number;
  readonly loginReasons: readonly string[];
  readonly evidence: readonly { readonly evidence: string; readonly accepted: boolean }[];
  readonly suspect: readonly string[];
  /** Messauftrag D-271: Ereignisse `navigation.no-loader-id` (Fehlerklasse, laufender Zähler) und Endstand. */
  readonly noLoaderId: { readonly events: readonly { readonly outcome: string; readonly error: string; readonly count: number }[]; readonly total: number };
  readonly filter: {
    readonly allowedLoopback: number;
    /** Abgebrochene Anfragen, nur Hostklasse/Typ/Methode. */
    readonly blocked: readonly { readonly hostClass: string; readonly resourceType: string; readonly method: string }[];
    /** Wie oft die unveränderte App-Regel eine Nicht-Loopback-Anfrage zugelassen hätte (erwartet 0). */
    readonly appRuleAllowed: number;
  };
  readonly notices: readonly string[];
  readonly events: Readonly<Record<string, number>>;
}

declare global {
  // Ergebnis des Testlaufs; die Spec liest es per `application.evaluate` im Hauptprozess.
  var __espec2Result: Promise<Espec2Result> | undefined;
}

// P-001: Außer 127.0.0.1 wird kein Name aufgelöst, auch nicht, falls eine Anfrage den Filter passieren würde.
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
// Frisches Profil je Lauf (keine Cookies, kein Store, P-003).
app.setPath("userData", mkdtempSync(join(tmpdir(), "platzhirsch-espec2-")));
// Kein Beenden, wenn das versteckte Fenster schließt; die Spec beendet die App.
app.on("window-all-closed", () => undefined);

const runLimitMs = 180_000;

function loopbackBase(value: string | undefined): string {
  const url = value === undefined ? null : URL.parse(value);
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" || url.search !== "" || url.username !== "") {
    throw new Error("ESPEC2_BASE muss http://127.0.0.1:<port> sein (P-001)");
  }
  return url.origin;
}

async function run(): Promise<Espec2Result> {
  const origin = loopbackBase(process.env.ESPEC2_BASE);
  const { canLoadCourseRequest } = await import("../../../src/main/login-policy.js");
  const { hostClass } = await import("../../../src/core/lpis/session-evidence.js");
  const { ElectronPageAdapter, hiddenJobWindows } = await import("../../../src/adapters/electron-page-adapter.js");
  const { EngineClock } = await import("../../../src/core/clock/engine-clock.js");
  const { ClockService } = await import("../../../src/core/clock/clock-service.js");
  const { clockProbeFor, probeUrl } = await import("../../../src/core/clock/clock-probe.js");
  const { SessionManager } = await import("../../../src/core/engine/session-manager.js");
  const { runJob } = await import("../../../src/core/engine/job-runner.js");
  const { sessionBaseOf } = await import("../../../src/core/lpis/session-path.js");

  const partition = "espec2";
  const browser = electronSession.fromPartition(partition);
  browser.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  browser.setPermissionCheckHandler(() => false);
  browser.on("will-download", (event) => event.preventDefault());
  const blocked: { hostClass: string; resourceType: string; method: string }[] = [];
  let allowedLoopback = 0;
  let appRuleAllowed = 0;
  browser.webRequest.onBeforeRequest((details, respond) => {
    if (URL.parse(details.url)?.origin === origin) {
      allowedLoopback += 1;
      respond({ cancel: false });
      return;
    }
    // Regel der App für Kurs-Tabs, unverändert ausgewertet (nur protokolliert); abgebrochen wird in jedem Fall (P-001).
    if (canLoadCourseRequest(details.url, details.method, details.resourceType)) appRuleAllowed += 1;
    blocked.push({ hostClass: hostClass(details.url, `${origin}/`), resourceType: details.resourceType, method: details.method });
    respond({ cancel: true });
  });

  const counts: Record<string, number> = {};
  const loginReasons: string[] = [];
  const evidence: { evidence: string; accepted: boolean }[] = [];
  const suspect: string[] = [];
  const noLoaderId: { outcome: string; error: string; count: number }[] = [];
  const phases: string[] = [];
  const text = (value: unknown): string => (typeof value === "string" ? value : String(value ?? ""));
  const logger: Logger = {
    log: (event, fields) => {
      counts[event] = (counts[event] ?? 0) + 1;
      if (event === "session.login-start") loginReasons.push(text(fields?.reason));
      if (event === "session.evidence-reported") evidence.push({ evidence: text(fields?.evidence), accepted: fields?.accepted === true });
      if (event === "job.session-suspect") suspect.push(text(fields?.outcome));
      if (event === "navigation.no-loader-id") {
        // Nur die Fehlerklasse (`net::ERR_…`), nie Freitext.
        const error = /^net::ERR_[A-Z_]+$/.test(text(fields?.error)) ? text(fields?.error) : "other";
        noLoaderId.push({ outcome: text(fields?.outcome), error, count: typeof fields?.count === "number" ? fields.count : -1 });
      }
    },
  };
  const notices: string[] = [];
  const sink = {
    report: (notice: EngineNotice) => {
      if (notice.kind === "notify") notices.push(`${notice.level}:${notice.code}`);
    },
  };

  const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
  let logins = 0;
  // Stiller Login über die Login-Kette des Fakes (Loopback, außerhalb des Kurs-Tabs; P-001).
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: async () => {
      logins += 1;
      const response = await fetch(`${origin}/lpis`, { redirect: "follow" });
      const sessionBase = sessionBaseOf(response.url);
      return sessionBase === null || URL.parse(sessionBase)?.origin !== origin
        ? { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } }
        : { ok: true, value: { kind: "LOGGED_IN", baseUrl: sessionBase, since: clock.now() } };
    },
  };
  const transport: TimeTransport = {
    measureHttpDate: async (target, limit) => {
      const t0 = clock.now();
      const response = await fetch(probeUrl(target), { method: target.method });
      const t1 = clock.now();
      const date = response.headers.get("date");
      return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
    },
    measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
  };
  const session = new SessionManager(port, sink, logger);
  const clockService = new ClockService(clock, transport, clockProbeFor(`${origin}/`), [], logger, sink);

  const windows: BrowserWindow[] = [];
  const { first, tabs } = hiddenJobWindows((options) => {
    const window = new BrowserWindow({ ...options, webPreferences: { ...options.webPreferences, partition } });
    windows.push(window);
    return window as unknown as JobWindow;
  });
  // Klickmodus fake: Erlaubnis immer erteilt (der Netzfilter oben lässt ohnehin nur Loopback zu).
  const permission = {
    permitter: { permitSubmit: () => ({ ok: true as const, value: undefined }), revokeSubmit: () => undefined },
    untilMonoMs: () => Number.POSITIVE_INFINITY,
  };
  const page = new ElectronPageAdapter(first, tabs, permission, logger, "fake");

  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), runLimitMs);
  let phase: string | null = null;
  let error: string | null = null;
  try {
    const report = await runJob(
      { id: "job-1", sppId: "900001", groups: ["9001", "9002"], waitlist: "firstChoice", arrivalOffset: 0.02 /* D-348 Punkt 6: ausdrücklich +20 ms */ },
      { clock, page, session, clockService, sink, logger, clickMode: "fake", stopSignal: stop.signal },
    );
    phase = report.state.phase;
    phases.push(...report.phases);
  } catch (caught) {
    error = caught instanceof Error ? caught.name : "unknown";
  } finally {
    clearTimeout(timer);
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
  }
  if (stop.signal.aborted) error ??= "run-limit";
  return {
    error, phase, phases, logins, loginReasons, evidence, suspect,
    noLoaderId: { events: noLoaderId, total: noLoaderId.at(-1)?.count ?? 0 },
    filter: { allowedLoopback, blocked, appRuleAllowed },
    notices, events: counts,
  };
}

globalThis.__espec2Result = app.whenReady().then(run).catch((caught: unknown) => ({
  error: caught instanceof Error ? `${caught.name}: setup` : "unknown", phase: null, phases: [], logins: 0, loginReasons: [],
  evidence: [], suspect: [], noLoaderId: { events: [], total: 0 }, filter: { allowedLoopback: 0, blocked: [], appRuleAllowed: 0 },
  notices: [], events: {},
}));
