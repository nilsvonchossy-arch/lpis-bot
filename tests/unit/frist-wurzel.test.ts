import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseSync } from "vite";
import type { ClockService, MeasuredSync } from "../../src/core/clock/clock-service.js";
import type { JobClock } from "../../src/core/engine/job-runner.js";
import type { RequestGate } from "../../src/core/engine/request-gate.js";
import { sharedClock } from "../../src/core/engine/scheduler.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import type { ClickTarget } from "../../src/core/lpis/model.js";
import {
  deadlineAt, earlier, expired, operationLimit, remaining, type NavigationAdmission, type PageAdapter, type Result, type SessionPort, type SessionStatus, type HttpDateSample, type NtpSample, type TimeTransport,
} from "../../src/core/ports.js";
import { course } from "../gemeinsam/gate.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";

/**
 * LB-40c-A-N5 (OR-GP18 §2, §5): Wurzelregel „Frist als Wert“. Pflichttests D1 (Typpflicht), D2 (statisch), D4 (Login
 * nach `notAfter` am SessionManager), D6 (Beitritt im Scheduler, Annahme gegen die Uhr) und die Werkzeuge des Typs.
 */

describe("Deadline: Werkzeuge (OR-GP18 §2.1)", () => {
  test("remaining/expired gegen die Uhr, earlier verkürzt nur, operationLimit nie negativ", () => {
    const a = deadlineAt(100, "fire-deadline");
    const b = deadlineAt(90, "measure");
    expect(remaining(a, 95)).toBe(5);
    expect(expired(a, 99.999)).toBe(false);
    expect(expired(a, 100)).toBe(true);
    expect(earlier(a, b)).toBe(b);
    expect(earlier(b, a)).toBe(b);
    expect(earlier(a, deadlineAt(Infinity, "caller"))).toBe(a);
    expect(operationLimit(a, 98)).toEqual({ budgetMs: 2000, reason: "fire-deadline" });
    expect(operationLimit(a, 130)).toEqual({ budgetMs: 0, reason: "fire-deadline" });
    expect(operationLimit(deadlineAt(Infinity, "caller"), 1).budgetMs).toBe(Infinity);
    expect(() => deadlineAt(Number.NaN, "caller")).toThrow(RangeError);
  });
});

/**
 * D1 Typpflicht: Ein Aufruf ohne Frist kompiliert nicht. Belegt durch `tsc --noEmit` (jede Zeile mit
 * `@ts-expect-error`, die doch kompiliert, ist selbst ein Fehler). Die Funktion läuft nie.
 */
export function typePflichtD1(session: SessionManager, page: PageAdapter, jobClock: JobClock, gate: RequestGate, admit: NavigationAdmission, target: ClickTarget): void {
  const clock = { now: () => 0, sleepUntil: async () => undefined };
  const frist = deadlineAt(1, "caller");
  // @ts-expect-error Session-Einstieg ohne Frist
  void session.ensure("job-1");
  // @ts-expect-error Session-Einstieg ohne Uhr der Frist
  void session.ensure("job-1", frist);
  void session.ensure("job-1", frist, clock);
  // @ts-expect-error Uhrmessung (Aufruferseite) ohne Frist
  void jobClock.measure();
  // @ts-expect-error PR-43 A1: Uhrmessung mit Zahl statt Frist-Wert (keine Zahl-Überladung mehr)
  void jobClock.measure(frist.at);
  void jobClock.measure(frist);
  // @ts-expect-error Beitritt im Scheduler ohne Frist
  void sharedClock(jobClock, clock).measure();
  // @ts-expect-error PR-43 A1: Beitritt im Scheduler mit Zahl statt Frist-Wert
  void sharedClock(jobClock, clock).measure(frist.at);
  // @ts-expect-error PR-43 A1: Scheduler-Beitritt ohne Uhr (die Uhr ist Pflicht, sonst keine Annahmeprüfung)
  void sharedClock(jobClock);
  // @ts-expect-error aktuelle Uhrmessung ohne Frist
  void jobClock.current();
  void jobClock.current(frist);
  // @ts-expect-error Adaptervorgang Laden ohne Frist
  void page.loadAndScan("https://lpis.fake.test/", admit);
  // @ts-expect-error Adaptervorgang Lesen ohne Frist
  void page.scan();
  // @ts-expect-error Adaptervorgang Klick ohne Frist
  void page.clickAndWait(target, admit);
  void page.loadAndScan("https://lpis.fake.test/", admit, operationLimit(frist, 0));
  // @ts-expect-error Gate-Laden ohne Frist
  void gate.load(course(), "prep");
  // @ts-expect-error Gate-Klick ohne Frist
  void gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0);
  // @ts-expect-error Gate-Lesen ohne Frist
  void gate.observe();
  void gate.load(course(), "prep", frist);
}

/**
 * PR-43 A1: Auch der Uhrdienst selbst hat keine Zahl-Überladung und keine stille unendliche Frist mehr. Belegt durch
 * `tsc --noEmit`; die Funktion läuft nie.
 */
export function typePflichtA1(service: ClockService, signal: AbortSignal): void {
  const frist = deadlineAt(1, "measure");
  // @ts-expect-error Uhrdienst-Messung ohne Frist
  void service.measure();
  // @ts-expect-error Uhrdienst-Messung mit Zahl statt Frist-Wert
  void service.measure(1);
  void service.measure(frist, signal);
  // @ts-expect-error aktuelle Messung ohne Frist (früher Standardwert „unendlich“)
  void service.current();
  // @ts-expect-error aktuelle Messung nur mit Stopp-Signal (frühere Überladung)
  void service.current(signal);
  void service.current(frist, signal);
}

/**
 * PR-43 A2: Der Uhr-Transport bekommt das Restbudget als Pflichtargument. Ein Transport ohne Budget (die frühere
 * Signatur) ist nicht mehr zuweisbar, auch nicht einer, der sich selbst ein Budget ausdenkt; nur der Beleg mit dem
 * übergebenen `limit` passt. Belegt durch `tsc --noEmit`; die Funktion läuft nie.
 */
export function typePflichtA2(sample: HttpDateSample, ntp: NtpSample): void {
  const withoutBudget: TimeTransport = {
    // @ts-expect-error Transport ohne Budget-Argument (frühere Signatur `measureHttpDate(probe)`)
    measureHttpDate: async () => ({ ok: true, value: sample }),
    // @ts-expect-error NTP-Transport ohne Budget-Argument (frühere Signatur `measureNtp(server)`)
    measureNtp: async () => ({ ok: true, value: ntp }),
  };
  const ownBudget: TimeTransport = {
    // @ts-expect-error Transport, der das übergebene Budget nicht belegt (eigenes Objekt statt `limit`)
    measureHttpDate: async () => ({ ok: true, value: { ...sample, limit: { budgetMs: 3000, reason: "measure" as const } } }),
    measureNtp: async (_server, limit) => ({ ok: true, value: { ...ntp, limit } }),
  };
  const honest: TimeTransport = {
    measureHttpDate: async (_probe, limit) => ({ ok: true, value: { ...sample, limit } }),
    measureNtp: async (_server, limit) => ({ ok: true, value: { ...ntp, limit } }),
  };
  // Ein Fehlerergebnis braucht keinen Beleg.
  const failing: TimeTransport = {
    measureHttpDate: async () => ({ ok: false, error: { code: "timeout" } }),
    measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
  };
  void [withoutBudget, ownBudget, honest, failing];
}

/** Pflichtzahl der Argumente blockierender Aufrufe im Kern (Fristargument eingeschlossen). */
const REQUIRED: Readonly<Record<string, number>> = { ensure: 3, measure: 1, current: 1, loadAndScan: 3, scan: 1, clickAndWait: 3, load: 3, submit: 3, observe: 1 };

/** D2: alle Aufrufe `x.<name>(…)` in `src/core/engine/**` mit zu wenigen Argumenten (Walker wie im Sperrtest). */
export function callsWithoutDeadline(files: readonly { readonly file: string; readonly source: string }[]): string[] {
  const missing: string[] = [];
  for (const { file, source } of files) {
    const { program, errors } = parseSync(file, source);
    expect(errors).toEqual([]);
    const walk = (node: unknown): void => {
      if (node === null || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      const value = node as { type?: string; callee?: { type?: string; property?: { name?: string } }; arguments?: unknown[]; start?: number };
      if (value.type === "CallExpression" && (value.callee?.type === "MemberExpression" || value.callee?.type === "StaticMemberExpression")) {
        const name = value.callee.property?.name ?? "";
        const required = REQUIRED[name];
        // Spread (`gate.load(...args)` mit `Parameters<…>`): die Argumentzahl sichern die Typen (D1).
        const spread = (value.arguments ?? []).some((arg) => (arg as { type?: string }).type === "SpreadElement");
        if (required !== undefined && !spread && (value.arguments?.length ?? 0) < required) {
          const line = source.slice(0, value.start ?? 0).split("\n").length;
          missing.push(`${file}:${line} ${name}(${value.arguments?.length ?? 0} < ${required})`);
        }
      }
      for (const [key, child] of Object.entries(value)) if (key !== "parent") walk(child);
    };
    walk(program);
  }
  return missing;
}

describe("D2: kein blockierender Aufruf ohne Fristargument im Kern (statisch)", () => {
  const root = "src/core/engine";
  const files = readdirSync(root).filter((name) => name.endsWith(".ts")).map((name) => ({ file: join(root, name), source: readFileSync(join(root, name), "utf8") }));

  test("src/core/engine/**: ensure, measure, current, loadAndScan, scan, clickAndWait, load, submit, observe immer mit Frist", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(callsWithoutDeadline(files)).toEqual([]);
  });

  test("Gegenprobe des Walkers: ein Aufruf ohne Frist wird gefunden", () => {
    const source = "async function f(s, g) { await s.ensure('job'); await g.load(t, 'prep'); await s.ensure('job', d, c); }";
    expect(callsWithoutDeadline([{ file: "probe.ts", source }])).toEqual(["probe.ts:1 ensure(1 < 3)", "probe.ts:1 load(2 < 3)"]);
  });
});

function loggedIn(base: string, since: number): Result<SessionStatus> {
  return { ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since } };
}

describe("F3 an der Wurzel: SessionManager.ensure(job, notAfter, clock) (OR-GP18 §2.2)", () => {
  test("(a) ab notAfter kein Einstieg und kein Login, auch nicht mit gültiger Session; laut im Protokoll", async () => {
    const clock = new JumpClock(1000, 0);
    let logins = 0;
    const events: string[] = [];
    const port: SessionPort = { check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }), silentLogin: async () => { logins += 1; return loggedIn("https://lpis.fake.test/kdcs/i/a/", clock.now()); } };
    const manager = new SessionManager(port, undefined, { log: (event) => void events.push(event) });
    const refused = await manager.ensure("job-1", deadlineAt(1000, "fire-deadline"), clock);
    expect(refused).toEqual({ ok: false, error: { code: "timeout", details: "too-late:fire-deadline" } });
    expect(logins).toBe(0);
    expect(manager.current.phase).toBe("UNKNOWN");
    expect(events).toContain("session.entry-refused");
    // Mit gültiger Session ebenso: nach der Frist gibt es keinen Einstieg mehr (auch keinen Pfad).
    expect((await manager.ensure("job-2", deadlineAt(2000, "caller"), clock)).ok).toBe(true);
    expect(await manager.ensure("job-1", deadlineAt(999, "fire-deadline"), clock)).toMatchObject({ ok: false, error: { details: "too-late:fire-deadline" } });
    expect(logins).toBe(1);
  });

  test("D4 (c): Login wird erst nach notAfter fertig → Session gilt (für andere), dieser Auftrag bekommt keinen Pfad", async () => {
    const clock = new JumpClock(1000, 0);
    const events: string[] = [];
    // D-303 (OR-HOST-B): Ein stiller Login dauert höchstens loginMaxDuration (Host-Grenze). Vorher 300 s mit Frist 1120;
    // jetzt 25 s mit Frist 1020 – dieselbe Aussage (Login endet nach notAfter von job-1, vor der Wartefrist von job-2).
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async () => {
        clock.advance(25);
        return loggedIn("https://lpis.fake.test/kdcs/i/b/", clock.now());
      },
    };
    const manager = new SessionManager(port, undefined, { log: (event) => void events.push(event) });
    const [late, open] = await Promise.all([
      manager.ensure("job-1", deadlineAt(1020, "fire-deadline"), clock),
      manager.ensure("job-2", deadlineAt(Infinity, "caller"), clock),
    ]);
    expect(late).toEqual({ ok: false, error: { code: "timeout", details: "too-late:fire-deadline" } });
    expect(open).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/b/" });
    expect(manager.current.phase).toBe("LOGGED_IN");
    expect(events).toContain("session.result-after-deadline");
  });

  test("(b) beim Warten: ein hängender (interaktiver) Login endet für diesen Auftrag an notAfter; der Login läuft weiter", async () => {
    let now = 1000;
    const clock = { now: () => now };
    let finish: ((value: Result<SessionStatus>) => void) | null = null;
    const port: SessionPort = { check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }), silentLogin: () => new Promise((resolve) => { finish = resolve; }) };
    const manager = new SessionManager(port);
    const waiting = manager.ensure("job-1", deadlineAt(1000.05, "fire-deadline"), clock);
    // Diese Prüfung betrifft einen bereits gestarteten Login, F1 prüft separat die Zeit davor.
    await Promise.resolve();
    now = 1000.1;
    expect(await waiting).toEqual({ ok: false, error: { code: "timeout", details: "too-late:fire-deadline" } });
    expect(manager.current.phase).toBe("LOGGING_IN");
    finish!(loggedIn("https://lpis.fake.test/kdcs/i/c/", now));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manager.current.phase).toBe("LOGGED_IN");
  });
});

function sync(offset: number, measuredAt: number): MeasuredSync {
  return { offset, uncertainty: 0.01, trip: 0.02, source: "web", warnings: [], measuredAt, tripOrigin: "https://lpis.fake.test" } as unknown as MeasuredSync;
}

/** Uhr mit getrennt steuerbarer Zeit und Weckern (ein Wecker kann verspätet feuern). */
function sharedHarness() {
  const time = { now: 100 };
  const sleepers: { at: number; wake: () => void }[] = [];
  const clock = { now: () => time.now, sleepUntil: (at: number) => new Promise<void>((resolve) => { sleepers.push({ at, wake: resolve }); }) };
  const pending: ((value: MeasuredSync) => void)[] = [];
  const inner: JobClock = {
    measure: () => new Promise((resolve) => { pending.push(resolve); }),
    current: () => Promise.resolve(sync(0, time.now)),
    fireAt: () => 0,
    waitPrecisely: async () => 0,
  };
  const events: string[] = [];
  const shared = sharedClock(inner, clock, { log: (event) => void events.push(event) });
  const wakeAll = () => { for (const sleeper of sleepers.splice(0)) sleeper.wake(); };
  return { shared, pending, time, wakeAll, events, sleepers };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("D6 (I1a): Beitritt im Scheduler mit eigener Frist, Annahme gegen clock.now()", () => {
  test("Beitritt mit späterer Frist, laufende Messung überzieht beide Fristen → eigene Frist greift beim Annehmen (last, truncated)", async () => {
    const h = sharedHarness();
    void h.shared.measure(deadlineAt(Infinity, "measure"));
    h.pending[0]!(sync(7.5, 100));
    await flush();
    void h.shared.measure(deadlineAt(110, "measure"));
    const joiner = h.shared.measure(deadlineAt(120, "measure"));
    h.time.now = 135;
    h.pending[1]!(sync(9.9, 135));
    expect(await joiner).toMatchObject({ offset: 7.5, truncated: true, fallback: "last" });
    expect(h.events).toContain("clock.shared-deadline");
  });

  test("Fake-Uhr springt über die frühere eigene Frist, Wecker feuert nicht rechtzeitig → Ergebnis trotzdem verworfen", async () => {
    const h = sharedHarness();
    void h.shared.measure(deadlineAt(Infinity, "measure"));
    h.pending[0]!(sync(7.5, 100));
    await flush();
    void h.shared.measure(deadlineAt(200, "measure"));
    const joiner = h.shared.measure(deadlineAt(112, "measure"));
    expect(h.sleepers.map(({ at }) => at)).toEqual([112]);
    h.time.now = 115;
    h.pending[1]!(sync(9.9, 115));
    expect(await joiner).toMatchObject({ offset: 7.5, truncated: true, fallback: "last" });
  });

  test("rechtzeitig angenommen bleibt angenommen (keine Verschlechterung)", async () => {
    const h = sharedHarness();
    void h.shared.measure(deadlineAt(Infinity, "measure"));
    h.pending[0]!(sync(7.5, 100));
    await flush();
    void h.shared.measure(deadlineAt(130, "measure"));
    const joiner = h.shared.measure(deadlineAt(120, "measure"));
    h.time.now = 118;
    h.pending[1]!(sync(9.9, 118));
    expect(await joiner).toMatchObject({ offset: 9.9 });
    expect((await joiner).truncated).toBeFalsy();
  });
});

/** D5 am Port: Restbudget aus der Frist (Aufruf mit Frist 2 s, navTimeout 60 s); der Adapter-Teil steht in playwright-page-adapter.test.ts. */
test("D5 (Gate → Port): Laden mit Frist in 2 s gibt dem Adapter 2000 ms statt navTimeout", async () => {
  const { boundGate } = await import("../gemeinsam/gate.js");
  const { viaAdmission } = await import("../gemeinsam/admission.js");
  const clock = new JumpClock(900, 0);
  const limits: number[] = [];
  const page: PageAdapter = {
    loadAndScan: (_url, admit, limit) => { limits.push(limit.budgetMs); return viaAdmission(admit, () => ({ ok: false, error: { code: "timeout", details: "domcontentloaded" } })); },
    scan: (limit) => { limits.push(limit.budgetMs); return Promise.resolve({ ok: false, error: { code: "io" } }); },
    clickAndWait: (_target, admit) => viaAdmission(admit, () => ({ ok: false, error: { code: "io" } }), "click"),
  };
  const { gate } = boundGate(page, clock, { fireAt: 1000 });
  await gate.load(course(), "prep", deadlineAt(902, "final-sync"));
  expect(limits[0]).toBeCloseTo(2000, 0);
});

describe("LB-40c-A-N8 F1: Teilnehmerfrist am Login-Port", () => {
  const loggedInUrl = "https://lpis.fake.test/kdcs/i/next/";
  test("Uhrsprung nach ensure und vor dem Port startet keinen Login; ein neuer Auftrag kann starten", async () => {
    const clock = new JumpClock(1000, 0);
    const starts: number[] = [];
    const manager = new SessionManager({
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async () => { starts.push(clock.now()); return loggedIn(loggedInUrl, clock.now()); },
    });
    const waiting = manager.ensure("short", deadlineAt(1001, "fire-deadline"), clock);
    clock.advance(2);
    expect(await waiting).toMatchObject({ ok: false, error: { details: "too-late:fire-deadline" } });
    expect(starts).toEqual([]);
    expect(manager.current.phase).toBe("LOGGED_OUT");
    expect(await manager.ensure("fresh", deadlineAt(1003, "fire-deadline"), clock)).toMatchObject({ ok: true });
    expect(starts).toEqual([1002]);
  });

  test("noch gültiger Teilnehmer erlaubt genau einen Start mit seiner Frist und monotonen Uhr", async () => {
    const clock = new JumpClock(1000, 0);
    const starts: unknown[][] = [];
    const manager = new SessionManager({
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async (...args) => { starts.push(args); return loggedIn(loggedInUrl, clock.now()); },
    });
    const early = manager.ensure("short", deadlineAt(1001, "fire-deadline"), clock);
    const laterDeadline = deadlineAt(1005, "fire-deadline");
    const later = manager.ensure("later", laterDeadline, clock);
    clock.advance(2);
    const [expired, valid] = await Promise.all([early, later]);
    expect(expired).toMatchObject({ ok: false, error: { details: "too-late:fire-deadline" } });
    expect(valid).toMatchObject({ ok: true, value: loggedInUrl });
    expect(starts).toEqual([[laterDeadline, clock]]);
  });
});
