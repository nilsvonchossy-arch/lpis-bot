/**
 * LB-HOST1-N2 (GP69 H1a/H1b, D-300): Jedes Warten auf den Login-Port endet garantiert laut an einer endlichen Frist,
 * auch wenn der Port nie zurückkehrt (Host-Fenster unbestätigt zerstört, `closed` bleibt aus). Uhr und Zeitgeber sind
 * getrennt steuerbar: Der Zeitgeber darf feuern, während die Engine-Uhr noch knapp vor der Frist steht (H1a).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { runJob, type JobSpec } from "../../src/core/engine/job-runner.js";
import { SessionManager, type LoginRequest } from "../../src/core/engine/session-manager.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { deadlineAt, type Deadline, type EngineNotice, type PageAdapter, type Result, type SessionPort, type SessionStatus, type TimeTransport } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";

const site = "https://lpis.fake.test";
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" };
const timeline = { preflightBefore: 600, keepaliveEvery: 120, finalSyncBefore: 45 };

/** Port, der beim `hangFrom`-ten Aufruf und danach nie zurückkehrt (wie ein Host mit unbestätigt zerstörtem Fenster). */
function hangingPort(clock: { now(): number }, hangFrom = 1) {
  const calls: Deadline[] = [];
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: (notAfter) => {
      calls.push(notAfter);
      if (calls.length < hangFrom) {
        return Promise.resolve<Result<SessionStatus>>({ ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${calls.length}/`, since: clock.now() } });
      }
      return new Promise<Result<SessionStatus>>(() => undefined);
    },
  };
  return { port, calls };
}

function jobEnv() {
  const clock = new JumpClock(1_000_000, 0);
  const { port, calls } = hangingPort(clock);
  const notices: EngineNotice[] = [];
  const events: string[] = [];
  const logger = { log: (event: string) => void events.push(event) };
  const sink = { report: (notice: EngineNotice) => void notices.push(notice) };
  const loads: string[] = [];
  const page: PageAdapter = {
    loadAndScan: async (url) => { loads.push(url); return { ok: false, error: { code: "io" } }; },
    scan: async () => ({ ok: false, error: { code: "io" } }),
    clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
  };
  const transport: TimeTransport = {
    measureHttpDate: async (_target, limit) => ({ ok: true, value: { limit, t0: clock.time, t1: clock.time + 0.01, server: Math.floor(clock.time) } }),
    measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
  };
  const session = new SessionManager(port, sink, logger);
  const clockService = new ClockService(clock, transport, clockProbeFor(`${site}/`), [], logger, sink);
  const codes = () => notices.flatMap((notice) => (notice.kind === "notify" ? [notice.code] : []));
  const start = (job: JobSpec) => runJob(job, { clock, page, session, clockService, sink, logger, timeline });
  return { clock, calls, events, codes, loads, session, start };
}

const settled = async <T>(pending: Promise<T>) => Promise.race([pending, new Promise<"offen">((resolve) => setImmediate(() => resolve("offen")))]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("LB-HOST1-N2 (GP69): Warten auf den Port endet laut", () => {
  test("H1a: Zeitgeber feuert, während die Engine-Uhr knapp (Bruchteil einer ms) vor der Frist steht; danach über die Frist → lauter Job-Ausgang", async () => {
    const env = jobEnv();
    const started = env.clock.time;
    const report = env.start({ ...spec, opensAt: exactInstant(1_000_000 + 900) });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.calls).toHaveLength(1);
    // D-303 (LB-HOST1-N4): Wartefrist = min(Feuerfrist, Frist des stillen Vorgangs + loginWaitGrace).
    const deadline = Math.min(env.calls[0]!.at, started + engineConfig.loginMaxDuration + engineConfig.loginWaitGrace);
    expect(Number.isFinite(deadline)).toBe(true);
    // Der erste Rückruf kommt, die Uhr steht 0,4 ms vor der Frist (Node kürzt Bruchteile ab, Uhren laufen auseinander).
    env.clock.time = deadline - 0.0004;
    await vi.advanceTimersByTimeAsync((deadline - 1_000_000) * 1000 + 5);
    expect(await settled(report)).toBe("offen");
    // Die Uhr überschreitet die Frist; ein neu gestellter Wecker beendet das Warten laut.
    env.clock.time = deadline + 0.001;
    await vi.advanceTimersByTimeAsync(5);
    const result = await settled(report);
    expect(result).not.toBe("offen");
    expect(env.events).toContain("session.wait-deadline");
    expect(env.codes()).toContain("job.session-unavailable");
    expect(env.loads).toEqual([]);
    expect(env.calls).toHaveLength(1);
  });

  test("H1b: Initial-Login ohne bekannte Öffnung (opensAt fehlt, Feuerfrist ∞), Port kehrt nie zurück → Alarm job.session-unavailable nach endlicher Frist", async () => {
    const env = jobEnv();
    const started = env.clock.time;
    const report = env.start(spec);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.calls).toHaveLength(1);
    const wait = engineConfig.loginMaxDuration + engineConfig.loginWaitGrace;
    env.clock.time = started + wait - 0.0004;
    await vi.advanceTimersByTimeAsync(wait * 1000);
    expect(await settled(report)).toBe("offen");
    env.clock.time = started + wait + 0.001;
    await vi.advanceTimersByTimeAsync(5);
    expect(await settled(report)).not.toBe("offen");
    expect(env.codes()).toContain("job.session-unavailable");
    expect(env.events).toContain("session.wait-deadline");
    expect(env.loads).toEqual([]);
    expect(env.calls).toHaveLength(1);
  });
});

describe("LB-HOST1-N2: Eigenschaft – jeder Weg endet spätestens an seiner (endlichen) Frist", () => {
  type Path = "initial-endlich" | "initial-unendlich" | "beleg" | "maschine-planmaessig" | "frueh" | "planmaessig";
  const paths: Path[] = ["initial-endlich", "initial-unendlich", "beleg", "maschine-planmaessig", "frueh", "planmaessig"];
  let seed = 20261206;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  async function scenario(path: Path, start: number, cutoff: number) {
    let now = start;
    const clock = { now: () => now, set: (value: number) => { now = value; } };
    const { port, calls } = hangingPort(clock, path.startsWith("initial") ? 1 : 2);
    const manager = new SessionManager(port);
    if (!path.startsWith("initial")) {
      const first = manager.ensure("init", deadlineAt(5000, "caller"), clock, { reason: "initial" });
      await vi.advanceTimersByTimeAsync(0);
      expect(await first).toMatchObject({ ok: true });
    }
    const evidence: LoginRequest = { reason: "logout-observed", evidence: { epoch: manager.epoch, evidence: "logout-document" } };
    let pending: Promise<unknown>;
    switch (path) {
      case "initial-endlich": pending = manager.ensure("job", deadlineAt(cutoff, "fire-deadline"), clock, { reason: "initial" }); break;
      case "initial-unendlich": pending = manager.ensure("job", deadlineAt(Infinity, "fire-deadline"), clock, { reason: "initial" }); break;
      case "beleg": manager.reportExpired(manager.epoch); pending = manager.ensure("job", deadlineAt(cutoff, "fire-deadline"), clock, evidence); break;
      case "maschine-planmaessig": manager.reportExpired(manager.epoch); pending = manager.ensure("job", deadlineAt(cutoff, "fire-deadline"), clock, { reason: "planned" }); break;
      case "frueh": pending = manager.renewEarly({ jobId: "job", opening: 7, neededUntil: 1e9, ttl: 1800, margin: 60, deadline: deadlineAt(cutoff, "session-renewal"), clock }); break;
      case "planmaessig": pending = manager.renewScheduled({ jobId: "job", kind: "final-sync", deadline: deadlineAt(cutoff, "final-sync"), clock }); break;
    }
    await vi.advanceTimersByTimeAsync(0);
    return { pending, calls, clock };
  }

  test.each(paths)("%s: 25 zufällige Lagen von Uhr und Zeitgeber, Port kehrt nie zurück", async (path) => {
    for (let trial = 0; trial < 25; trial++) {
      // Start und Frist mit Bruchteilen einer Millisekunde. Wege mit Lease brauchen loginMaxDuration + ε Platz; ihre
      // Port-Frist ist dann das Lease-Ende (Start + loginMaxDuration).
      const start = 1000 + random() * 0.001;
      const leased = path === "maschine-planmaessig" || path === "frueh" || path === "planmaessig";
      const room = engineConfig.loginMaxDuration + engineConfig.leaseBoundaryMargin;
      const cutoff = start + (leased ? room + 1 : 5) + Math.floor(random() * 20) + random() * 0.001;
      const { pending, calls, clock } = await scenario(path, start, cutoff);
      expect(calls.length, `${path}: Port gestartet`).toBeGreaterThan(0);
      const limit = calls.at(-1)!.at;
      // Frist des Wartenden: Erneuerungen enden an ihrer Port-Frist (Lease-Ende ≤ Frist); `ensure` an der Frist des
      // Auftrags; ohne bekannte Feuerfrist an der endlichen Wartefrist ab dem Einstieg (H1b).
      // D-303 (LB-HOST1-N4): `ensure` endet an min(Frist des Auftrags, Frist des stillen Vorgangs + loginWaitGrace).
      const processEnd = start + engineConfig.loginMaxDuration + engineConfig.loginWaitGrace;
      const end = path === "frueh" || path === "planmaessig" ? limit
        : path === "initial-unendlich" ? processEnd : Math.min(cutoff, processEnd);
      if (path !== "initial-unendlich") expect(end).toBeLessThanOrEqual(cutoff);
      // Zeitgeber feuert, die Uhr steht noch zufällig knapp vor der Frist.
      clock.set(end - random() * 0.0009 - 0.00001);
      await vi.advanceTimersByTimeAsync((end - start) * 1000 + 2);
      expect(await settled(pending)).toBe("offen");
      // Über die Frist: spätestens jetzt endet das Warten.
      clock.set(end + random() * 0.002 + 0.00001);
      await vi.advanceTimersByTimeAsync(3);
      expect(await settled(pending), `${path} Versuch ${trial}`).not.toBe("offen");
    }
  });
});

describe("LB-HOST1-N5 (GP71 F1, D-304): Lease-Beitritt über PortWait, Lease in jedem Ausgang abgeschlossen", () => {
  /** Session angemeldet, danach hängt jeder Port-Aufruf (Früh-Erneuerung). Uhr kann werfen. */
  async function leaseEnv() {
    let now = 1000;
    let broken = false;
    const clock = { now: () => { if (broken) throw new Error("Uhr defekt"); return now; } };
    const events: string[] = [];
    const { port, calls } = hangingPort({ now: () => now }, 2);
    const manager = new SessionManager(port, undefined, { log: (event) => void events.push(event) });
    const first = manager.ensure("init", deadlineAt(5000, "caller"), clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    expect(await first).toMatchObject({ ok: true });
    const early = (jobId: string, deadline: number) => manager.renewEarly({ jobId, opening: 7, neededUntil: 1e9, ttl: 1800, margin: 60, deadline: deadlineAt(deadline, "session-renewal"), clock });
    return { manager, calls, events, early, set: (value: number) => { now = value; }, breakClock: (value: boolean) => { broken = value; } };
  }

  test("Gegenprobe Codex: Früh-Erneuerung scheitert an der Uhr, Uhr erholt sich, erneuter Beitritt derselben Öffnung → kein Hängen, Lease frei", async () => {
    const env = await leaseEnv();
    const owner = env.early("job-a", 1100);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.calls).toHaveLength(2);
    // Uhr wirft im Wecker und bei der Prüfung nach dem Fristausgang.
    env.breakClock(true);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await settled(owner)).toMatchObject({ ok: false });
    // Uhr erholt sich; derselbe Auftrag bzw. ein anderer derselben Öffnung tritt erneut an.
    env.breakClock(false);
    env.set(1050);
    const again = env.early("job-b", 1100);
    await vi.advanceTimersByTimeAsync(0);
    // Lease ist frei: kein Beitritt zu einer stehenden Lease (die Öffnung gilt als schon erneuert → kein neuer Versuch).
    expect(await settled(again)).toBe(null);
    expect(env.calls).toHaveLength(2);
    // Eine neue Öffnung kann wieder eine Lease nehmen (nichts steht).
    const other = env.manager.renewEarly({ jobId: "job-c", opening: 8, neededUntil: 1e9, ttl: 1800, margin: 60, deadline: deadlineAt(1200, "session-renewal"), clock: { now: () => 1050 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.calls).toHaveLength(3);
    void other;
  });

  test("Beitritt mit kürzerer eigener Frist, Eigentümer hängt → Beitretender endet laut an seiner Frist, nicht erst mit der Lease", async () => {
    const env = await leaseEnv();
    const owner = env.early("job-a", 1100);
    await vi.advanceTimersByTimeAsync(0);
    env.set(1005);
    const joined = env.early("job-b", 1010.0004);
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled(joined)).toBe("offen");
    env.set(1010.0002);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await settled(joined)).toBe("offen");
    env.set(1010.001);
    await vi.advanceTimersByTimeAsync(5);
    expect(await settled(joined)).toEqual({ ok: false, error: { code: "timeout", details: "too-late:session-renewal" } });
    expect(env.events).toContain("session.wait-deadline");
    expect(await settled(owner)).toBe("offen");
    expect(env.calls).toHaveLength(2);
  });

  test("Beitritt, Uhr wirft beim Wecker des Beitretenden → deadline/clock-error laut, keine unbehandelte Ausnahme", async () => {
    const env = await leaseEnv();
    void env.early("job-a", 1100);
    await vi.advanceTimersByTimeAsync(0);
    env.set(1005);
    const joined = env.early("job-b", 1020);
    await vi.advanceTimersByTimeAsync(0);
    env.breakClock(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await settled(joined)).toEqual({ ok: false, error: { code: "unavailable", details: "clock-error" } });
  });
});
