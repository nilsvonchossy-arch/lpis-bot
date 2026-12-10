import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { clockConfig, engineConfig } from "../../src/core/config.js";
import type { JobClock, JobSpec } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { deadlineAt, type Deadline, type NavigationAdmission, type OperationLimit, type PageAdapter, type Result, type SessionPort } from "../../src/core/ports.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";

/**
 * LB-40c-A-N5 (OR-GP18 §5 D8): Eigenschaftstest der zentralen Invariante „Frist als Wert“. Über zufällige Verzögerungen von
 * Login, Messung und Loads (Fake-LPIS, springende Uhr) gilt für jede blockierende Operation:
 * - Session-Einstieg: kein Login startet ab `notAfter` des Einstiegs; ein angenommener Pfad liegt vor `notAfter`.
 * - Adaptervorgang: eine Seite, die nach der Frist des Vorgangs zurückkommt, wird nie angenommen (Gate verwirft sie,
 *   `gate.late-result`); kein Vorbereitungs-Load startet ab Z.start.
 * Die Messung selbst (Probe und Transport mit Restbudget) setzt LB-CLK1 durch; hier wird sie nur zufällig verzögert.
 */
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
// D-348 Punkt 6 / D-349: Ankunft ausdrücklich +20 ms (AC-06, Klassifikation Vorbereitung/Feuer nach Zeit), nicht der Standard −2 s.
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice", arrivalOffset: clockConfig.arrivalOffsetMax };

function lcg(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

async function runOnce(random: () => number) {
  const h = engineHarness({ ...loadScenario("S18"), opensInSec: 900, latency } as MatrixScenario);
  const opensAt = h.fake.opensAtMs / 1000;
  // D-303/D-306 (OR-HOST-B/C, LB-HOST1-N4/N6): Ein stiller Login dauert höchstens loginMaxDuration (Host-Grenze);
  // vorher bis 300 s. Einen sichtbaren Login, der den Auftrag fortsetzt, gibt es im Kandidaten nicht (D-296): Verlangt
  // LPIS eine Eingabe (hier zufällig bei späteren Logins), meldet der Port INTERACTIVE_REQUIRED und der Auftrag endet laut.
  const loginDelay = () => (random() < 0.5 ? 0 : random() * engineConfig.loginMaxDuration);
  const loginStarts: number[] = [];
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: async () => {
      loginStarts.push(h.clock.time);
      if (loginStarts.length > 1 && random() < 0.25) return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      h.clock.time += loginDelay();
      const landed = await h.navigate("/lpis");
      const base = sessionBaseOf(landed.url);
      return base ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since: h.clock.now() } } : { ok: false, error: { code: "unavailable" } };
    },
  };
  const events: string[] = [];
  // Aktuelles Zählfenster Z (Start) laut Register; Z wird nur erweitert, also gilt am Start eines Loads der letzte Wert.
  let zoneStart = Number.POSITIVE_INFINITY;
  const logger = {
    log: (event: string, fields?: Readonly<Record<string, string | number | boolean | null>>) => {
      h.logger.log(event, fields);
      events.push(event);
      if ((event === "opening.window" || event === "opening.window-widened") && typeof fields?.start === "number") zoneStart = fields.start;
    },
  };
  const session = new SessionManager(port, h.sink, logger);
  const entries: { at: number; notAfter: number; loginsBefore: number }[] = [];
  const accepted: { at: number; notAfter: number }[] = [];
  const ensure = session.ensure.bind(session);
  // LB-34-AUDIT-N3: den Grund (4. Argument, OR-SESSION §3.1) unverändert durchreichen.
  session.ensure = async (jobId: string, notAfter: Deadline, clock, request) => {
    entries.push({ at: h.clock.time, notAfter: notAfter.at, loginsBefore: loginStarts.length });
    const result = await ensure(jobId, notAfter, clock, request);
    if (result.ok) accepted.push({ at: h.clock.time, notAfter: notAfter.at });
    return result;
  };
  const measureDelay = () => (random() < 0.6 ? 0 : random() * 20);
  const clockService: JobClock = {
    measure: async (deadline, signal) => {
      const measured = await h.clockService.measure(deadline, signal);
      h.clock.time += measureDelay();
      return measured;
    },
    current: (deadline, signal) => h.clockService.current(deadline, signal),
    fireAt: (at, sync, url, arrivalOffset) => h.clockService.fireAt(at, sync, url, arrivalOffset),
    waitPrecisely: (deadline) => h.clockService.waitPrecisely(deadline),
    get latest() { return h.clockService.latest; },
  };
  const lateOk: number[] = [];
  const prepStartsInZone: number[] = [];
  const loggedOutChance = random() < 0.4 ? 0.3 : 0;
  const createPage = (id: string): PageAdapter => {
    const inner = h.newPage(id);
    return {
      loadAndScan: async (url: string, admit: NavigationAdmission, limit: OperationLimit): Promise<Result<PageSnapshot>> => {
        const calledAt = h.clock.time;
        let startedAt: number | null = null;
        const result = await inner.loadAndScan(url, () => {
          const admitted = admit();
          if (!admitted.ok) return admitted;
          return { ok: true, value: { start: () => { startedAt = h.clock.time; admitted.value.start(); } } };
        }, limit);
        if (startedAt === null) return result;
        const prep = startedAt < opensAt - 1;
        if (prep && startedAt >= zoneStart) prepStartsInZone.push(startedAt);
        // Zufällige Ladezeit ohne Rücksicht auf das Budget (der Fake-Tab bricht nicht ab): provoziert späte Ergebnisse.
        h.clock.time += prep ? random() * 40 : random() * 0.5;
        // Ausgeloggte Seite nur in HOLDING (Keepalive, Erholung mit Login); der erste Load bleibt unverändert.
        const holding = startedAt > opensAt - engineConfig.preflightBefore + 1;
        const answer: Result<PageSnapshot> = prep && holding && result.ok && random() < loggedOutChance ? { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } } : result;
        if (answer.ok && h.clock.time > calledAt + limit.budgetMs / 1000) lateOk.push(h.clock.time);
        return answer;
      },
      scan: (limit) => inner.scan(limit),
      clickAndWait: (target, admit, limit) => inner.clickAndWait(target, admit, limit),
    };
  };
  const scheduler = new Scheduler({
    clock: h.clock, session, clockService, sink: h.sink, logger, createPage,
    timeline: {
      preflightBefore: engineConfig.preflightBefore, keepaliveEvery: engineConfig.keepaliveEvery, finalSyncBefore: engineConfig.finalSyncBefore,
      sessionTtl: random() < 0.5 ? engineConfig.sessionTtl : engineConfig.sessionRenewMargin + 1,
    },
  });
  scheduler.add(spec);
  const report = await scheduler.run().each.get("job-1")!;
  return { report, entries, accepted, loginStarts, lateOk, events, prepStartsInZone };
}

describe("D8 (OR-GP18 §5): zentrale Invariante über zufällige Verzögerungen", () => {
  test("≥ 500 Läufe: kein Login ab notAfter, kein angenommener Pfad nach notAfter, keine Seite nach der Vorgangsfrist angenommen, kein Vorbereitungs-Load ab Z.start", async () => {
    const random = lcg(5005);
    const failures: string[] = [];
    let lateSeen = 0;
    let loginsSeen = 0;
    let refusedSeen = 0;
    for (let index = 0; index < 500; index++) {
      const run = await runOnce(random);
      loginsSeen += run.loginStarts.length;
      refusedSeen += run.events.filter((event) => event === "session.entry-refused" || event === "session.result-after-deadline").length;
      for (const [n, start] of run.loginStarts.entries()) {
        // Der Einstieg, der diesen Login ausgelöst hat: der letzte vor ihm (Login startet synchron im Einstieg).
        const entry = [...run.entries].reverse().find((candidate) => candidate.loginsBefore <= n && candidate.at <= start);
        if (!entry || start >= entry.notAfter) failures.push(`Lauf ${index}: Login ${n} bei ${start} ab notAfter ${entry?.notAfter}`);
      }
      for (const { at, notAfter } of run.accepted) {
        if (at >= notAfter) failures.push(`Lauf ${index}: Pfad angenommen bei ${at} ≥ notAfter ${notAfter}`);
      }
      const discarded = run.events.filter((event) => event === "gate.late-result").length;
      lateSeen += run.lateOk.length;
      if (discarded !== run.lateOk.length) failures.push(`Lauf ${index}: ${run.lateOk.length} späte Seiten, ${discarded} verworfen`);
      if (run.prepStartsInZone.length > 0) failures.push(`Lauf ${index}: Vorbereitungs-Load ab Z.start (${run.prepStartsInZone.join(",")})`);
      if (!["REGISTERED", "GAVE_UP", "UNCLEAR", "NEEDS_ATTENTION", "WAITLISTED"].includes(run.report.state.phase)) {
        failures.push(`Lauf ${index}: Endphase ${run.report.state.phase}`);
      }
    }
    // D-303/D-306 (LB-HOST1-N6, Regel 6): Späte Login-Ergebnisse entstanden im Ablauf oben nur durch Logins über 30 s,
    // die es im Kandidaten weder still (Host-Grenze) noch sichtbar (D-296) gibt. Damit die Abweisung trotzdem nicht leer
    // erfüllt ist: dieselbe Invariante am Session-Einstieg mit stillen Logins ≤ loginMaxDuration gegen zufällige Fristen
    // innerhalb dieser Dauer (500 Proben). Kein Pfad nach notAfter angenommen, Abweisungen laut.
    for (let probe = 0; probe < 500; probe++) {
      const clock = new JumpClock(1000, 0);
      const delay = random() * engineConfig.loginMaxDuration;
      const probeEvents: string[] = [];
      const manager = new SessionManager({
        check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
        silentLogin: async () => {
          clock.advance(delay);
          return { ok: true, value: { kind: "LOGGED_IN", baseUrl: "https://lpis.fake.test/kdcs/i/p/", since: clock.now() } };
        },
      }, undefined, { log: (event) => void probeEvents.push(event) });
      const notAfter = 1000 + random() * engineConfig.loginMaxDuration;
      const result = await manager.ensure("probe", deadlineAt(notAfter, "fire-deadline"), clock, { reason: "initial" });
      if (result.ok && clock.now() >= notAfter) failures.push(`Probe ${probe}: Pfad angenommen bei ${clock.now()} ≥ notAfter ${notAfter}`);
      if (!result.ok && !probeEvents.includes("session.result-after-deadline")) failures.push(`Probe ${probe}: Abweisung ohne Log`);
      refusedSeen += probeEvents.filter((event) => event === "session.result-after-deadline").length;
    }
    expect(failures).toEqual([]);
    // Die Läufe decken die Fälle wirklich ab (sonst wäre die Invariante leer erfüllt).
    expect(lateSeen).toBeGreaterThan(10);
    expect(loginsSeen).toBeGreaterThan(500);
    expect(refusedSeen).toBeGreaterThan(5);
  }, 900_000);
});
