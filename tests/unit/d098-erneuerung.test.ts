/**
 * LB-34-AUDIT (D-098, Pflichttests T-a bis T-f aus OR-PR-08a): frühe sessionweite Erneuerung, Rückfall in FINAL_SYNC,
 * Modus sliding. Eigene virtuelle Uhr, weil mehrere Aufträge mit verschiedenen Öffnungen in zeitlicher Reihenfolge
 * aufwachen müssen (die JumpClock springt beim ersten Schläfer für alle).
 */
import { describe, expect, test } from "vitest";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { engineConfig } from "../../src/core/config.js";
import { runJob, type JobSpec, type JobTimeline } from "../../src/core/engine/job-runner.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import type { ButtonAction, PageSnapshot } from "../../src/core/lpis/model.js";
import { exactInstant, pageOpening, type PageOpening } from "../../src/core/lpis/opening.js";
import { deadlineAt, type Clock, type EngineNotice, type PageAdapter, type Result, type SessionPort, type SessionStatus, type TimeTransport } from "../../src/core/ports.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { rowControl } from "../gemeinsam/row-control.js";

/** Virtuelle Engine-Uhr: Schläfer wachen in zeitlicher Reihenfolge auf; `drive` springt zum nächsten Wecker, sobald alles ruht. */
class VirtualClock implements Clock {
  private alarms: { at: number; wake: () => void }[] = [];
  /** LB-FLAKY2: Beobachter je virtuellem Zeitschritt (deterministische Abtastung statt Echtzeit-Intervall). */
  observe?: (time: number) => void;
  constructor(public time: number) {}
  now(): number {
    this.advance(0.0001);
    return this.time;
  }
  sleepUntil(deadline: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isFinite(deadline)) return Promise.reject(new RangeError("Invalid deadline"));
    signal?.throwIfAborted();
    if (deadline <= this.time) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const entry = {
        at: deadline,
        wake: () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        },
      };
      const cancel = () => {
        this.alarms = this.alarms.filter((alarm) => alarm !== entry);
        reject(signal?.reason);
      };
      this.alarms.push(entry);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  advance(seconds: number): void {
    this.time += seconds;
    this.observe?.(this.time);
    const due = this.alarms.filter((alarm) => alarm.at <= this.time).sort((left, right) => left.at - right.at);
    this.alarms = this.alarms.filter((alarm) => alarm.at > this.time);
    for (const alarm of due) alarm.wake();
  }
  next(): number | undefined {
    return this.alarms.length === 0 ? undefined : Math.min(...this.alarms.map((alarm) => alarm.at));
  }
}

async function drive<T>(clock: VirtualClock, work: Promise<T>, onIdle?: () => void): Promise<T> {
  let done = false;
  void work.finally(() => { done = true; }).catch(() => undefined);
  for (let idle = 0; !done;) {
    await new Promise((resolve) => setImmediate(resolve));
    if (done) break;
    const next = clock.next();
    if (next !== undefined) {
      clock.advance(Math.max(0, next - clock.time));
      idle = 0;
    } else if (onIdle && idle === 0) {
      onIdle();
      idle += 1;
    } else if (++idle > 200) {
      throw new Error("Lauf hängt ohne Wecker");
    }
  }
  return work;
}

const site = "https://lpis.fake.test";
const T = 1_000_920; // volle Minute (Seitenwert D-047)
const timeline: JobTimeline = { preflightBefore: 600, keepaliveEvery: 120, finalSyncBefore: 45 };
const specA: JobSpec = { id: "job-a", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" };
const specB: JobSpec = { id: "job-b", sppId: "900002", groups: ["9001"], waitlist: "firstChoice" };

function opening(seconds: number): PageOpening {
  const value = pageOpening(seconds);
  if (value === null) throw new RangeError("keine volle Minute");
  return value;
}
function groups(id: number, action: ButtonAction, enabled: boolean, opensAt: number | null, alert: string | null = null): PageSnapshot {
  return {
    kind: "GROUPS", snapshotId: id, opensAt: opensAt === null ? null : opening(opensAt), alert,
    rowsByLv: { "9001": { lv: "9001", free: 5, button: rowControl(action, enabled) } },
  };
}

interface Load { readonly url: string; readonly at: number }

function setup(options: {
  start: number;
  /** Öffnung laut Seite; `null` = offen ohne „ab …“ (Sofortauftrag). */
  opensFor: (url: string) => number | null;
  /** Seite offen ab (Standard: Öffnung). */
  openFrom?: (url: string) => number;
  /** Ladefehler (Netz) für diesen Aufruf? */
  failLoad?: (url: string, now: number) => boolean;
  login: (index: number, now: number, signal?: AbortSignal) => Result<SessionStatus> | Promise<Result<SessionStatus>>;
  /** Dauer je HTTP-Date-Stichprobe (Standard 0,02 s). */
  sampleDelay?: number;
  /** LB-34-AUDIT-N6: eigene Antwortseite (vom Adapter schon eingeordnet) für diesen Load, sonst Kursseite. */
  pageFor?: (url: string, now: number) => PageSnapshot | undefined;
  /** LB-34-AUDIT-N7: Ergebnis ohne Zulassung (z. B. Halt der Session-Bremse), vor jeder Navigation. */
  refuse?: (url: string, now: number) => Result<PageSnapshot> | undefined;
}) {
  const clock = new VirtualClock(options.start);
  const loads: Load[] = [];
  const clicks: number[] = [];
  const logins: number[] = [];
  const loginDeadlines: number[] = [];
  const page: PageAdapter = {
    loadAndScan: (url, admit) => {
      const refused = options.refuse?.(url, clock.time);
      return refused !== undefined ? Promise.resolve(refused) : viaAdmission(admit, () => {
      loads.push({ url, at: clock.time });
      clock.advance(0.03);
      if (options.failLoad?.(url, clock.time)) return { ok: false, error: { code: "io" } };
      const own = options.pageFor?.(url, clock.time);
      if (own !== undefined) return { ok: true, value: own };
      const opens = options.opensFor(url);
      return { ok: true, value: groups(loads.length, "register", clock.time >= (options.openFrom?.(url) ?? opens ?? 0), opens) };
    });
    },
    scan: async () => {
      const last = loads.at(-1);
      const opens = options.opensFor(last?.url ?? "");
      return { ok: true, value: groups(loads.length, "register", clock.time >= (options.openFrom?.(last?.url ?? "") ?? opens ?? 0), opens) };
    },
    clickAndWait: (target, admit) => viaAdmission(admit, () => {
      clicks.push(clock.time);
      clock.advance(0.03);
      const opens = options.opensFor(loads.at(-1)?.url ?? "");
      return { ok: true, value: groups(target.snapshotId + 1000, "unregister", true, opens, "Testanmeldung erfolgreich.") };
    }, "click"),
  };
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: async (deadline, _clock, signal) => {
      logins.push(clock.time);
      loginDeadlines.push(deadline.at);
      return options.login(logins.length, clock.time, signal);
    },
  };
  const transport: TimeTransport = {
    measureHttpDate: async (_target, limit) => {
      const t0 = clock.now();
      if (options.sampleDelay !== undefined) await clock.sleepUntil(clock.time + options.sampleDelay);
      clock.advance(0.01);
      const server = Math.floor(clock.time - 0.005);
      clock.advance(0.01);
      return { ok: true, value: { limit, t0, t1: clock.now(), server } };
    },
    measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
  };
  const notices: { notice: EngineNotice; at: number }[] = [];
  const events: { event: string; at: number; data?: Readonly<Record<string, unknown>> }[] = [];
  const sink = { report: (notice: EngineNotice) => { notices.push({ notice, at: clock.time }); } };
  const logger = { log: (event: string, data?: Readonly<Record<string, unknown>>) => { events.push({ event, at: clock.time, data }); } };
  const session = new SessionManager(port, sink, logger);
  const clockService = new ClockService(clock, transport, clockProbeFor(`${site}/`), [], logger, sink);
  const codeTimes = (code: string) => notices.flatMap(({ notice, at }) => (notice.kind === "notify" && notice.code === code ? [at] : []));
  const eventTimes = (event: string) => events.filter((entry) => entry.event === event).map((entry) => entry.at);
  const run = (spec: JobSpec, opensAt: number, extra: Partial<JobTimeline> = {}) => runJob({ ...spec, opensAt: exactInstant(opensAt) }, {
    clock, page, session, clockService, sink, logger, timeline: { ...timeline, ...extra },
  });
  const later = (at: number, spec: JobSpec, opensAt: number, extra: Partial<JobTimeline> = {}) =>
    clock.sleepUntil(at).then(() => run(spec, opensAt, extra));
  /** Sofortauftrag („Jetzt anmelden“, ohne bekannte Öffnung) ab `at`. */
  const now = (at: number, spec: JobSpec) => clock.sleepUntil(at).then(() => runJob(spec, {
    clock, page, session, clockService, sink, logger, timeline,
  }));
  return { later, now, loginDeadlines, clock, session, loads, clicks, logins, notices, events, codeTimes, eventTimes, run };
}

const base = (index: number) => `${site}/kdcs/i/s${index}/`;
const loggedIn = (since: number, index: number): Result<SessionStatus> => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: base(index), since } });

describe("LB-34-AUDIT D-098 Pflichttests (OR-PR-08a)", () => {
  test("T-a: altes Login, Keepalives in Ordnung → genau eine Erneuerung bei T−5 min, keine bei T−45 s, POST ≤ +60 ms", async () => {
    // TTL ist seit D-235 auf 1800 s gekappt; „Login bei T−61 min“ (Annahme TTL 60 min) entspricht hier einem Login,
    // dessen Alter am Ende des Feuerfensters über TTL − Marge läge: T−1640 s (wie LB-TTL1).
    const env = setup({ start: T - 920, opensFor: () => T, login: (index, now) => loggedIn(index === 1 ? T - 1640 : now, index) });
    const report = await drive(env.clock, env.run(specA, T));
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.logins).toHaveLength(2);
    expect(env.logins[1]).toBeCloseTo(T - 300, 0);
    expect(env.eventTimes("session.early-renewal")).toHaveLength(1);
    expect(env.eventTimes("job.session-renew")).toEqual([]);
    expect(env.clicks).toHaveLength(1);
    expect(env.clicks[0]! - T).toBeGreaterThanOrEqual(0);
    expect(env.clicks[0]! - T).toBeLessThanOrEqual(0.06);
    // Nach der Erneuerung nur noch die neue Kurs-URL.
    expect(env.loads.filter((load) => load.at > env.logins[1]!).every((load) => load.url.includes("/s2/"))).toBe(true);
  });

  // LB-HOST1-N7 (OR-HOST-D F1, D-307, Regel 6): Die Erneuerung meldet jetzt die eigene Warnung
  // `session.renewal-interactive-required` (statt `session.interactive-required` + Login-Fenster); Zeitpunkt, Zahl der
  // Logins und Fortsetzung unverändert.
  test("T-b: zweiter Login verlangt interaktive Anmeldung → session.renewal-interactive-required bei T−5 min, nicht in FINAL_SYNC", async () => {
    // Nils meldet sich nach dem Alarm im sichtbaren Fenster an (30 s später). LB-34-AUDIT-N3 (OR-SESSION §3.4): Der
    // Auftrag wartet dabei nicht mehr (die bestehende Session gilt weiter), die Anmeldung kommt deshalb als Wecker der
    // virtuellen Uhr ab der Antwort des Ports statt im Leerlauf.
    const env = setup({
      start: T - 920, opensFor: () => T,
      login: (index, now) => {
        if (index === 1) return loggedIn(T - 1640, 1);
        void env.clock.sleepUntil(now + 30).then(() => env.session.userLoggedIn(base(9), env.clock.time));
        return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      },
    });
    const report = await drive(env.clock, env.run(specA, T));
    const alarms = env.codeTimes("session.renewal-interactive-required");
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toBeCloseTo(T - 300, 0);
    expect(alarms[0]!).toBeLessThan(T - timeline.finalSyncBefore);
    expect(env.logins).toHaveLength(2);
    expect(env.eventTimes("job.session-renew")).toEqual([]);
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.loads.filter((load) => load.at > alarms[0]! + 30).every((load) => load.url.includes("/s9/"))).toBe(true);
  });

  test("T-c: zwei Öffnungen in derselben Session → keine Erneuerung während FINAL_SYNC/FIRING des ersten, Log, danach Rückfall in FINAL_SYNC", async () => {
    const opensB = T + 300;
    const env = setup({
      start: T - 920,
      opensFor: (url) => (url.includes(specB.sppId) ? opensB : T),
      // A bleibt 20 s in FIRING (Knopf noch gesperrt), B prüft seine frühe Erneuerung bei opensB − 300 = T.
      openFrom: (url) => (url.includes(specB.sppId) ? opensB : T + 20),
      login: (index, now) => loggedIn(index === 1 ? T - 1550 : now, index),
    });
    const [a, b] = await drive(env.clock, Promise.all([env.run(specA, T), env.run(specB, opensB)]));
    expect(a.state.phase).toBe("REGISTERED");
    expect(b.state.phase).toBe("REGISTERED");
    const deferred = env.eventTimes("session.early-renewal-deferred");
    expect(deferred).toHaveLength(1);
    expect(deferred[0]).toBeGreaterThanOrEqual(T - timeline.finalSyncBefore);
    expect(deferred[0]).toBeLessThan(T + 20);
    expect(env.eventTimes("session.early-renewal")).toEqual([]);
    // Kein Login zwischen A's FINAL_SYNC und A's Ende; der Rückfall erneuert in B's FINAL_SYNC.
    expect(env.logins).toHaveLength(2);
    expect(env.logins[1]).toBeCloseTo(opensB - timeline.finalSyncBefore, 0);
    expect(env.eventTimes("job.session-renew")).toHaveLength(1);
  });

  test("T-d: Modus sliding, Keepalives scheitern → Erneuerung erst in FINAL_SYNC (Wortlaut D-048)", async () => {
    const env = setup({
      start: T - 920, opensFor: () => T,
      failLoad: (_url, now) => now > T - 500 && now < T - timeline.finalSyncBefore,
      login: (index, now) => loggedIn(now, index),
    });
    const report = await drive(env.clock, env.run(specA, T, { sessionTtlMode: "sliding", sessionTtl: 400 }));
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.logins).toHaveLength(2);
    expect(env.logins[1]).toBeCloseTo(T - timeline.finalSyncBefore, 0);
    expect(env.eventTimes("session.early-renewal")).toEqual([]);
    expect(env.eventTimes("job.session-renew")).toHaveLength(1);
  });

  test("T-e: Modus sliding mit erfolgreichen Keepalives → keine Erneuerung (Gegenstück absolute: Erneuerung)", async () => {
    const sliding = setup({ start: T - 920, opensFor: () => T, login: (index, now) => loggedIn(now, index) });
    const slidingReport = await drive(sliding.clock, sliding.run(specA, T, { sessionTtlMode: "sliding", sessionTtl: 400 }));
    expect(slidingReport.state.phase).toBe("REGISTERED");
    expect(sliding.logins).toHaveLength(1);
    expect(sliding.eventTimes("session.early-renewal")).toEqual([]);
    expect(sliding.eventTimes("job.session-renew")).toEqual([]);

    const absolute = setup({ start: T - 920, opensFor: () => T, login: (index, now) => loggedIn(now, index) });
    const absoluteReport = await drive(absolute.clock, absolute.run(specA, T, { sessionTtlMode: "absolute", sessionTtl: 400 }));
    expect(absoluteReport.state.phase).toBe("REGISTERED");
    expect(absolute.logins.length).toBeGreaterThan(1);
  });

  test("T-f: nach der Erneuerung prüfen alle Aufträge der Session neu, mit neu aufgelöster URL (vor ihrem FINAL_SYNC)", async () => {
    const opensB = T + 60;
    const env = setup({
      start: T - 920,
      opensFor: (url) => (url.includes(specB.sppId) ? opensB : T),
      login: (index, now) => loggedIn(index === 1 ? T - 1640 : now, index),
    });
    // GP38 F2: mit dem Standard-Vorlauf FINAL_SYNC (engineConfig.finalSyncBefore = 75 s).
    const finalSyncBefore = engineConfig.finalSyncBefore;
    const [a, b] = await drive(env.clock, Promise.all([env.run(specA, T, { finalSyncBefore }), env.run(specB, opensB, { finalSyncBefore })]));
    expect(a.state.phase).toBe("REGISTERED");
    expect(b.state.phase).toBe("REGISTERED");
    expect(env.logins).toHaveLength(2);
    const renewedAt = env.logins[1]!;
    expect(renewedAt).toBeCloseTo(T - 300, 0);
    // B war vorher schon in HOLDING (Preflight bei opensB − 600) und hat dort die alte URL geladen.
    expect(env.loads.some((load) => load.url.includes(specB.sppId) && load.url.includes("/s1/") && load.at < renewedAt)).toBe(true);
    // Danach: nur noch neue URLs, und jeder Auftrag hat vor seinem FINAL_SYNC eine geprüfte Seite mit neuer URL geladen.
    const after = env.loads.filter((load) => load.at > renewedAt);
    expect(after.every((load) => load.url.includes("/s2/"))).toBe(true);
    for (const [spec, opens] of [[specA, T], [specB, opensB]] as const) {
      expect(after.some((load) => load.url.includes(spec.sppId) && load.at < opens - finalSyncBefore)).toBe(true);
    }
    expect(env.eventTimes("job.session-changed").length).toBeGreaterThanOrEqual(1);
  });

  test("T-c2 (GP38 F1): B erreicht in FINAL_SYNC die Altersgrenze, während A in FIRING ist → keine Erneuerung, Epoche und Logins unverändert bis A fertig", async () => {
    const opensB = T + 60;
    const env = setup({
      start: T - 920,
      opensFor: (url) => (url.includes(specB.sppId) ? opensB : T),
      // A bleibt bis T+25 in FIRING (Knopf gesperrt); B's FINAL_SYNC liegt bei T+15.
      openFrom: (url) => (url.includes(specB.sppId) ? opensB : T + 25),
      // Keepalives beider Aufträge scheitern: keine bestätigte Aktivität seit dem Login.
      failLoad: (_url, now) => now > T - 500 && now < T - timeline.finalSyncBefore,
      login: (index, now) => loggedIn(now, index),
    });
    const epochs: { at: number; epoch: number }[] = [];
    const watch = setInterval(() => epochs.push({ at: env.clock.time, epoch: env.session.epoch }), 0);
    try {
      // B im Modus sliding mit kurzer TTL: in FINAL_SYNC ist die letzte Aktivität älter als TTL − Marge (Punkt 4/5).
      const [a, b] = await drive(env.clock, Promise.all([
        env.run(specA, T),
        env.run(specB, opensB, { sessionTtlMode: "sliding", sessionTtl: 400 }),
      ]));
      expect(a.state.phase).toBe("REGISTERED");
      expect(b.state.phase).toBe("REGISTERED");
    } finally {
      clearInterval(watch);
    }
    const deferred = env.eventTimes("session.scheduled-renewal-deferred");
    expect(deferred).toHaveLength(1);
    expect(deferred[0]).toBeCloseTo(opensB - timeline.finalSyncBefore, 0);
    expect(env.eventTimes("job.session-renew-deferred")).toHaveLength(1);
    // Der fällige Rückfall wird protokolliert (job.session-renew), aber nicht gestartet.
    expect(env.eventTimes("session.scheduled-renewal")).toEqual([]);
    expect(env.logins).toHaveLength(1);
    expect(env.events.filter((entry) => entry.event === "session.transition" && entry.data?.event === "expired")).toEqual([]);
    expect(new Set(epochs.filter((entry) => entry.at > T - 600).map((entry) => entry.epoch)).size).toBe(1);
    expect(env.eventTimes("job.session-changed")).toEqual([]);
  });

  test("T-c3 (GP39 R1): B's Altersrückfall ≈ 8 s vor A's FINAL_SYNC (A-Sperre registriert, noch in der Zukunft) → Budget < 30 s, verschoben, kein Login", async () => {
    const opensA = T + 60;
    const env = setup({
      start: T - 920,
      opensFor: (url) => (url.includes(specA.sppId) ? opensA : T),
      login: async (index, now) => {
        if (index === 1) return loggedIn(now, 1);
        await env.clock.sleepUntil(now + 5); // erfolgreich, aber erst nach Beginn von A's FINAL_SYNC
        return loggedIn(env.clock.time, index);
      },
    });
    // A: FINAL_SYNC bei T−34 (Sperre ab HOLDING registriert). B: TTL 400, tritt so spät in HOLDING ein, dass seine
    // Früh-Erneuerung verfallen ist; Altersrückfall in FINAL_SYNC bei ≈ T−42. Ohne Mindestbudget liefe B's Login
    // (5 s) noch vor A's Grenze durch und wechselte die Epoche unmittelbar vor A's FINAL_SYNC.
    const [a, b] = await drive(env.clock, Promise.all([
      env.run(specA, opensA, { finalSyncBefore: 94 }),
      env.later(T - 46.5, specB, T, { sessionTtl: 400 }),
    ]));
    expect(a.state.phase).toBe("REGISTERED");
    expect(b.state.phase).toBe("REGISTERED");
    expect(env.logins).toHaveLength(1);
    expect(env.events.filter((entry) => entry.event === "session.scheduled-renewal-deferred").map((entry) => entry.data?.kind)).toContain("final-sync");
    expect(env.events.filter((entry) => entry.event === "session.transition" && entry.data?.event === "expired")).toEqual([]);
  });

  test("T-c4 (GP39 R1): zugelassener Rückfall-Login bekommt A's Schutzgrenze als Frist; verzögertes Erfolgsergebnis danach wird verworfen", async () => {
    const opensA = T + 60;
    // OR-SESSION-B Auflage T-c4 (a): Ende des Host-Logins von B (Abbruch = Fenster geschlossen) aufzeichnen.
    let closedAt: number | null = null;
    let endedAt: number | null = null;
    const env = setup({
      start: T - 920,
      opensFor: (url) => (url.includes(specA.sppId) ? opensA : T),
      login: async (index, now, signal) => {
        if (index !== 2) return loggedIn(now, index);
        // B's Login: Ergebnis erst nach T−15 (A's FINAL_SYNC), außer der Host schließt das Fenster beim Abbruch.
        return new Promise<Result<SessionStatus>>((resolve) => {
          let done = false;
          const finish = (result: Result<SessionStatus>) => {
            if (done) return;
            done = true;
            endedAt = env.clock.time;
            resolve(result);
          };
          signal?.addEventListener("abort", () => {
            closedAt = env.clock.time;
            finish({ ok: false, error: { code: "timeout", details: "login-aborted" } });
          }, { once: true });
          void env.clock.sleepUntil(now + 40).then(() => finish(loggedIn(env.clock.time, index)));
        });
      },
    });
    const epochs: { at: number; epoch: number }[] = [];
    const watch = setInterval(() => epochs.push({ at: env.clock.time, epoch: env.session.epoch }), 0);
    let a: Awaited<ReturnType<typeof env.run>>;
    let b: Awaited<ReturnType<typeof env.run>>;
    try {
      [a, b] = await drive(env.clock, Promise.all([
        env.run(specA, opensA, { finalSyncBefore: 70 }),
        // B tritt nach Ablauf seiner Früh-Erneuerungsfrist (T−47) in HOLDING ein; FINAL_SYNC bei T−45 (Budget ≈ 35 s).
        env.later(T - 50, specB, T, { sessionTtl: 400 }),
      ]));
    } finally {
      clearInterval(watch);
    }
    const boundary = opensA - 70;
    // (a) B's Login-Intervall endet spätestens an A's Grenze: Abbruch ≤ Grenze, Host-Fenster geschlossen. Die Grenze
    // ist A's Eintritt in FINAL_SYNC auf der Engine-Uhr (Öffnung − Vorlauf − Uhr-Offset von wenigen Millisekunden).
    const entered = env.eventTimes("session.scheduled-renewal-aborted")[0]!;
    expect(closedAt).not.toBeNull();
    expect(endedAt).toBe(closedAt);
    expect(closedAt!).toBeLessThanOrEqual(boundary + 0.01);
    expect(closedAt!).toBeLessThanOrEqual(entered);
    // (b) keine neue Epoche übernommen: von B's Login-Start bis zum Ende dieselbe Epoche, kein Übergang.
    expect(new Set(epochs.filter((entry) => entry.at >= env.logins[1]!).map((entry) => entry.epoch)).size).toBe(1);
    expect(env.eventTimes("session.transition").filter((at) => at >= env.logins[1]!)).toEqual([]);
    expect(a.state.phase).toBe("REGISTERED");
    expect(env.events.filter((entry) => entry.event === "session.scheduled-renewal").map((entry) => entry.data?.kind)).toEqual(["final-sync"]);
    expect(env.logins[1]).toBeCloseTo(T - 45, 0);
    // Grenze auf der Engine-Uhr (Öffnung − Vorlauf − Uhr-Offset von wenigen Millisekunden).
    expect(env.loginDeadlines[1]!).toBeLessThanOrEqual(boundary + 0.01);
    expect(env.loginDeadlines[1]!).toBeLessThan(T + 120);
    // Das neue Ergebnis (Pfad s2) wird nie angenommen, kein Load darauf.
    expect(env.loads.some((load) => load.url.includes("/s2/"))).toBe(false);
    // LB-34-AUDIT-N3 (OR-SESSION §3.3/§3.4, Regel-6-Meldung): A's Fensterbeginn bricht B's Lease ab; der Login ist
    // transaktional, B behält die bestehende Session (vorher: B ohne Session, nicht REGISTERED).
    const aborted = env.events.filter((entry) => entry.event === "session.scheduled-renewal-aborted");
    expect(aborted.map((entry) => entry.data?.cause)).toEqual(["protection-entered"]);
    expect(aborted[0]!.at).toBeCloseTo(boundary, 0);
    expect(env.events.filter((entry) => entry.event === "session.transition" && entry.data?.event === "expired")).toEqual([]);
    expect(b.state.phase).toBe("REGISTERED");
  });

  test("T-c5 (GP39 R2): Früh-Erneuerung scheitert (Transport), B's Wiederholung fiele in A's FINAL_SYNC → verschoben, kein Login durch B; A meldet sich selbst an", async () => {
    const opensB = T + 60;
    const env = setup({
      start: T - 920,
      opensFor: (url) => (url.includes(specB.sppId) ? opensB : T),
      openFrom: (url) => (url.includes(specB.sppId) ? opensB : T + 25),
      sampleDelay: 0.2, // A misst in FINAL_SYNC ≈ 2,5 s, bevor es lädt
      login: (index, now) => (index === 2 ? { ok: false, error: { code: "io" } } : loggedIn(now, index)),
    });
    const [, b] = await drive(env.clock, Promise.all([
      // A: keine Keepalives zwischen Preflight und FINAL_SYNC (sieht den Ausfall erst in FINAL_SYNC).
      env.run(specA, T, { keepaliveEvery: 600 }),
      // B: TTL 400 → Früh-Erneuerung bei opensB − 300 = T−240 (scheitert); FINAL_SYNC bei T−44, A ist seit T−45 geschützt.
      env.run(specB, opensB, { sessionTtl: 400, finalSyncBefore: 104 }),
    ]));
    const deferred = env.events.filter((entry) => entry.event === "session.scheduled-renewal-deferred");
    // LB-34-AUDIT-N3 (OR-SESSION §3.4, Regel-6-Meldung): Die gescheiterte Früh-Erneuerung lässt die Session bestehen;
    // B's Session ist in FINAL_SYNC alt (Altersrückfall `final-sync` statt Wiederholung `retry` nach LOGGED_OUT).
    expect(deferred.map((entry) => entry.data?.kind)).toEqual(["final-sync"]);
    expect(deferred[0]!.at).toBeCloseTo(T - 44, 0);
    expect(env.logins[1]).toBeCloseTo(T - 240, 0);
    // Kein Login durch B im Schutzfenster von A, keine Entwertung: A behält seine Session und muss sich nicht selbst
    // anmelden (vorher: dritter Login aus A's FINAL_SYNC nach dem Sessionverlust, B nicht REGISTERED).
    expect(env.logins).toHaveLength(2);
    // OR-SESSION-B Auflage T-c5: in A's Schutzfenster (ab FINAL_SYNC T−45 bis Ende) startet kein Login von B – weder
    // am Port noch als Login-Start der Engine.
    const protectedFrom = T - 45;
    expect(env.logins.filter((at) => at >= protectedFrom)).toEqual([]);
    expect(env.events.filter((entry) => entry.event === "session.login-start" && entry.at >= protectedFrom)).toEqual([]);
    expect(env.events.filter((entry) => entry.event === "session.transition" && entry.data?.event === "expired")).toEqual([]);
    expect(env.eventTimes("job.session-changed").filter((at) => at > T - 45)).toEqual([]);
    expect(b.state.phase).toBe("REGISTERED");
  });

  test("LB-34-AUDIT-N3 S1 (R1) im Ablauf: B's Früh-Erneuerung läuft, A startet als Sofortauftrag → B's Fenster geschlossen, nie übernommen, A feuert mit der alten Session", async () => {
    let closes = 0;
    const env = setup({
      start: T - 920,
      // A's Seite ist offen ohne „ab …“ (Sofortauftrag), B's öffnet zur Öffnung T.
      opensFor: (url) => (url.includes(specA.sppId) ? null : T),
      login: async (index, now, signal) => {
        if (index !== 2) return loggedIn(index === 1 ? T - 1640 : now, index);
        // B's planmäßiger Login: hängt 25 s, bricht beim Abbruch der Lease sofort ab (Host schließt das Fenster).
        return new Promise<Result<SessionStatus>>((resolve) => {
          signal?.addEventListener("abort", () => { closes += 1; resolve({ ok: false, error: { code: "timeout", details: "login-aborted" } }); }, { once: true });
          void env.clock.sleepUntil(now + 25).then(() => resolve(loggedIn(env.clock.time, 2)));
        });
      },
    });
    // LB-FLAKY2: Die Epoche wird bei jedem virtuellen Zeitschritt abgetastet. Vorher tastete ein Echtzeit-`setInterval`
    // ab; das Fenster T−300 bis zum Klick vergeht in virtueller Zeit oft in unter 1 ms Echtzeit, dann blieb die Menge
    // leer (Größe 0 statt 1, belegt in 4 von 40 Läufen an d050387, Zeile 500).
    const epochs: { at: number; epoch: number }[] = [];
    env.clock.observe = (at) => epochs.push({ at, epoch: env.session.epoch });
    let a: Awaited<ReturnType<typeof env.run>>;
    try {
      [, a] = await drive(env.clock, Promise.all([env.run(specB, T), env.now(T - 290, specA)]));
    } finally {
      env.clock.observe = undefined;
    }
    expect(env.logins[1]).toBeCloseTo(T - 300, 0);
    expect(closes).toBe(1);
    const aborted = env.events.filter((entry) => entry.event === "session.scheduled-renewal-aborted");
    expect(aborted.map((entry) => entry.data?.cause)).toEqual(["protection-entered"]);
    expect(aborted[0]!.at).toBeCloseTo(T - 290, 0);
    expect(a.state.phase).toBe("REGISTERED");
    const aLoads = env.loads.filter((load) => load.url.includes(specA.sppId));
    expect(aLoads.length).toBeGreaterThan(0);
    expect(aLoads.every((load) => load.url.includes("/s1/"))).toBe(true);
    expect(env.loads.some((load) => load.url.includes("/s2/"))).toBe(false);
    expect(env.clicks[0]!).toBeLessThan(T - 280);
    const window = epochs.filter((entry) => entry.at >= T - 300 && entry.at <= env.clicks[0]!);
    // Abtastung im Fenster vorhanden (Login-Start, Abbruch, A's Loads und Klick), Epoche durchgehend dieselbe.
    expect(window.length).toBeGreaterThan(10);
    expect(window.some((entry) => entry.at >= T - 290 && entry.at <= T - 289)).toBe(true);
    expect(new Set(window.map((entry) => entry.epoch)).size).toBe(1);
  });

  test("LB-34-AUDIT-N5 (GP41 F2, D-260): Neuauflösung nach fremdem Logout ohne Erholung, ohne fremde Sperre → kein Login-Start", async () => {
    // Ein anderer Auftrag hat die Logout-Seite gesehen (Epoche abgemeldet), seine Erholung kam nicht zustande: LOGGED_OUT.
    // A's nächster Keepalive trifft auf session-changed und löst die URL neu auf. Keine Sperre aktiv (A ist noch in
    // HOLDING, kein anderer Auftrag angekündigt): Vor N5 startete die Neuauflösung hier als `planned` einen Login.
    const env = setup({ start: T - 920, opensFor: () => T, login: (index, now) => loggedIn(now, index) });
    void env.clock.sleepUntil(T - 500).then(() => env.session.reportExpired(env.session.epoch));
    const report = await drive(env.clock, env.run(specA, T));
    expect(env.logins).toHaveLength(1);
    expect(env.events.filter((entry) => entry.event === "session.login-start")).toHaveLength(1);
    const refused = env.eventTimes("session.rebase-without-session");
    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0]!).toBeGreaterThan(T - 500);
    expect(env.eventTimes("job.session-changed").length).toBeGreaterThan(0);
    // Ohne Session und ohne belegten Grund lädt A nicht weiter: laut und anhalten (NEEDS_ATTENTION mit Alarm).
    expect(env.loads.filter((load) => load.at > T - 500)).toEqual([]);
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(env.codeTimes("job.attention.network")).toHaveLength(1);
  });
});

describe("LB-34-AUDIT-N6 (OR-SESSION-C §4): unerwartete Seite im Ablauf", () => {
  const info: PageSnapshot = { kind: "UNEXPECTED_PAGE", pageClass: "lpis-info" };
  const bLoads = (env: ReturnType<typeof setup>) => env.loads.filter((load) => load.url.includes(specB.sppId));

  test("B1 (F1): A im Schutzfenster (FINAL_SYNC bis FIRING), B's Vorprüfungs-Load landet auf einer LPIS-Infoseite außerhalb des Präfixes → unexpected-page, keine Entwertung, kein Login, A und B REGISTERED", async () => {
    const opensB = T + 600;
    let hit = Number.NaN;
    const env = setup({
      start: T - 920,
      opensFor: (url) => (url.includes(specB.sppId) ? opensB : T),
      // A ist ab T−45 (FINAL_SYNC) bis T+25 im Schutzfenster; B's erster Load darin (Vorprüfung bei T) liefert die Infoseite.
      openFrom: (url) => (url.includes(specB.sppId) ? opensB : T + 25),
      login: (index, now) => loggedIn(now, index),
      pageFor: (url, now) => {
        if (!url.includes(specB.sppId) || !Number.isNaN(hit) || now < T - timeline.finalSyncBefore || now > T + 25) return undefined;
        hit = now;
        return info;
      },
    });
    const [a, b] = await drive(env.clock, Promise.all([env.run(specA, T), env.run(specB, opensB)]));
    expect(hit).toBeGreaterThanOrEqual(T - timeline.finalSyncBefore);
    expect(a.state.phase).toBe("REGISTERED");
    expect(b.state.phase).toBe("REGISTERED");
    expect(env.logins).toHaveLength(1);
    expect(env.events.filter((entry) => entry.event === "session.login-start")).toHaveLength(1);
    expect(env.events.filter((entry) => entry.event === "session.transition" && entry.data?.event === "expired")).toEqual([]);
    expect(env.session.epoch).toBe(1);
    // Laut (L5): Ereignis mit Seitenklasse ohne URL-Werte (P-003) und Warnung, kein Alarm.
    const logged = env.events.filter((entry) => entry.event === "job.unexpected-page");
    expect(logged.map((entry) => entry.data)).toEqual([{ at: "PREFLIGHT", pageClass: "lpis-info", count: 1 }]);
    const warned = env.codeTimes("job.unexpected-page");
    expect(warned).toHaveLength(1);
    expect(warned[0]! - hit).toBeLessThan(1);
    // Kein Halt-Alarm (die Signatur-Alarme `job.synthetic-signature-live` stammen vom Testaufbau, nicht von N6).
    expect(env.notices.flatMap(({ notice }) => (notice.kind === "notify" && notice.level === "alarm" && notice.code.startsWith("job.attention.") ? [notice.code] : []))).toEqual([]);
  });

  test("B6: eine unerwartete Seite → Warnung, nächster Load erst im regulären Takt (kein Zusatz-Request); zwei in Folge → NEEDS_ATTENTION mit Alarm", async () => {
    const opensB = T + 600;
    // Eine: B's erster Keepalive nach der Vorprüfung.
    let first = Number.NaN;
    const one = setup({
      start: T - 920, opensFor: () => opensB, login: (index, now) => loggedIn(now, index),
      pageFor: (_url, now) => {
        if (!Number.isNaN(first) || now < opensB - 590) return undefined;
        first = now;
        return info;
      },
    });
    const once = await drive(one.clock, one.run(specB, opensB));
    expect(once.state.phase).toBe("REGISTERED");
    expect(one.codeTimes("job.unexpected-page")).toHaveLength(1);
    const after = one.loads.filter((load) => load.at > first);
    expect(after[0]!.at - first).toBeGreaterThanOrEqual(timeline.keepaliveEvery - 1);
    expect(one.logins).toHaveLength(1);

    // Zwei in Folge: der zweite Keepalive liefert wieder eine unerwartete Seite.
    let count = 0;
    const two = setup({
      start: T - 920, opensFor: () => opensB, login: (index, now) => loggedIn(now, index),
      pageFor: (_url, now) => (now >= opensB - 590 && count++ < 2 ? info : undefined),
    });
    const twice = await drive(two.clock, two.run(specB, opensB));
    expect(count).toBe(2);
    expect(twice.state.phase).toBe("NEEDS_ATTENTION");
    expect(two.codeTimes("job.unexpected-page")).toHaveLength(1);
    expect(two.codeTimes("job.attention.layout")).toHaveLength(1);
    expect(two.logins).toHaveLength(1);
    expect(bLoads(two).length).toBeGreaterThan(0);
    expect(two.events.filter((entry) => entry.event === "job.unexpected-page").map((entry) => entry.data?.count)).toEqual([1, 2]);
  });

  test("Zähler: eine unerwartete Seite, dann wieder die Kursseite, dann wieder eine → keine NEEDS_ATTENTION (nur in Folge)", async () => {
    const opensB = T + 900;
    const hits: number[] = [];
    let loads = 0;
    const env = setup({
      start: T - 920, opensFor: () => opensB, login: (index, now) => loggedIn(now, index),
      pageFor: (_url, now) => {
        if (now < opensB - 880) return undefined;
        loads += 1;
        if (loads === 1 || loads === 3) {
          hits.push(now);
          return info;
        }
        return undefined;
      },
    });
    const report = await drive(env.clock, env.run(specB, opensB));
    expect(hits).toHaveLength(2);
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.codeTimes("job.attention.layout")).toEqual([]);
  });

  test("F1 im Ablauf: Session-Verlust in A's FIRING nur aus dem Zustand (session-changed, kein Dokument) → A startet keinen logout-observed-Login", async () => {
    // Ein anderer Auftrag hat ein echtes Logout-Dokument der aktuellen Epoche gesehen; sein Login scheitert (Transport).
    // A sieht nur session-changed am Gate: kein Beleg, also nur Neuauflösung (D-260), kein eigener Login-Start.
    const env = setup({
      start: T - 920, opensFor: () => T, openFrom: () => T + 20,
      login: (index, now) => (index === 2 ? { ok: false, error: { code: "io" } } : loggedIn(now, index)),
    });
    // D-272: Im Schutzfenster von A startet der Beleg eines anderen Auftrags keinen Login mehr; der Verlust mit
    // scheiterndem Login kommt deshalb vom sichtbaren Login (Nutzeraktion). Geprüft wird weiter nur A's Verhalten.
    void env.clock.sleepUntil(T + 2).then(() => {
      env.session.reportExpired(env.session.epoch);
      return env.session.ensure("job-x", deadlineAt(T + 100, "caller"), env.clock, { reason: "user-visible" });
    });
    await drive(env.clock, env.run(specA, T));
    const starts = env.events.filter((entry) => entry.event === "session.login-start").map((entry) => entry.data?.job ?? null);
    expect(starts).toHaveLength(2);
    expect(starts).not.toContain(specA.id);
    expect(env.logins).toHaveLength(2);
    expect(env.events.some((entry) => entry.event === "fire.session-changed" || entry.event === "gate.session-changed" || entry.event === "fire.session-lost-before-release")).toBe(true);
  });

  test("GP43 F2: Logout-Dokument der Epoche E1, Erholung auf E2, danach Halt der Session-Bremse ohne Load → Halt bleibt, E2 bleibt, kein weiterer Login", async () => {
    let documentAt = Number.NaN;
    let brakeAt = Number.NaN;
    let epochAtBrake = Number.NaN;
    const env = setup({
      start: T - 920, opensFor: () => T, openFrom: () => T + 20,
      login: (index, now) => loggedIn(now, index),
      pageFor: (_url, now) => {
        if (!Number.isNaN(documentAt) || now < T) return undefined;
        documentAt = now;
        return { kind: "LOGGED_OUT", evidence: "logout-document" };
      },
      // Nach der Erholung (Mini-Vorprüfung auf E2 bestätigt) verweigert die Bremse den nächsten Feuer-Load ohne Navigation.
      refuse: (url, now) => {
        if (Number.isNaN(documentAt) || !Number.isNaN(brakeAt) || !url.includes("/s2/") || env.loads.filter((load) => load.url.includes("/s2/")).length < 1) return undefined;
        brakeAt = now;
        epochAtBrake = env.session.epoch;
        return { ok: false, error: { code: "invalid-state", details: "session-brake" } };
      },
    });
    const report = await drive(env.clock, env.run(specA, T));
    expect(documentAt).toBeGreaterThanOrEqual(T);
    expect(brakeAt).toBeGreaterThan(documentAt);
    expect(env.logins).toHaveLength(2);
    expect(env.session.epoch).toBe(epochAtBrake);
    expect(env.session.current.phase).toBe("LOGGED_IN");
    expect(env.session.current.baseUrl).toBe(base(2));
    expect(env.events.filter((entry) => entry.event === "session.transition" && entry.data?.event === "expired")).toHaveLength(1);
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(env.notices.flatMap(({ notice }) => (notice.kind === "notify" && notice.level === "alarm" ? [notice.code] : []))).toContain("job.attention.load-brake");
  });

  test("GP43 F3: zwei unerwartete Seiten in Folge im Feuerlauf ohne Klick → NEEDS_ATTENTION mit Alarm, kein weiterer Load", async () => {
    const hits: number[] = [];
    const env = setup({
      start: T - 920, opensFor: () => T, openFrom: () => T + 20,
      login: (index, now) => loggedIn(now, index),
      pageFor: (_url, now) => {
        if (now < T || hits.length >= 2) return undefined;
        hits.push(now);
        return { kind: "UNEXPECTED_PAGE", pageClass: "lpis-other" };
      },
    });
    const report = await drive(env.clock, env.run(specA, T));
    expect(hits).toHaveLength(2);
    expect(env.clicks).toEqual([]);
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(env.codeTimes("job.attention.layout")).toHaveLength(1);
    expect(env.codeTimes("job.unexpected-page")).toHaveLength(1);
    expect(env.loads.filter((load) => load.at > hits[1]!)).toEqual([]);
    expect(env.logins).toHaveLength(1);
  });
});

describe("OR-HOST-D F1 K1/K2 (D-307, LB-HOST1-N7): Erneuerung verlangt Eingabe → kept, Sperre, danach Beleg", () => {
  // Login bei T − 1790 s: in FINAL_SYNC (T − 45 s) ist die Session älter als TTL − Marge (D-048), der Rückfall wäre fällig.
  test("K1: Früh-Erneuerung → INTERACTIVE_REQUIRED → kept, Warnung, Auftrag fährt fort, kein weiterer stiller Login in FINAL_SYNC oder Wiederholung", async () => {
    const env = setup({ start: T - 920, opensFor: () => T, login: (index) => (index === 1 ? loggedIn(T - 1790, 1) : { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } }) });
    const report = await drive(env.clock, env.run(specA, T));
    expect(env.codeTimes("session.renewal-interactive-required")).toHaveLength(1);
    expect(env.codeTimes("session.renewal-interactive-required")[0]).toBeCloseTo(T - 300, 0);
    // Genau ein Erneuerungsversuch (T−5 min), danach keiner mehr: nicht im FINAL_SYNC-Rückfall, nicht als Wiederholung.
    expect(env.logins).toHaveLength(2);
    expect(env.eventTimes("session.renewal-blocked").length).toBeGreaterThanOrEqual(1);
    expect(env.eventTimes("session.renewal-blocked").every((at) => at > T - 300)).toBe(true);
    // Der Auftrag fährt mit der bestehenden Session fort.
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.clicks).toHaveLength(1);
    expect(env.loads.every((load) => load.url.includes("/s1/"))).toBe(true);
  });

  test("K2: wie K1, danach Beleg für den Ablauf in FIRING → Erholungslogin INTERACTIVE_REQUIRED → sofort laut, NEEDS_ATTENTION login", async () => {
    const env = setup({
      start: T - 920, opensFor: () => T,
      login: (index) => (index === 1 ? loggedIn(T - 1790, 1) : { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } }),
      pageFor: (_url, now) => (now >= T ? { kind: "LOGGED_OUT", evidence: "login-document" } : undefined),
    });
    const report = await drive(env.clock, env.run(specA, T));
    expect(env.codeTimes("session.renewal-interactive-required")).toHaveLength(1);
    // Logins: Start, Früh-Erneuerung (kept), Erholung nach Beleg (INTERACTIVE_REQUIRED). Kein FINAL_SYNC-Login.
    expect(env.logins).toHaveLength(3);
    expect(env.logins[2]!).toBeGreaterThanOrEqual(T);
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(report.state.attention?.reason).toBe("login");
    expect(env.codeTimes("job.attention.login")).toHaveLength(1);
    // Sofort: nach dem Erholungslogin kein weiterer Load und kein weiterer Login.
    expect(env.loads.filter((load) => load.at > env.logins[2]!)).toEqual([]);
    expect(env.codeTimes("job.attention.login")[0]! - env.logins[2]!).toBeLessThan(1);
  });
});
