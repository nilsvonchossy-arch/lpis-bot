/**
 * LB-34-AUDIT-N3 (OR-SESSION §4, D-260): Abnahmetests der Session-Zulassung. S1–S7 gezielt, S8 als Eigenschaftstest
 * über zufällige Abläufe. S9 (Host) steht in `session-electron.test.ts`. Der Ablauf mit dem JobRunner (S1, S4) steht
 * zusätzlich in `d098-erneuerung.test.ts`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import { SessionManager, type LoginRequest } from "../../src/core/engine/session-manager.js";
import type { CourseScan } from "../../src/core/lpis/course-page.js";
import { classifyDocument, logoutEvidence, redirectStations } from "../../src/core/lpis/session-evidence.js";
import { appSession } from "../../src/main/login-policy.js";
import { deadlineAt, type Deadline, type Result, type SessionPort, type SessionStatus } from "../../src/core/ports.js";

const site = "https://lpis.fake.test";
const base = (n: number) => `${site}/kdcs/i/s${n}/`;
const ok = (n: number, since: number): Result<SessionStatus> => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: base(n), since } });
const flush = () => new Promise((resolve) => setImmediate(resolve));
/** Ergebnis, falls schon da; sonst „läuft“ (ein gestarteter Login hängt am steuerbaren Port). */
const settled = <T>(pending: Promise<T>) => Promise.race([pending, flush().then(() => "läuft" as const)]);
const far = (at: number): Deadline => deadlineAt(at, "caller");
const evidence = (epoch: number): LoginRequest => ({ reason: "logout-observed", evidence: { epoch, evidence: "logout-document" } });

/** Steuerbarer Login-Port: jeder Aufruf wartet, bis der Test ihn beendet; ein Abbruch der Lease zählt als `close`. */
function controlledPort() {
  const calls: { notAfter: Deadline; signal: AbortSignal | undefined; finish(result: Result<SessionStatus>): void }[] = [];
  let closes = 0;
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: (notAfter, _clock, signal) => new Promise((resolve) => {
      let done = false;
      const finish = (result: Result<SessionStatus>) => {
        if (done) return;
        done = true;
        resolve(result);
      };
      signal?.addEventListener("abort", () => {
        closes += 1;
        finish({ ok: false, error: { code: "timeout", details: "login-aborted" } });
      }, { once: true });
      calls.push({ notAfter, signal, finish });
    }),
  };
  return { port, calls, closes: () => closes };
}

async function loggedInManager(start = 1000) {
  let now = start;
  const clock = { now: () => now, set: (value: number) => { now = value; } };
  const control = controlledPort();
  const events: { event: string; data?: Readonly<Record<string, unknown>> }[] = [];
  const manager = new SessionManager(control.port, undefined, { log: (event, data) => void events.push({ event, data }) });
  const first = manager.ensure("init", far(Infinity), clock, { reason: "initial" });
  await flush();
  control.calls[0]!.finish(ok(1, now));
  expect(await first).toEqual({ ok: true, value: base(1) });
  return { manager, clock, control, events };
}

const early = (clock: { now(): number }, jobId: string, cutoff: number) => ({
  jobId, opening: 7, neededUntil: 1e9, ttl: 1800, margin: 60, deadline: deadlineAt(cutoff, "session-renewal"), clock,
});

describe("LB-34-AUDIT-N3 (OR-SESSION §4): Lease, Grund, transaktionale Erneuerung", () => {
  test("S1 (R1): B's planmäßiger Login läuft (Lease frei), A geht als Sofortauftrag in FIRING → Fenster geschlossen, Ergebnis nie übernommen, Epoche gleich, A behält die alte Session", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const epoch = manager.epoch;
    const transitions = events.filter((entry) => entry.event === "session.transition").length;
    const renewing = manager.renewEarly(early(clock, "job-b", 1100));
    await flush();
    expect(control.calls).toHaveLength(2);
    expect(control.calls[1]!.signal).toBeDefined();
    clock.set(1005);
    manager.enterProtection("job-a", clock.now());
    // Der Host hat sein Fenster geschlossen (Abbruch), auch ein spätes Erfolgsergebnis ändert nichts mehr.
    expect(control.closes()).toBe(1);
    control.calls[1]!.finish(ok(2, clock.now()));
    expect(await renewing).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(manager.epoch).toBe(epoch);
    expect(manager.snapshot()).toEqual({ baseUrl: base(1), epoch });
    expect(manager.isCurrent(epoch)).toBe(true);
    expect(events.map((entry) => entry.event)).toContain("session.scheduled-renewal-aborted");
    expect(events.filter((entry) => entry.event === "session.transition")).toHaveLength(transitions);
  });

  test.each(["Ergebnis vor enterProtection", "enterProtection vor Ergebnis"])("S2: Port-Erfolg im selben Tick wie enterProtection (%s) → nie übernommen", async (order) => {
    const { manager, clock, control } = await loggedInManager();
    const epoch = manager.epoch;
    const renewing = manager.renewEarly(early(clock, "job-b", 1100));
    await flush();
    clock.set(1010);
    if (order === "Ergebnis vor enterProtection") {
      control.calls[1]!.finish(ok(2, clock.now()));
      manager.enterProtection("job-a", clock.now());
    } else {
      manager.enterProtection("job-a", clock.now());
      control.calls[1]!.finish(ok(2, clock.now()));
    }
    expect(await renewing).toMatchObject({ ok: false });
    expect(manager.snapshot()).toEqual({ baseUrl: base(1), epoch });
  });

  test("S3: Lease reichte in ein bekanntes künftiges Fenster → nicht gestartet, nichts entwertet", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const epoch = manager.epoch;
    // Fenster von A beginnt in 29 s, die Lease (loginMaxDuration = 30 s, siehe S7) reichte hinein.
    manager.protectRenewalFrom(clock.now() + 29, "job-a");
    expect(await manager.renewEarly(early(clock, "job-b", 1100))).toBeNull();
    expect(await manager.renewScheduled({ jobId: "job-b", kind: "final-sync", deadline: far(1100), clock })).toBe("deferred");
    await flush();
    expect(control.calls).toHaveLength(1);
    expect(manager.snapshot()).toEqual({ baseUrl: base(1), epoch });
    expect(events.filter((entry) => entry.event === "session.scheduled-renewal-deferred").map((entry) => entry.data?.kind)).toEqual(["early", "final-sync"]);
  });

  test("LB-HOST1 (D-294, PR-62m B-1): Lease endet genau an der fremden Grenze (boundary == start + loginMaxDuration) → abgelehnt; mit Abstand ε angenommen", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const epoch = manager.epoch;
    manager.protectRenewalFrom(clock.now() + engineConfig.loginMaxDuration, "job-a");
    expect(await manager.renewEarly(early(clock, "job-b", 1100))).toBeNull();
    await flush();
    expect(control.calls).toHaveLength(1);
    expect(manager.snapshot()).toEqual({ baseUrl: base(1), epoch });
    expect(events.filter((entry) => entry.event === "session.scheduled-renewal-deferred").map((entry) => entry.data?.kind)).toEqual(["early"]);
    // Kontrolle: mit Abstand loginMaxDuration + leaseBoundaryMargin startet die Lease.
    const later = await loggedInManager();
    later.manager.protectRenewalFrom(later.clock.now() + engineConfig.loginMaxDuration + engineConfig.leaseBoundaryMargin, "job-a");
    void later.manager.renewEarly(early(later.clock, "job-b", 1100));
    await flush();
    expect(later.control.calls).toHaveLength(2);
  });

  test("S4 (R2): B's Früh-Erneuerung scheitert (Transport) → LOGGED_IN alte Epoche; C löst während A's FINAL_SYNC neu auf → kein Login-Start", async () => {
    const { manager, clock, control } = await loggedInManager();
    const epoch = manager.epoch;
    const renewing = manager.renewEarly(early(clock, "job-b", 1100));
    await flush();
    control.calls[1]!.finish({ ok: false, error: { code: "io" } });
    expect(await renewing).toMatchObject({ ok: false, error: { code: "io" } });
    expect(manager.current).toMatchObject({ phase: "LOGGED_IN", baseUrl: base(1) });
    expect(manager.loggedOutCause).toBeNull();
    clock.set(1050);
    // A's FINAL_SYNC hat begonnen (aktive Schutzgrenze, Ankündigung wie vor N3, damit die Gegenprobe am Grund scheitert).
    manager.protectRenewalFrom(clock.now(), "job-a");
    expect(await manager.ensure("job-c", far(1200), clock)).toEqual({ ok: true, value: base(1) });
    await flush();
    expect(control.calls).toHaveLength(2);
    expect(manager.epoch).toBe(epoch);
  });

  test("S5 (D-272): Logout-Seite der aktuellen Epoche in A's FIRING, B's Fenster angekündigt → kein Login, nichts entwertet; ohne fremdes Fenster Login sofort (AC-11)", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    // A ist im Schutzfenster (aktiv seit jetzt), B's Fenster beginnt in 5 s: fremdes Fenster angekündigt.
    manager.protectRenewalFrom(clock.now(), "job-a");
    const releaseB = manager.protectRenewalFrom(clock.now() + 5, "job-b");
    const epoch = manager.epoch;
    expect(manager.foreignProtection("job-a")).toBe(true);
    expect(await manager.ensure("job-a", far(1200), clock, evidence(epoch))).toEqual({ ok: true, value: base(1) });
    expect(manager.reportEvidence({ epoch, evidence: "logout-document" }, "job-a")).toBe(false);
    await flush();
    expect(control.calls).toHaveLength(1);
    expect(manager.epoch).toBe(epoch);
    expect(manager.current).toMatchObject({ phase: "LOGGED_IN", baseUrl: base(1) });
    expect(events.map((entry) => entry.event)).toContain("session.evidence-deferred");
    // B ist fertig: nur noch A's eigenes Fenster, das zählt nicht als fremd → unveränderter AC-11-Weg.
    releaseB();
    expect(manager.foreignProtection("job-a")).toBe(false);
    const recovering = manager.ensure("job-a", far(1200), clock, evidence(epoch));
    await flush();
    expect(control.calls).toHaveLength(2);
    // D-274: auch der Login nach Beleg läuft mit Lease (Signal bis zum Host); AC-11 unverändert sofort.
    expect(control.calls[1]!.signal).toBeInstanceOf(AbortSignal);
    expect(control.calls[1]!.signal!.aborted).toBe(false);
    control.calls[1]!.finish(ok(2, clock.now()));
    expect(await recovering).toEqual({ ok: true, value: base(2) });
  });

  test("S6: Logout-Beleg einer alten Epoche → planmäßig, im Schutzfenster verschoben; der Beleg der aktuellen Epoche startet nur für den Fensterinhaber sofort (D-272)", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    // Epoche 1 abgemeldet und erneuert (s2), dann Epoche 3 abgemeldet, Erholung scheitert: LOGGED_OUT mit Beleg 3.
    // Ablauf wie im Runner vor N3 (Meldung, dann Einstieg), damit die Gegenprobe denselben Weg geht.
    manager.reportExpired(1);
    const first = manager.ensure("job-a", far(1200), clock, evidence(1));
    await flush();
    control.calls[1]!.finish(ok(2, clock.now()));
    await first;
    const current = manager.epoch;
    manager.reportExpired(current);
    const failing = manager.ensure("job-a", far(1200), clock, evidence(current));
    await flush();
    control.calls[2]!.finish({ ok: false, error: { code: "io" } });
    await failing;
    expect(manager.current.phase).toBe("LOGGED_OUT");
    manager.protectRenewalFrom(clock.now(), "job-a");
    expect(await settled(manager.ensure("job-c", far(1200), clock, evidence(1)))).toEqual({ ok: false, error: { code: "unavailable", details: "login-deferred" } });
    await flush();
    expect(control.calls).toHaveLength(3);
    expect(manager.loggedOutCause).toBe("logout-observed");
    expect(events.filter((entry) => entry.event === "session.scheduled-renewal-deferred").map((entry) => entry.data?.kind)).toEqual(["login"]);
    // D-272: auch der Beleg der aktuellen Epoche startet für einen anderen Auftrag im fremden Fenster keinen Login.
    expect(await settled(manager.ensure("job-c", far(1200), clock, evidence(current)))).toEqual({ ok: false, error: { code: "unavailable", details: "login-deferred" } });
    await flush();
    expect(control.calls).toHaveLength(3);
    // A (Inhaber des einzigen Fensters) erholt sich sofort mit dem Beleg (AC-11).
    const recovering = manager.ensure("job-a", far(1200), clock, evidence(current));
    await flush();
    expect(control.calls).toHaveLength(4);
    control.calls[3]!.finish(ok(3, clock.now()));
    expect(await recovering).toEqual({ ok: true, value: base(3) });
  });
});

describe("OR-SESSION-B: Beitritt zur Lease (joinLease)", () => {
  test("ein Beitritt verlängert die Lease nie (Ende = Start + loginMaxDuration) und ein Abbruch gilt für alle Beigetretenen", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const epoch = manager.epoch;
    const first = manager.renewEarly(early(clock, "job-b", 1100));
    await flush();
    expect(control.calls).toHaveLength(2);
    const leaseEnd = 1000 + engineConfig.loginMaxDuration;
    expect(control.calls[1]!.notAfter.at).toBe(leaseEnd);
    // Zweiter Auftrag derselben Öffnung mit späterer Frist tritt bei: kein zweiter Port-Aufruf, Frist unverändert.
    clock.set(1010);
    const joined = manager.renewEarly(early(clock, "job-c", 1500));
    await flush();
    expect(control.calls).toHaveLength(2);
    expect(control.calls[1]!.notAfter.at).toBe(leaseEnd);
    expect(events.filter((entry) => entry.event === "session.login-start").at(-1)?.data?.lease).toBe(leaseEnd);
    // Ein fremder Fensterbeginn bricht die Lease ab: beide erhalten kein Ergebnis, das Fenster ist einmal geschlossen.
    manager.enterProtection("job-a", clock.now());
    expect(control.closes()).toBe(1);
    control.calls[1]!.finish(ok(2, clock.now()));
    expect(await first).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(await joined).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(manager.snapshot()).toEqual({ baseUrl: base(1), epoch });
  });
});

describe("S7: eine Aufrufstelle des Login-Ports, kein Login-Start ohne Grund (statisch)", () => {
  const root = fileURLToPath(new URL("../../src/", import.meta.url));
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(c?ts)$/.test(name) ? [path] : [];
  });
  const code = (path: string) => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

  test("Login-Port: in der Engine genau ein Aufruf (SessionManager.login); außerhalb nur die Weiterleitung des Hosts an seinen Port", () => {
    const calls = files(root).flatMap((path) => [...code(path).matchAll(/\.silentLogin\s*\(/g)].map(() => relative(root, path)));
    expect(calls.sort()).toEqual(["core/engine/session-manager.ts", "host/engine-host.ts"]);
    const manager = code(join(root, "core/engine/session-manager.ts"));
    const login = manager.indexOf("private login(");
    const call = manager.indexOf(".silentLogin(");
    expect(login).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(login);
    expect(manager.indexOf("\n  }\n", login)).toBeGreaterThan(call);
    // Der Host leitet nur den Port weiter (EngineHost → SessionPort des Hauptprozesses), er ruft ihn nie selbst auf.
    // LB-HOST1-N8 (GP74 F2, D-308, Regel 6): Vor der Weiterleitung darf der Host nur ablehnen (sichtbares Fenster offen),
    // nie selbst einen Login starten; die Weiterleitung bleibt die einzige Stelle mit unveränderten Argumenten.
    const host = code(join(root, "host/engine-host.ts"));
    const wrapper = host.slice(host.indexOf("silentLogin: (notAfter, clock, signal) => after(Promise.resolve().then(() => {"), host.indexOf("})),", host.indexOf("silentLogin: (notAfter, clock, signal) => after(")));
    expect(wrapper.length).toBeGreaterThan(0);
    expect(wrapper.match(/\.silentLogin\(/g)).toHaveLength(1);
    expect(wrapper).toMatch(/return deps\.sessionPort\.silentLogin\(notAfter, clock, signal\);\s*$/);
    expect(wrapper).toMatch(/if \(this\.visibleLoginOpen\) \{[\s\S]*?return \{ ok: false, error: \{ code: "busy"[\s\S]*?\}\s*return deps\.sessionPort/);
  });

  test("Login-Start im Automaten nur in ensure nach der Grundprüfung; der Runner startet nie selbst, rebaseUrl übergibt keinen Grund", () => {
    const manager = code(join(root, "core/engine/session-manager.ts"));
    const requests = [...manager.matchAll(/type: "loginRequested"/g)];
    expect(requests).toHaveLength(1);
    const ensure = manager.indexOf("  ensure(");
    const reason = manager.indexOf("this.reasonFor(request)", ensure);
    expect(ensure).toBeGreaterThan(0);
    expect(reason).toBeGreaterThan(ensure);
    expect(requests[0]!.index).toBeGreaterThan(reason);
    const runner = code(join(root, "core/engine/job-runner.ts"));
    expect(runner).not.toMatch(/silentLogin|loginRequested|reportExpired/);
    const rebase = runner.slice(runner.indexOf("const rebaseUrl = async (): Promise<boolean> => {"));
    expect(rebase.length).toBeLessThan(runner.length);
    expect(rebase.slice(0, rebase.indexOf("\n  };"))).toMatch(/return resolve\(\);$/);
  });

  test("eine Größe für die Höchstdauer: loginMaxDuration = Fensterfrist des Hosts; scheduledRenewalMinBudget entfällt", () => {
    expect(appSession.hiddenTimeoutMs).toBe(engineConfig.loginMaxDuration * 1000);
    expect(Object.keys(engineConfig)).not.toContain("scheduledRenewalMinBudget");
  });

  test("dynamisch: URL-Neuauflösung ohne Grund übernimmt die Session; ohne Session und mit fremdem Fenster startet sie keinen Login", async () => {
    const { manager, clock, control } = await loggedInManager();
    expect(await manager.ensure("job-c", far(1200), clock)).toEqual({ ok: true, value: base(1) });
    manager.reportExpired(manager.epoch);
    manager.enterProtection("job-a", clock.now());
    // LB-34-AUDIT-N5: ohne Grund wird gar nicht erst eine Lease versucht (vorher `login-deferred` an der Sperre).
    expect(await manager.ensure("job-c", far(1200), clock)).toMatchObject({ ok: false, error: { details: "no-session" } });
    await flush();
    expect(control.calls).toHaveLength(1);
  });

  test("LB-34-AUDIT-N5 (GP41 F2): Neuauflösung ohne Grund und ohne jede Sperre → kein Login; tritt einem laufenden Login bei; ausdrückliches planned startet", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const lost = manager.epoch;
    manager.reportExpired(lost);
    // Erholungslogin mit Beleg scheitert: LOGGED_OUT, keine Sperre irgendwo.
    const failing = manager.ensure("job-a", far(1200), clock, evidence(lost));
    await flush();
    control.calls[1]!.finish({ ok: false, error: { code: "io" } });
    await failing;
    expect(manager.current.phase).toBe("LOGGED_OUT");
    expect(await settled(manager.ensure("job-c", far(1200), clock))).toEqual({ ok: false, error: { code: "unavailable", details: "no-session" } });
    await flush();
    expect(control.calls).toHaveLength(2);
    expect(events.filter((entry) => entry.event === "session.rebase-without-session").map((entry) => entry.data?.job)).toEqual(["job-c"]);
    // Läuft ein belegter Login, tritt die Neuauflösung ihm bei (kein zweiter Port-Aufruf) und übernimmt sein Ergebnis.
    const recovering = manager.ensure("job-a", far(1200), clock, evidence(lost));
    await flush();
    expect(control.calls).toHaveLength(3);
    const rebasing = manager.ensure("job-c", far(1200), clock);
    await flush();
    expect(control.calls).toHaveLength(3);
    control.calls[2]!.finish(ok(2, clock.now()));
    expect(await recovering).toEqual({ ok: true, value: base(2) });
    expect(await rebasing).toEqual({ ok: true, value: base(2) });
    // Der ausdrückliche Erneuerungseinstieg (`planned`) ist der einzige planmäßige Start ohne Session.
    manager.reportExpired(manager.epoch);
    const planned = manager.renewScheduled({ jobId: "job-c", kind: "retry", deadline: far(1200), clock });
    await flush();
    expect(control.calls).toHaveLength(4);
    expect(control.calls[3]!.signal).toBeDefined();
    control.calls[3]!.finish(ok(3, clock.now()));
    expect(await planned).toEqual({ ok: true, value: base(3) });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// S8: Eigenschaftstest
// ---------------------------------------------------------------------------------------------------------------

/** Deterministischer Zufall (mulberry32). */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface PortCall {
  readonly id: number;
  readonly start: number;
  readonly notAfter: number;
  readonly planned: boolean;
  readonly owner: string | null;
  readonly reason: string;
  readonly evidenceEpoch: number | null;
  readonly everLoggedIn: boolean;
  /** Beleg der aktuellen Abmeldung (Epoche der letzten angenommenen Abmeldung seit dem letzten LOGGED_IN). */
  readonly outage: number | null;
  end: number | null;
  aborted: boolean;
}

/**
 * Ein zufälliger Ablauf: 2–5 Aufträge (geplante mit angekündigtem Fenster und Früh-/Rückfall-Erneuerung, Sofortaufträge),
 * Port mit Verzögerung, Fehler, Wurf, interaktivem Ergebnis und Abbruch, Logout-Belege aktueller und alter Epochen,
 * URL-Neuauflösungen ohne Grund. Ereignisse laufen als Fortsetzungen nach zufällig vielen Mikroschritten (wie die
 * `await`-Ketten des Runners), damit Prüfung und Übernahme mit einem Fensterbeginn verzahnt werden können.
 */
async function scenario(seed: number, documents = false) {
  const random = rng(seed);
  let now = 0;
  const clock = { now: () => now };
  const queue: { at: number; seq: number; run: () => void }[] = [];
  let seq = 0;
  const at = (time: number, run: () => void) => { queue.push({ at: time, seq: seq++, run }); };
  const hops = async () => { for (let n = Math.floor(random() * 8); n > 0; n--) await Promise.resolve(); };

  const calls: PortCall[] = [];
  const bases = new Map<string, PortCall>();
  const windows: { job: string; enter: number; release: number }[] = [];
  const accepted = new Set<number>();
  const violations: string[] = [];
  let everLoggedIn = false;
  let lastStart: { reason: string; owner: string | null; evidenceEpoch: number | null; lease: number | null } | null = null;
  let phase = "UNKNOWN";
  let lastExpiredEvidenceOk = false;
  let pendingEvidence: number | null = null;
  let outage: number | null = null;
  const honorDeadline = random() < 0.7;

  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: (notAfter, _clock, signal) => {
      const start = lastStart;
      lastStart = null;
      if (start === null) violations.push(`Port ohne login-start bei ${now}`);
      const call: PortCall = {
        id: calls.length + 1, start: now, notAfter: notAfter.at, planned: signal !== undefined, owner: start?.owner ?? null,
        reason: start?.reason ?? "?", evidenceEpoch: start?.evidenceEpoch ?? null, everLoggedIn, outage, end: null, aborted: false,
      };
      calls.push(call);
      if ((start?.lease !== null) !== call.planned) violations.push(`Lease und Signal passen nicht (Aufruf ${call.id})`);
      const roll = random();
      if (roll < 0.05) {
        call.end = now;
        throw new Error("synchroner Wurf");
      }
      return new Promise((resolve) => {
        let done = false;
        const finish = (result: Result<SessionStatus>) => {
          if (done) return;
          done = true;
          call.end = now;
          resolve(result);
        };
        signal?.addEventListener("abort", () => {
          call.aborted = true;
          finish({ ok: false, error: { code: "timeout", details: "login-aborted" } });
        }, { once: true });
        const delay = random() * 45;
        const deliver = honorDeadline ? Math.min(now + delay, notAfter.at) : now + delay;
        const result: Result<SessionStatus> = deliver < now + delay ? { ok: false, error: { code: "timeout", details: "hidden-timeout" } }
          : roll < 0.65 ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: base(call.id), since: deliver } }
          : roll < 0.8 ? { ok: false, error: { code: "io" } }
          : roll < 0.88 ? { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } }
          : { ok: true, value: { kind: "LOGGED_IN", baseUrl: manager.snapshot().baseUrl ?? base(call.id), since: deliver } };
        at(deliver, () => {
          if (result.ok && result.value.kind === "LOGGED_IN") bases.set(result.value.baseUrl, call);
          finish(result);
        });
        // „Im selben Tick“ (S2 im Großen): ein fremder Sofortauftrag betritt sein Fenster genau zur Antwort des Ports,
        // nach zufällig vielen Mikroschritten, also vor, zwischen oder nach Prüfung und Übernahme.
        if (call.planned && random() < 0.5) {
          const job = `job-tick-${call.id}`;
          windows.push({ job, enter: deliver, release: deliver + 10 });
          at(deliver, () => void hops().then(() => {
            const leave = manager.enterProtection(job, now);
            at(deliver + 10, () => leave());
          }));
        }
      });
    },
  };
  const logger = {
    log: (event: string, data?: Readonly<Record<string, unknown>>) => {
      if (event === "session.login-start") {
        if (lastStart !== null) violations.push(`zwei login-start ohne Port bei ${now}`);
        lastStart = {
          reason: String(data?.reason), owner: typeof data?.job === "string" ? data.job : null,
          evidenceEpoch: typeof data?.evidenceEpoch === "number" ? data.evidenceEpoch : null, lease: typeof data?.lease === "number" ? data.lease : null,
        };
      }
      if (event === "session.login-cancelled") lastStart = null;
      if (event === "session.transition") {
        const next = String(data?.phase);
        // (d): LOGGED_IN wird nur über eine angenommene Abmeldung (expired) verlassen, nie durch einen planmäßigen Fehlschlag.
        if (phase === "LOGGED_IN" && next !== "LOGGED_IN" && !(data?.event === "expired" && lastExpiredEvidenceOk)) {
          violations.push(`(d) LOGGED_IN verlassen durch ${String(data?.event)} bei ${now}`);
        }
        if (phase === "LOGGED_IN" && data?.event === "expired") outage = pendingEvidence;
        if (next === "LOGGED_IN") {
          everLoggedIn = true;
          outage = null;
        }
        phase = next;
      }
    },
  };
  const manager = new SessionManager(port, undefined, logger);
  const quiet = (promise: Promise<unknown>) => void promise.catch(() => undefined);
  /** Beleg wie im Runner: Epoche der gelesenen Seite; angenommen nur, wenn sie die aktuelle einer Session ist. */
  const submitEvidence = (job: string, epoch: number) => {
    const fresh = manager.current.phase === "LOGGED_IN" && epoch === manager.epoch;
    if (fresh) accepted.add(epoch);
    lastExpiredEvidenceOk = fresh;
    pendingEvidence = epoch;
    quiet(manager.ensure(job, deadlineAt(now + 20 + random() * 100, "fire-deadline"), clock, evidence(epoch)));
    lastExpiredEvidenceOk = false;
    pendingEvidence = null;
  };

  /**
   * B8 (OR-SESSION-C): Antwort wie im Runner – Adapter ordnet ein (`classifyDocument`), Beleg nur über `logoutEvidence`
   * mit der Epoche der Anfrage. `documented`: Epochen, für die ein tatsächlich positives Dokument vorlag (Wahrheit des
   * Generators, unabhängig von der Einordnung).
   */
  const documented = new Set<number>();
  const respond = (job: string, epoch: number) => {
    const sessionBase = manager.snapshot().baseUrl ?? base(0);
    const roll = random();
    // B8 (OR-SESSION-D): zufällige Weiterleitungsketten; Wahrheit = LPIS weist per 3xx direkt auf einen Login-Host ab.
    const lpisHop = `${site}/kdcs/i/hop/`;
    const login = "https://bach-id.wu.ac.at/realms/wu/auth";
    const foreign = "https://example.org/x";
    const chains: { hops: { from: string; status: number; to: string }[]; positive: boolean }[] = [
      { hops: [{ from: `${sessionBase}DLVO`, status: 302, to: login }], positive: true },
      { hops: [{ from: `${sessionBase}DLVO`, status: 302, to: lpisHop }, { from: lpisHop, status: 302, to: login }], positive: true },
      { hops: [{ from: `${sessionBase}DLVO`, status: 302, to: foreign }, { from: foreign, status: 302, to: login }], positive: false },
      { hops: [{ from: `${sessionBase}DLVO`, status: 200, to: login }], positive: false },
      { hops: [{ from: login, status: 302, to: `${sessionBase}DLVO` }], positive: false },
    ];
    const chain = chains[Math.floor(random() * chains.length)]!;
    const kinds = [
      { url: `${sessionBase}DLVO?SPP=1`, scan: { kind: "NO_TABLE" } as CourseScan, positive: false },
      { url: `${site}/kdcs/info/x/Hinweis`, scan: { kind: "NO_TABLE", page: "info" } as CourseScan, positive: false },
      { url: `${site}/kdcs/i/s${900 + Math.floor(random() * 9)}/DLVO`, scan: { kind: "NO_TABLE" } as CourseScan, positive: false },
      { url: `${sessionBase}DLVO`, scan: { kind: "NO_TABLE", page: "error" } as CourseScan, status: 500, positive: false },
      { url: "https://bach-id.wu.ac.at/realms/wu/auth", scan: { kind: "NO_TABLE" } as CourseScan, positive: false },
      { url: "chrome-error://chromewebdata/", hops: chain.hops, scan: { kind: "NO_TABLE" } as CourseScan, status: null, positive: chain.positive },
      { url: `${sessionBase}DLVO`, scan: { kind: "LOGOUT_PAGE" } as CourseScan, status: null, positive: false },
      { url: `${sessionBase}DLVO`, scan: { kind: "LOGOUT_PAGE" } as CourseScan, positive: true },
    ];
    const kind = kinds[Math.floor(roll * kinds.length)]!;
    if (kind.positive) documented.add(epoch);
    const snapshot = classifyDocument({ admitted: true, url: kind.url, stations: redirectStations(kind.hops ?? [], sessionBase), status: kind.status === undefined ? 200 : kind.status, expectedBase: sessionBase, scan: kind.scan }, 1);
    const found = logoutEvidence(snapshot, epoch);
    if (found !== null) submitEvidence(job, found.epoch);
    else quiet(manager.ensure(job, deadlineAt(now + 30 + random() * 100, "fire-deadline"), clock));
  };

  quiet(manager.ensure("init", deadlineAt(1e6, "caller"), clock, { reason: "initial" }));
  const jobs = 2 + Math.floor(random() * 4);
  for (let j = 0; j < jobs; j++) {
    const job = `job-${j}`;
    const immediate = random() < 0.3;
    const enter = 20 + random() * 300;
    const release = enter + 5 + random() * 40;
    windows.push({ job, enter, release });
    if (immediate) {
      at(enter, () => void hops().then(() => {
        const leave = manager.enterProtection(job, now);
        at(release, () => leave());
      }));
    } else {
      const announce = Math.max(1, enter - 30 - random() * 200);
      at(announce, () => {
        const leaveAnnounced = manager.protectRenewalFrom(enter, job);
        at(release, () => leaveAnnounced());
      });
      at(enter, () => void hops().then(() => {
        const leave = manager.enterProtection(job, now);
        at(release, () => leave());
        if (random() < 0.5) {
          quiet(manager.renewScheduled({ jobId: job, kind: random() < 0.5 ? "final-sync" : "retry", deadline: deadlineAt(now + 60, "fire-deadline"), clock }));
        }
      }));
      for (let k = 0; k < 2; k++) {
        const when = announce + random() * Math.max(0, enter - announce);
        at(when, () => void hops().then(() => quiet(manager.renewEarly({
          jobId: job, opening: j, neededUntil: 1e9, ttl: 1800, margin: 60, deadline: deadlineAt(enter - 1, "session-renewal"), clock,
        }))));
      }
    }
    for (let k = 0; k < 2; k++) {
      at(random() * 400, () => void hops().then(() => {
        const roll = random();
        if (documents) respond(job, roll < 0.7 ? manager.epoch : Math.max(0, manager.epoch - 1 - Math.floor(random() * 3)));
        else if (roll < 0.4) submitEvidence(job, manager.epoch);
        else if (roll < 0.7) submitEvidence(job, Math.max(0, manager.epoch - 1 - Math.floor(random() * 3)));
        else quiet(manager.ensure(job, deadlineAt(now + 30 + random() * 100, "fire-deadline"), clock));
      }));
    }
  }
  at(150 + random() * 200, () => {
    if (manager.current.phase === "INTERACTIVE_REQUIRED" || manager.awaitingUserLogin) manager.userLoggedIn(base(9000 + seed), now);
  });

  let seen = manager.snapshot().baseUrl;
  for (let guard = 0; queue.length > 0 && guard < 2000; guard++) {
    queue.sort((left, right) => left.at - right.at || left.seq - right.seq);
    const time = queue[0]!.at;
    now = Math.max(now, time);
    // Alle Ereignisse desselben Zeitpunkts im selben Tick, erst danach die Mikroschritte (S2 im Großen).
    while (queue.length > 0 && queue[0]!.at <= time) queue.shift()!.run();
    for (let n = 0; n < 3; n++) await flush();
    const current = manager.snapshot().baseUrl;
    if (current !== null && current !== seen) {
      const origin = bases.get(current);
      // (b): keine Epoche aus einer abgebrochenen oder abgelaufenen Lease; planmäßig nie über einen fremden Fensterbeginn.
      if (origin?.planned === true) {
        // Frist-Teil nur planmäßig: Der Login nach Beleg darf nach der Port-Frist übernommen werden (D4, AC-11), seine
        // Lease endet erst an der fremden Grenze (D-274); Abbruch und Fensterbeginn gelten für beide.
        if (origin.aborted || origin.end === null || (origin.reason === "planned" && origin.end > origin.notAfter)) violations.push(`(b) Pfad aus Lease ${origin.id} übernommen (abgebrochen ${origin.aborted}, Ende ${origin.end}, Frist ${origin.notAfter})`);
        for (const window of windows) {
          if (window.job !== origin.owner && window.enter > origin.start && window.enter < now) violations.push(`(b) Lease ${origin.id} nach Fensterbeginn ${window.job} übernommen`);
        }
      }
    }
    seen = current;
  }

  for (const call of calls) {
    // (a): kein Login-Intervall mit Lease (planmäßig und, seit D-274, nach Beleg) schneidet ein fremdes Schutzfenster.
    if (call.planned) {
      const end = call.end ?? Number.POSITIVE_INFINITY;
      for (const window of windows) {
        if (window.job !== call.owner && call.start < window.release && window.enter < end) {
          violations.push(`(a) Lease ${call.id} [${call.start}, ${end}] schneidet ${window.job} [${window.enter}, ${window.release}]`);
        }
      }
    }
    // (c): jeder Start hat einen Grund; logout-observed nur mit Beleg der aktuellen Epoche; initial nur ohne frühere Session.
    if (!["initial", "user-visible", "logout-observed", "planned"].includes(call.reason)) violations.push(`(c) Aufruf ${call.id} ohne Grund`);
    if (call.reason === "logout-observed" && (call.evidenceEpoch === null || !accepted.has(call.evidenceEpoch) || call.evidenceEpoch !== call.outage)) {
      violations.push(`(c) Aufruf ${call.id} logout-observed mit Beleg ${call.evidenceEpoch}, aktuelle Abmeldung ${call.outage}`);
    }
    // B8: jeder logout-observed-Login geht auf ein positiv klassifiziertes Dokument der aktuellen Epoche zurück.
    if (documents && call.reason === "logout-observed" && (call.evidenceEpoch === null || !documented.has(call.evidenceEpoch))) {
      violations.push(`(B8) Aufruf ${call.id} logout-observed ohne positives Dokument der Epoche ${call.evidenceEpoch}`);
    }
    if (call.reason === "initial" && call.everLoggedIn) violations.push(`(c) Aufruf ${call.id} initial nach früherer Session`);
    // D-274 (GP48 F1): jeder Maschinen-Login außer `initial` läuft mit Lease, auch der nach Beleg; `user-visible` ohne.
    if ((call.reason === "planned" || call.reason === "logout-observed") !== call.planned) violations.push(`(c) Aufruf ${call.id}: Grund ${call.reason}, Lease ${call.planned}`);
  }
  return { violations, calls };
}

describe("S8: Eigenschaftstest über ≥ 500 zufällige Abläufe (OR-SESSION §4 a–d)", () => {
  test("kein planmäßiges Login-Intervall in einem fremden Schutzfenster, keine Übernahme aus abgebrochener/abgelaufener Lease, jeder Start mit Grund, kein LOGGED_OUT aus planmäßigem Fehlschlag", async () => {
    const failures: string[] = [];
    let planned = 0;
    let aborted = 0;
    let observed = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const { violations, calls } = await scenario(seed);
      planned += calls.filter((call) => call.planned).length;
      aborted += calls.filter((call) => call.aborted).length;
      observed += calls.filter((call) => call.reason === "logout-observed").length;
      failures.push(...violations.map((violation) => `Lauf ${seed}: ${violation}`));
    }
    expect(failures.slice(0, 20)).toEqual([]);
    // Die Abläufe erreichen die geprüften Fälle tatsächlich.
    expect(planned).toBeGreaterThan(200);
    expect(aborted).toBeGreaterThan(20);
    expect(observed).toBeGreaterThan(100);
  }, 120_000);
});

describe("B8 (OR-SESSION-C): S8 mit eingeordneten Antworten inkl. Pfadabweichungen", () => {
  test("jeder logout-observed-Login geht auf ein positiv klassifiziertes Dokument der aktuellen Epoche zurück; S8-Invarianten gelten weiter", async () => {
    const failures: string[] = [];
    let observed = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const { violations, calls } = await scenario(seed, true);
      observed += calls.filter((call) => call.reason === "logout-observed").length;
      failures.push(...violations.map((violation) => `Lauf ${seed}: ${violation}`));
    }
    expect(failures.slice(0, 20)).toEqual([]);
    expect(observed).toBeGreaterThan(50);
  }, 120_000);
});

describe("LB-34-AUDIT-N13 (D-274, GP48 F1): jeder Maschinen-Login nach Beleg nur mit Lease", () => {
  const microtasks = async (count: number) => { for (let n = 0; n < count; n++) await Promise.resolve(); };

  test("GP48-Ablauf: B nimmt den Beleg an, danach betritt A sein Fenster vor dem Port-Start → kein Login im Fenster", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const epoch = manager.epoch;
    const recovering = manager.ensure("job-b", far(1200), clock, evidence(epoch));
    // Beleg angenommen (Epoche entwertet, Login eingeplant), Port noch nicht gestartet.
    expect(manager.current.phase).toBe("LOGGING_IN");
    expect(control.calls).toHaveLength(1);
    manager.enterProtection("job-a", clock.now());
    await flush();
    expect(control.calls).toHaveLength(1);
    expect(await settled(recovering)).toMatchObject({ ok: false });
    expect(events.map((entry) => entry.event)).toEqual(expect.arrayContaining(["session.scheduled-renewal-aborted"]));
  });

  test("Fenster ohne enterProtection (nur als Sperre eingetragen, Uhr springt hinein) zwischen Annahme und Start → kein Port-Start", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const recovering = manager.ensure("job-b", far(1200), clock, evidence(manager.epoch));
    // Eine aktive Sperre, die keine Lease abbricht (Beginn hinter dem Lease-Ende wäre angekündigt; hier: Uhr springt hinein).
    manager.protectRenewalFrom(clock.now() + 1e6, "job-a");
    clock.set(clock.now() + 1e6);
    await flush();
    expect(control.calls).toHaveLength(1);
    expect(await settled(recovering)).toMatchObject({ ok: false });
    // Die Ankündigung bricht die Lease (Ende an der fremden Grenze) schon synchron ab; die Prüfung direkt vor dem Port
    // ist die zweite Sicherung.
    expect(events.some((entry) => entry.event === "session.scheduled-renewal-aborted" || entry.event === "session.login-cancelled")).toBe(true);
  });

  test("Eigenschaft: Fenstereintritt an zufälliger Mikrotask-/await-Lage zwischen Annahme und Start (bzw. kurz danach) → kein Port-Start nach dem Eintritt; ein schon gestarteter Login wird abgebrochen und nie übernommen", async () => {
    const failures: string[] = [];
    for (let delay = 0; delay <= 12; delay++) {
      const { manager, clock, control } = await loggedInManager();
      const epoch = manager.epoch;
      const recovering = manager.ensure("job-b", far(1200), clock, evidence(epoch));
      await microtasks(delay);
      const startedBefore = control.calls.length - 1;
      manager.enterProtection("job-a", clock.now());
      await flush();
      const started = control.calls.length - 1;
      if (started > startedBefore) failures.push(`Lage ${delay}: Port nach dem Fenstereintritt gestartet`);
      if (startedBefore === 1) {
        if (control.calls[1]!.signal?.aborted !== true) failures.push(`Lage ${delay}: gestarteter Login nicht abgebrochen`);
        control.calls[1]!.finish(ok(2, clock.now()));
        await flush();
      }
      await settled(recovering);
      if (manager.current.baseUrl === base(2)) failures.push(`Lage ${delay}: Ergebnis aus dem Fenster übernommen`);
    }
    expect(failures).toEqual([]);
  });
});

describe("LB-34-T1: Testnachtrag laufender Login (PR-57 H1, PR-57d H1/H2)", () => {
  /**
   * Port, dessen Login einen Abbruch zwar sieht (gezählt), aber trotzdem bis zum Ende läuft und dann das Ergebnis liefert,
   * das der Test vorgibt (ein Host, der das AbortSignal zu spät beachtet). So bleibt die abgebrochene Lease „im Auslaufen“.
   */
  async function stubbornManager(start = 1000) {
    let now = start;
    const clock = { now: () => now, set: (value: number) => { now = value; } };
    const calls: { signal: AbortSignal | undefined; finish(result: Result<SessionStatus>): void }[] = [];
    let aborts = 0;
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: (_notAfter, _clock, signal) => new Promise((resolve) => {
        signal?.addEventListener("abort", () => { aborts += 1; }, { once: true });
        calls.push({ signal, finish: resolve });
      }),
    };
    const events: { event: string; data?: Readonly<Record<string, unknown>> }[] = [];
    const manager = new SessionManager(port, undefined, { log: (event, data) => void events.push({ event, data }) });
    const first = manager.ensure("init", far(Infinity), clock, { reason: "initial" });
    await flush();
    calls[0]!.finish(ok(1, now));
    expect(await first).toEqual({ ok: true, value: base(1) });
    return { manager, clock, calls, aborts: () => aborts, events };
  }
  const reasons = (events: readonly { event: string; data?: Readonly<Record<string, unknown>> }[]) =>
    events.filter((entry) => entry.event === "session.login-start").map((entry) => entry.data?.reason);

  test("PR-57 H1 (M18): B erneuert planmäßig, A liest die Abmeldeseite der aktuellen Epoche → Lease abgebrochen, AC-11-Login startet und gelingt; die Erneuerung wird nie übernommen", async () => {
    const { manager, clock, control, events } = await loggedInManager();
    const epoch = manager.epoch;
    const renewing = manager.renewEarly(early(clock, "job-b", 1100));
    await flush();
    expect(control.calls).toHaveLength(2);
    const recovering = manager.ensure("job-a", far(1200), clock, evidence(epoch));
    // Die Abmeldung beendet die planmäßige Lease synchron (der eine versteckte Login-Platz wird frei).
    expect(control.calls[1]!.signal?.aborted).toBe(true);
    expect(control.closes()).toBe(1);
    await flush();
    expect(control.calls).toHaveLength(3);
    expect(reasons(events)).toEqual(["initial", "planned", "logout-observed"]);
    control.calls[2]!.finish(ok(3, clock.now()));
    expect(await recovering).toEqual({ ok: true, value: base(3) });
    expect(await renewing).toMatchObject({ ok: false });
    expect(manager.current.baseUrl).toBe(base(3));
  });

  test("PR-57d H1 (Q4): Login nach Beleg läuft, ein anderer Auftrag betritt sein Fenster, der Host meldet trotzdem LOGGED_IN → verworfen, Epoche unverändert", async () => {
    const { manager, clock, calls, aborts, events } = await stubbornManager();
    const recovering = manager.ensure("job-a", far(1200), clock, evidence(manager.epoch));
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal).toBeDefined();
    const epochDuringLogin = manager.epoch;
    clock.set(1005);
    manager.enterProtection("job-b", clock.now());
    expect(aborts()).toBe(1);
    // Der Host beachtet den Abbruch nicht und liefert eine neue Session: Sie darf im fremden Fenster nie gelten.
    calls[1]!.finish(ok(2, clock.now()));
    expect(await recovering).toMatchObject({ ok: false });
    expect(manager.epoch).toBe(epochDuringLogin);
    expect(manager.current.baseUrl).not.toBe(base(2));
    expect(manager.current.phase).not.toBe("LOGGED_IN");
    expect(events.map((entry) => entry.event)).toContain("session.scheduled-renewal-discarded");
  });

  test("PR-57d H2 (Q5): abgebrochene planmäßige Lease läuft noch aus, Beleg kommt → Login nach Beleg startet trotzdem (AC-11, D-274), spätes Erneuerungsergebnis wird verworfen", async () => {
    const { manager, clock, calls, aborts, events } = await stubbornManager();
    const epoch = manager.epoch;
    const renewing = manager.renewEarly(early(clock, "job-b", 1100));
    await flush();
    expect(calls).toHaveLength(2);
    // C kündigt ein Fenster an (bricht B's Lease ab) und nimmt es wieder zurück: kein fremdes Fenster mehr, B's Port läuft noch.
    const release = manager.protectRenewalFrom(clock.now() + 5, "job-c");
    expect(aborts()).toBe(1);
    release();
    await flush();
    expect(calls).toHaveLength(2);
    const recovering = manager.ensure("job-a", far(1200), clock, evidence(epoch));
    await flush();
    expect(calls).toHaveLength(3);
    expect(reasons(events)).toEqual(["initial", "planned", "logout-observed"]);
    expect(events.map((entry) => entry.event)).not.toContain("session.scheduled-renewal-deferred");
    calls[2]!.finish(ok(3, clock.now()));
    expect(await recovering).toEqual({ ok: true, value: base(3) });
    // B's spätes Ergebnis kommt aus der abgebrochenen Lease und ändert nichts.
    calls[1]!.finish(ok(2, clock.now()));
    expect(await renewing).toMatchObject({ ok: false });
    expect(manager.current.baseUrl).toBe(base(3));
  });
});
