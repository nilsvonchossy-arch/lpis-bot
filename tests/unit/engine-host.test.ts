import { beforeEach, describe, expect, test, vi } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import { clickSignatures, type ClickSignature } from "../../src/core/lpis/click-signatures.js";
import type { JobRunnerDeps, JobRunReport, JobSpec } from "../../src/core/engine/job-runner.js";
import { initialJobState, type JobState } from "../../src/core/engine/job-machine.js";
import type { EngineNotice, Result } from "../../src/core/ports.js";
import type { AppEvent } from "../../src/shared/app-bridge.js";
import { validateEvent } from "../../src/shared/ipc-contract.js";
import { installIpc, ipcChannels, mainWindowSender, type IpcSenderEvent } from "../../src/main/ipc.js";
import type { JobsFile, StoredJob } from "../../src/main/store-app.js";
import { FakeClock } from "../gemeinsam/fake-clock.js";
import { ANY_TIME, OPEN } from "../gemeinsam/frist.js";

/**
 * UI-3-H4: Engine-Host mit Fakes (Electron nur in CI, P-008). Der JobRunner ist eine Attrappe: Sie hält jeden Lauf offen,
 * bis der Test ihn beendet, und gibt Zugriff auf die Abhängigkeiten, die der Scheduler je Auftrag durchreicht.
 */
interface Captured {
  readonly spec: JobSpec;
  readonly deps: JobRunnerDeps;
  finish(state: Partial<JobState>): void;
}
const runs: Captured[] = [];

vi.mock("../../src/core/engine/job-runner.js", () => ({
  runJob: (spec: JobSpec, deps: JobRunnerDeps): Promise<JobRunReport> => new Promise((resolve) => {
    runs.push({ spec, deps, finish: (state) => resolve({ state: { ...initialJobState, ...state }, phases: [], fire: null }) });
  }),
}));

const { EngineHost } = await import("../../src/host/engine-host.js");

const opening = 2_000_000_040;
const draft = (sppId: string, opensAt: number | null = opening) => ({ sppId, groups: ["9001"], waitlist: "firstChoice" as const, opensAt });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(stored: readonly StoredJob[] | null = null, start = opening - 3600,
  mode: { env?: Record<string, string>; lpisBaseUrl?: string; createScheduler?: never; openLogin?: never; openLogFolder?: never; loadPlan?: never; alarms?: never; confirmSynthetic?: never } = {},
  /**
   * D-250 F5: Im Live-Modus fragt der Hauptprozess vor jedem Scharfschalten nach (nativer Dialog). Tests, deren
   * Gegenstand das nicht ist, bekommen einen Dialog, der bestätigt; die F5-Tests geben ihren eigenen oder keinen.
   */
  autoConfirm = true) {
  const clock = new FakeClock(start);
  const events: AppEvent[] = [];
  const logs: { event: string; fields: unknown }[] = [];
  const writes: JobsFile[] = [];
  const history: unknown[] = [];
  const active: boolean[] = [];
  let next = 0;
  const host = new EngineHost({
    clock,
    wallNow: () => clock.now(),
    sessionPort: {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async () => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: "https://lpis.example/kdcs/1/2/", since: clock.now() } }),
    },
    clockService: { measure: vi.fn(), current: vi.fn(), fireAt: vi.fn(), waitPrecisely: vi.fn(), latest: null } as never,
    createPage: () => ({}) as never,
    store: {
      readJobs: async () => ({ ok: true, value: stored === null ? null : { jobs: stored } }),
      writeJobs: async (value: JobsFile): Promise<Result<void>> => {
        writes.push(structuredClone(value));
        return { ok: true, value: undefined };
      },
      appendHistory: async (entry: unknown): Promise<Result<void>> => {
        history.push(entry);
        return { ok: true, value: undefined };
      },
    },
    emit: (event) => events.push(event),
    logger: { log: (event, fields) => void logs.push({ event, fields }) },
    newId: () => `job-${++next}`,
    onActiveChange: (value) => active.push(value),
    ...(autoConfirm ? { confirmSynthetic: async () => true } : {}),
    ...mode,
  });
  const notices = (code: string) => events.filter((event) => event.type === "notify" && event.notice.code === code);
  const phaseOf = (id: string) => host.snapshot().jobs.find((job) => job.id === id)?.phase;
  return { clock, host, events, logs, writes, history, active, notices, phaseOf };
}

const startAt = opening - engineConfig.preflightBefore - engineConfig.keepaliveEvery;

async function created(host: InstanceType<typeof EngineHost>, sppId: string, opensAt: number | null = opening) {
  const reply = await host.invoke("job.create", { draft: draft(sppId, opensAt) });
  if (!reply.ok) throw new Error(reply.error.code);
  return reply.value.id;
}

beforeEach(() => {
  runs.length = 0;
});

describe("Aufträge anlegen, ändern, löschen", () => {
  test("Anlegen speichert den Entwurf ohne Session-Daten; Ändern und Löschen nur, solange er nicht scharf ist", async () => {
    const { host, writes, events } = setup();
    const id = await created(host, "900001");
    expect(host.snapshot().jobs).toMatchObject([{ id, phase: "DRAFT", opensAtSource: "manual", hints: [] }]);
    await host.persist();
    expect(writes.at(-1)?.jobs).toMatchObject([{ id, armedAt: null, phase: "DRAFT" }]);
    expect(JSON.stringify(writes)).not.toMatch(/kdcs|baseUrl|cookie|password|code=|state=/i);
    expect((await host.invoke("job.update", { id, draft: { ...draft("900001"), groups: ["9002", "9001"] } })).ok).toBe(true);
    expect((await host.invoke("job.arm", { id })).ok).toBe(true);
    expect(await host.invoke("job.update", { id, draft: draft("900001") })).toEqual({ ok: false, error: { code: "invalid-transition", phase: "ARMED" } });
    expect(await host.invoke("job.delete", { id })).toEqual({ ok: false, error: { code: "invalid-transition", phase: "ARMED" } });
    await host.invoke("job.disarm", { id });
    expect(await host.invoke("job.delete", { id })).toEqual({ ok: true, value: { id } });
    expect(events.at(-2)).toEqual({ type: "job.removed", id });
    expect(await host.invoke("job.arm", { id: "job-404" })).toEqual({ ok: false, error: { code: "unknown-job", id: "job-404" } });
  });

  test("jedes Ereignis des Hosts erfüllt den IPC-Vertrag", async () => {
    const { host, events } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    await host.invoke("job.disarm", { id });
    expect(events.length).toBeGreaterThan(4);
    for (const event of events) expect(validateEvent(event)).toEqual({ ok: true, value: event });
  });
});

describe("Scharfschalten und gemeinsamer Lauf je Öffnung (D-109, D-128, D-049 a)", () => {
  test("ohne Öffnung oder mit verstrichener Öffnung wird nicht scharf geschaltet", async () => {
    const { host, clock } = setup();
    const none = await created(host, "900001", null);
    expect(await host.invoke("job.arm", { id: none })).toEqual({ ok: false, error: { code: "guard-failed", problems: ["no-opening"] } });
    const late = await created(host, "900002", clock.now() + engineConfig.openingUncertainty);
    expect(await host.invoke("job.arm", { id: late })).toMatchObject({ ok: false, error: { code: "opening-passed" } });
    expect(runs).toHaveLength(0);
  });

  test("Aufträge einer Öffnung starten gemeinsam zum Startpunkt; vorher läuft nichts; später kommt keiner mehr dazu", async () => {
    const { host, clock, active } = setup();
    const a = await created(host, "900001");
    const b = await created(host, "900002");
    await host.invoke("job.arm", { id: a });
    await host.invoke("job.arm", { id: b });
    expect(active).toEqual([true]);
    clock.advanceTo(startAt - 1);
    await tick();
    expect(runs).toHaveLength(0);
    clock.advanceTo(startAt);
    await tick();
    await tick();
    expect(runs.map(({ spec }) => spec.id)).toEqual([a, b]);
    expect(runs.map(({ spec }) => spec.opensAt)).toEqual([opening, opening]);
    // Ein Lauf: gemeinsames Register der Öffnung und gemeinsame Bremse.
    expect(runs[0]?.deps.openings).toBe(runs[1]?.deps.openings);
    expect(runs[0]?.deps.brake).toBe(runs[1]?.deps.brake);
    // OR-HOST §2: ohne Testschalter und Loopback-Basis immer `live` (hier: Session-Basis lpis.example).
    expect(runs[0]?.deps.clickMode).toBe("live");
    const c = await created(host, "900003");
    expect(await host.invoke("job.arm", { id: c })).toEqual({ ok: false, error: { code: "opening-running", opensAt: opening } });
    runs[0]?.finish({ phase: "REGISTERED" });
    runs[1]?.finish({ phase: "GAVE_UP" });
    await tick();
    await tick();
    expect(host.snapshot().jobs.map((job) => job.phase)).toEqual(["REGISTERED", "GAVE_UP", "DRAFT"]);
    expect(active).toEqual([true, false]);
  });

  test("Fünfergrenze (D-172), zehn gleichzeitig (AC-10) und ein Planpunkt nur einmal (L6)", async () => {
    const { host, notices } = setup();
    for (let index = 1; index <= 5; index++) {
      expect((await host.invoke("job.arm", { id: await created(host, `90000${index}`) })).ok).toBe(true);
    }
    const sixth = await created(host, "900006");
    expect(await host.invoke("job.arm", { id: sixth })).toEqual({ ok: false, error: { code: "opening-full", opensAt: opening, limit: 5 } });
    expect(notices("job.opening-full")).toHaveLength(1);
    expect(host.snapshot().jobs.find((job) => job.id === sixth)?.hints).toEqual(["opening-full"]);
    for (let index = 0; index < 5; index++) {
      expect((await host.invoke("job.arm", { id: await created(host, `91000${index}`, opening + 3600) })).ok).toBe(true);
    }
    const eleventh = await created(host, "920000", opening + 7200);
    expect(await host.invoke("job.arm", { id: eleventh })).toEqual({ ok: false, error: { code: "too-many-jobs", limit: 10 } });
    const twin = await created(host, "900001", opening + 7200);
    expect(await host.invoke("job.arm", { id: twin })).toEqual({ ok: false, error: { code: "guard-failed", problems: ["plan-point-conflict"] } });
    expect(host.snapshot().limits.openings).toEqual([{ opensAt: opening, jobs: 5 }, { opensAt: opening + 3600, jobs: 5 }]);
  });

  test("Entschärfen vor dem Lauf: zurück in den Entwurf, laut; im Lauf: Stopp über den Scheduler (A3)", async () => {
    const { host, clock, notices, active } = setup();
    const a = await created(host, "900001");
    await host.invoke("job.arm", { id: a });
    expect(await host.invoke("job.disarm", { id: a })).toMatchObject({ ok: true, value: { phase: "DRAFT" } });
    expect(notices("job.disarmed")).toHaveLength(1);
    expect(active).toEqual([true, false]);
    clock.advanceTo(startAt);
    await tick();
    expect(runs).toHaveLength(0);
    await host.invoke("job.arm", { id: a });
    clock.advanceTo(startAt + 1);
    await tick();
    await tick();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.deps.stopRequested?.()).toBe(false);
    expect((await host.invoke("job.stop", { id: a })).ok).toBe(true);
    expect(runs[0]?.deps.stopRequested?.()).toBe(true);
  });

  test("„Jetzt anmelden“ (AC-26): eigener Lauf ohne Öffnung, nur auf Befehl", async () => {
    const { host } = setup();
    const id = await created(host, "900001");
    expect(await host.invoke("job.runNow", { id })).toMatchObject({ ok: true, value: { immediate: true } });
    await tick();
    expect(runs.map(({ spec }) => [spec.id, spec.opensAt])).toEqual([[id, null]]);
    expect(await host.invoke("job.runNow", { id })).toMatchObject({ ok: false, error: { code: "invalid-transition" } });
  });
});

describe("Klickmodus (OR-HOST §2)", () => {
  test("der Host reicht resolveClickMode durch: fake nur mit Schalter und Loopback-Basis", async () => {
    const cases = [
      [{ env: { PLATZHIRSCH_TESTNETZ: "sperren" }, lpisBaseUrl: "http://127.0.0.1:4173/" }, "fake"],
      [{ env: { PLATZHIRSCH_TESTNETZ: "sperren" }, lpisBaseUrl: "https://lpis.example/" }, "live"],
      [{ lpisBaseUrl: "http://127.0.0.1:4173/" }, "live"],
      [{ env: { PLATZHIRSCH_TESTNETZ: "sperren" } }, "live"],
    ] as const;
    for (const [mode, expected] of cases) {
      runs.length = 0;
      const { host } = setup(null, opening - 3600, mode);
      await host.invoke("job.runNow", { id: await created(host, "900001") });
      await tick();
      expect(runs[0]?.deps.clickMode).toBe(expected);
    }
  });
});

describe("Engine-Ereignisse", () => {
  test("Meldung, Phasenwechsel und Ergebnis erreichen die Oberfläche; Ergebnis geht in den Verlauf", async () => {
    const { host, clock, events, history, writes } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    const run = runs[0];
    if (!run) throw new Error("kein Lauf");
    run.deps.onPhase?.("HOLDING");
    run.deps.sink?.report({ kind: "notify", source: "job", jobId: id, level: "info", code: "job.network-warning" });
    expect(host.snapshot().jobs[0]).toMatchObject({ phase: "HOLDING", lastNotice: { level: "info", code: "job.network-warning" } });
    run.deps.onPhase?.("FIRING");
    host.refresh();
    await host.persist();
    // Phasenwechsel wird gespeichert: ein Absturz in FIRING ist beim Neustart erkennbar (AC-14).
    expect(writes.at(-1)?.jobs[0]?.phase).toBe("FIRING");
    const finished: EngineNotice = {
      kind: "job-finished", jobId: id, outcome: "WAITLISTED", lv: "9001", alert: "Demo-Text", position: { position: 3, total: 14 }, clockWarnings: [],
    };
    run.deps.sink?.report(finished);
    run.finish({ phase: "WAITLISTED" });
    await tick();
    await tick();
    expect(events).toContainEqual({ type: "job.finished", result: { jobId: id, outcome: "WAITLISTED", lv: "9001", alert: "Demo-Text", position: { position: 3, total: 14 }, clockWarnings: [] } });
    expect(history).toMatchObject([{ jobId: id, outcome: "WAITLISTED", position: { position: 3, total: 14 }, alert: "Demo-Text" }]);
    expect(host.snapshot().jobs[0]?.outcome).toEqual({ outcome: "WAITLISTED", lv: "9001", position: { position: 3, total: 14 }, alert: "Demo-Text" });
  });

  test("PR-44 M2: GAVE_UP trägt den Grund (Platzantwort nur ohne erklärende Meldung), gespeichert; neuer Lauf verwirft den alten Grund", async () => {
    const { host, clock, writes } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    const run = runs[0];
    if (!run) throw new Error("kein Lauf");
    const gaveUp: EngineNotice = { kind: "job-finished", jobId: id, outcome: "GAVE_UP", lv: null, alert: null, clockWarnings: [] };
    run.deps.sink?.report({ kind: "notify", source: "job", jobId: id, level: "alarm", code: "job.recovery-deadline" });
    run.deps.sink?.report({ kind: "notify", source: "job", jobId: id, level: "result", code: "job.outcome.GAVE_UP" });
    run.deps.sink?.report(gaveUp);
    expect(host.snapshot().jobs[0]?.outcome).toMatchObject({ outcome: "GAVE_UP", endReason: "recovery-deadline" });
    await host.persist();
    expect(writes.at(-1)?.jobs[0]?.outcome).toMatchObject({ endReason: "recovery-deadline" });
    // UI-REASON: „Kein Platz“ nur mit Platzantwort des Kerns (lastAnswer full); Netz/Tausch → eigener Grund.
    run.deps.sink?.report({ kind: "notify", source: "job", jobId: id, level: "info", code: "job.network-warning" });
    run.deps.sink?.report({ ...gaveUp, lastAnswer: "full" });
    expect(host.snapshot().jobs[0]?.outcome).toMatchObject({ endReason: "no-place" });
    run.deps.sink?.report({ ...gaveUp, lastAnswer: "network" });
    expect(host.snapshot().jobs[0]?.outcome).toMatchObject({ endReason: "network" });
    run.deps.sink?.report({ ...gaveUp, lastAnswer: "button-changed" });
    expect(host.snapshot().jobs[0]?.outcome).toMatchObject({ endReason: "button-changed" });
    // Ohne Grund vom Kern und ohne erklärende Meldung: nie „Kein Platz“.
    run.deps.sink?.report({ kind: "notify", source: "job", jobId: id, level: "info", code: "job.network-warning" });
    run.deps.sink?.report({ ...gaveUp, lastAnswer: "none" });
    expect(host.snapshot().jobs[0]?.outcome).toMatchObject({ endReason: "other" });
  });

  test("unbekanntes Ergebnis wird UNCLEAR mit Alarm (L5, AC-09); ein werfender Empfänger stört die Engine nicht", async () => {
    const { host, clock, notices } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    runs[0]?.deps.sink?.report({ kind: "job-finished", jobId: id, outcome: "WATCHING", lv: null, alert: null, clockWarnings: [] });
    expect(notices("job.outcome.UNCLEAR")).toHaveLength(1);
    expect(host.snapshot().jobs[0]?.outcome?.outcome).toBe("UNCLEAR");
  });

  test("Session-Wechsel wird gemeldet, ohne Session-Pfad", async () => {
    const { host, events } = setup();
    await expect(host.session.ensure("job-x", OPEN, ANY_TIME)).resolves.toMatchObject({ ok: true });
    await tick();
    const sessions = events.filter((event) => event.type === "session.changed");
    expect(sessions.at(-1)).toMatchObject({ session: { phase: "LOGGED_IN" } });
    expect(JSON.stringify(events)).not.toContain("kdcs");
  });
});

const stored = (patch: Partial<StoredJob>): StoredJob => ({
  id: "job-1", sppId: "900001", title: "Demo-Kurs", groups: ["9001"], waitlist: "firstChoice", opensAt: opening,
  opensAtSource: "page", armedAt: opening - 7200, phase: "ARMED", immediate: false, attention: null, outcome: null, ...patch,
});

describe("Neustart (AC-14, S26)", () => {
  test("scharf mit Öffnung in der Zukunft → wieder scharf und startet regulär zum Startpunkt", async () => {
    const { host, clock, notices, active } = setup([stored({ phase: "HOLDING", armedAt: null })]);
    await host.start();
    expect(host.snapshot().jobs[0]?.phase).toBe("ARMED");
    expect(notices("job.rearmed-after-restart")).toHaveLength(1);
    expect(active).toEqual([true]);
    clock.advanceTo(startAt);
    await tick();
    await tick();
    expect(runs.map(({ spec }) => spec.id)).toEqual(["job-1"]);
  });

  test("Öffnung verstrichen, im Zählfenster oder Absturz in FIRING → MISSED mit Alarm, nie ein Lauf", async () => {
    const start = opening - 1;
    const { host, clock, notices, phaseOf } = setup([
      stored({ id: "job-1", sppId: "900001" }),
      stored({ id: "job-2", sppId: "900002", opensAt: start + engineConfig.openingUncertainty - 1 }),
      stored({ id: "job-3", sppId: "900003", phase: "FIRING", armedAt: null }),
      stored({ id: "job-4", sppId: "900004", phase: "PREFLIGHT", immediate: true, opensAt: null, armedAt: null }),
      stored({ id: "job-5", sppId: "900005", phase: "NEEDS_ATTENTION", armedAt: null, attention: { reason: "layout", details: null } }),
    ], start);
    await host.start();
    expect(["job-1", "job-2", "job-3", "job-4"].map(phaseOf)).toEqual(["MISSED", "MISSED", "MISSED", "MISSED"]);
    expect(phaseOf("job-5")).toBe("NEEDS_ATTENTION");
    expect(notices("job.missed").map((event) => event.type === "notify" && event.notice.level)).toEqual(["alarm", "alarm", "alarm"]);
    expect(notices("job.interrupted-while-firing")).toHaveLength(1);
    expect(notices("job.attention.layout")).toHaveLength(1);
    clock.advanceBy(7200);
    await tick();
    expect(runs).toHaveLength(0);
  });

  test("unlesbarer Store: nichts wiederhergestellt, laut protokolliert", async () => {
    const logs: { event: string; fields: unknown }[] = [];
    const broken = new EngineHost({
      clock: new FakeClock(0), wallNow: () => 0, sessionPort: { check: vi.fn(), silentLogin: vi.fn() } as never,
      clockService: { latest: null } as never, createPage: () => ({}) as never, emit: () => undefined,
      store: { readJobs: async () => ({ ok: false, error: { code: "invalid-state", details: "invalid-data" } }), writeJobs: vi.fn(), appendHistory: vi.fn() },
      logger: { log: (event, fields) => void logs.push({ event, fields }) },
    });
    await broken.start();
    expect(broken.snapshot().jobs).toEqual([]);
    expect(logs).toContainEqual({ event: "host.store-unreadable", fields: { code: "invalid-state", details: "invalid-data" } });
  });
});

describe("PR-31 M1: geschlossene Detailwerte", () => {
  test("Ausnahme mit Session-Pfad: nicht in der Oberfläche, nicht im Store; NEEDS_ATTENTION bleibt nach Neustart, kein Scharfschalten", async () => {
    const { host, clock, events, writes, logs } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    const raw = "page.goto: net::ERR_ABORTED at https://lpis.example/kdcs/bach-s12/A1B2C3/SPP?SPP=1";
    runs[0]?.finish({ phase: "NEEDS_ATTENTION", attention: { reason: "exception", from: "HOLDING", details: raw } });
    await tick();
    await tick();
    await host.persist();
    expect(JSON.stringify(events)).not.toContain("kdcs");
    expect(JSON.stringify(writes)).not.toContain("kdcs");
    for (const event of events) expect(validateEvent(event).ok).toBe(true);
    expect(host.snapshot().jobs[0]).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "exception", details: null } });
    expect(JSON.stringify(logs)).not.toContain("kdcs");
    // Ein danach angelegter Auftrag wird weiter gespeichert (kein Einfrieren).
    await created(host, "900002");
    await host.persist();
    expect(writes.at(-1)?.jobs.map((job) => job.phase)).toEqual(["NEEDS_ATTENTION", "DRAFT"]);
    // Neustart aus dem gespeicherten Stand: NEEDS_ATTENTION bleibt, nichts wird scharf, kein Lauf.
    runs.length = 0;
    const restarted = setup(writes.at(-1)?.jobs ?? [], startAt + 1);
    await restarted.host.start();
    expect(restarted.phaseOf(id)).toBe("NEEDS_ATTENTION");
    expect(restarted.notices("job.rearmed-after-restart")).toHaveLength(0);
    restarted.clock.advanceBy(7200);
    await tick();
    expect(runs).toHaveLength(0);
  });

  test("bekannte Kurzwerte des Kerns bleiben lesbar, Unbekanntes wird null", async () => {
    const { host, clock } = setup();
    const a = await created(host, "900001");
    const b = await created(host, "900002");
    await host.invoke("job.arm", { id: a });
    await host.invoke("job.arm", { id: b });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    runs.find((run) => run.spec.id === a)?.finish({ phase: "NEEDS_ATTENTION", attention: { reason: "layout", from: "HOLDING", details: "NO_TABLE" } });
    runs.find((run) => run.spec.id === b)?.finish({ phase: "NEEDS_ATTENTION", attention: { reason: "layout", from: "HOLDING", details: "Freitext <b>x</b>" } });
    await tick();
    await tick();
    const view = (id: string) => host.snapshot().jobs.find((job) => job.id === id)?.attention;
    expect(view(a)).toEqual({ reason: "layout", details: "NO_TABLE" });
    expect(view(b)).toEqual({ reason: "layout", details: null });
  });
});

describe("PR-31 M2: FIRING wird gespeichert", () => {
  test("Phasen-Rückruf des Kerns (Fake, OR-HOST §3 (b)): jeder Wechsel wird sofort gespeichert", async () => {
    const { Scheduler } = await import("../../src/core/engine/scheduler.js");
    let captured: { onPhase?: (jobId: string, phase: JobState["phase"]) => void } | null = null;
    const { host, clock, writes } = setup(null, opening - 3600, {
      createScheduler: ((deps: ConstructorParameters<typeof Scheduler>[0] & { onPhase?: (jobId: string, phase: JobState["phase"]) => void }) => {
        captured = deps;
        return new Scheduler(deps);
      }) as never,
    });
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    if (captured === null) throw new Error("kein Scheduler");
    const callback = (captured as { onPhase?: (jobId: string, phase: JobState["phase"]) => void }).onPhase;
    // Ohne eigenes persist(): der Rückruf selbst muss das Schreiben auslösen.
    const before = writes.length;
    callback?.(id, "PREFLIGHT");
    await tick();
    expect(writes.length).toBeGreaterThan(before);
    expect(writes.at(-1)?.jobs[0]?.phase).toBe("PREFLIGHT");
    callback?.(id, "FIRING");
    await tick();
    expect(writes.at(-1)?.jobs[0]?.phase).toBe("FIRING");
    expect(() => callback?.("unbekannt", "FIRING")).not.toThrow();
  });

  test("Ersatz ohne Rückruf: ab Z.start der Öffnung gilt FIRING; Absturz → interrupted-while-firing, nie missed", async () => {
    const { host, clock, writes } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    // Kein Ereignis vom Kern: gespeichert ist noch ARMED/HOLDING.
    await host.persist();
    expect(writes.at(-1)?.jobs[0]?.phase).not.toBe("FIRING");
    clock.advanceTo(opening - engineConfig.openingUncertainty);
    await tick();
    await tick();
    await host.persist();
    expect(writes.at(-1)?.jobs[0]?.phase).toBe("FIRING");
    // „Absturz“: Neustart aus dem zuletzt gespeicherten Stand.
    runs.length = 0;
    const restarted = setup(writes.at(-1)?.jobs ?? [], opening + 5);
    await restarted.host.start();
    expect(restarted.phaseOf(id)).toBe("MISSED");
    expect(restarted.notices("job.interrupted-while-firing")).toHaveLength(1);
    expect(restarted.notices("job.missed")).toHaveLength(0);
    expect(runs).toHaveLength(0);
  });
});

describe("PR-31 H1/H2: keine rohen Fehlertexte", () => {
  test("openLogin/loadPlan werfen → geschlossener Code an den Renderer, Protokoll nur mit Fehlerart", async () => {
    const secret = "boom https://lpis.example/kdcs/bach-s12/A1B2C3/";
    const { host, logs } = setup(null, opening - 3600, {
      openLogin: (async () => { throw new Error(secret); }) as never,
      loadPlan: (async () => { throw new TypeError(secret); }) as never,
    });
    await expect(host.invoke("session.openLogin", {})).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
    await expect(host.invoke("plan.load", {})).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
    expect(JSON.stringify(logs)).not.toContain("kdcs");
    expect(logs).toContainEqual({ event: "host.command-failed", fields: { type: "plan.load", error: "TypeError" } });
  });

  test("errorKind wirft nie und gibt keinen Text aus", async () => {
    const { errorKind } = await import("../../src/host/details.js");
    const hostile = new Proxy({}, { getPrototypeOf: () => { throw new Error("x"); } });
    expect(errorKind(hostile)).toBe("unknown");
    expect(errorKind(new RangeError("geheim"))).toBe("RangeError");
    expect(errorKind(Object.assign(new Error("x"), { name: "name mit /kdcs/" }))).toBe("Error");
    expect(errorKind("text /kdcs/1/2/")).toBe("string");
  });
});

describe("Aufwachen aus dem Standby (D-177)", () => {
  test("verschlafener Startpunkt mit verstrichener Öffnung → MISSED mit Alarm, kein nachträglicher Start", async () => {
    const { host, clock, notices, active } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    // Standby: die Uhr springt über Startpunkt und Öffnung, der Wecker kommt erst danach.
    clock.advanceTo(opening + 5);
    await tick();
    host.resume();
    await tick();
    expect(runs).toHaveLength(0);
    expect(host.snapshot().jobs[0]?.phase).toBe("MISSED");
    expect(notices("job.missed")).toHaveLength(1);
    expect(active).toEqual([true, false]);
  });

  test("Aufwachen vor der Öffnung: Lauf startet sofort (Startpunkt überschritten), Feuerfrist entscheidet der Kern", async () => {
    const { host, clock } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(opening - 60);
    await tick();
    host.resume();
    await tick();
    await tick();
    expect(runs.map(({ spec }) => spec.id)).toEqual([id]);
  });
});

describe("LB-OBS1: Log-Ordner öffnen", () => {
  test("app.openLogFolder ruft den Host-Weg; Fehlschlag und fehlender Weg → `unavailable`", async () => {
    let answer = true;
    const { host } = setup(null, opening - 3600, { openLogFolder: (async () => answer) as never });
    await expect(host.invoke("app.openLogFolder", {})).resolves.toEqual({ ok: true, value: {} });
    answer = false;
    await expect(host.invoke("app.openLogFolder", {})).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
    await expect(setup().host.invoke("app.openLogFolder", {})).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
  });
});

describe("UI-5b: Alarm-Befehle der Oberfläche", () => {
  test("alarm.acknowledge und alarm.test gehen an den Alarm-Treiber; ohne Treiber `unavailable`", async () => {
    const calls: unknown[] = [];
    const alarms = { acknowledge: (jobId: string | null) => calls.push(["ack", jobId]), test: () => calls.push(["test"]) };
    const { host } = setup(null, opening - 3600, { alarms: alarms as never });
    await expect(host.invoke("alarm.acknowledge", { jobId: "job-1" })).resolves.toEqual({ ok: true, value: {} });
    await expect(host.invoke("alarm.acknowledge", { jobId: null })).resolves.toEqual({ ok: true, value: {} });
    await expect(host.invoke("alarm.test", {})).resolves.toEqual({ ok: true, value: {} });
    expect(calls).toEqual([["ack", "job-1"], ["ack", null], ["test"]]);
    const bare = setup();
    await expect(bare.host.invoke("alarm.test", {})).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
    await expect(bare.host.invoke("alarm.acknowledge", { jobId: null })).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
  });
});

describe("UI-3-ANSCHLUSS: GP24 G1 (Plan im Host begrenzt), G2 (Löschen bestätigt der Host)", () => {
  const plan = (points: number, groups = 1) => ({
    fetchedAt: opening - 7200,
    planPoints: Array.from({ length: points }, (_, index) => ({
      sppId: `9${String(index).padStart(5, "0")}`, title: `Demo-Planpunkt ${index}`, opensAt: opening,
      groups: Array.from({ length: groups }, (_, group) => ({ lv: `${1000 + group}`, free: 1, capacity: 25, waitlist: null })),
    })),
  });

  test("G2: Host fragt vor dem Löschen; „Behalten“ → cancelled, Auftrag bleibt, nichts geschrieben", async () => {
    const asked: string[] = [];
    let answer = false;
    const { host, writes } = setup(null, opening - 3600, {
      confirmDelete: (async (title: string) => { asked.push(title); return answer; }) as never,
    } as never);
    await host.start();
    const id = await created(host, "900001");
    await tick();
    const before = writes.length;
    expect(await host.invoke("job.delete", { id })).toEqual({ ok: false, error: { code: "cancelled" } });
    expect(host.snapshot().jobs.map((job) => job.id)).toEqual([id]);
    expect(writes).toHaveLength(before);
    expect(asked).toHaveLength(1);
    answer = true;
    expect(await host.invoke("job.delete", { id })).toEqual({ ok: true, value: { id } });
    expect(host.snapshot().jobs).toEqual([]);
  });

  test("G2: während der Rückfrage scharf geschaltet → nicht gelöscht (erneute Prüfung)", async () => {
    let release: (value: boolean) => void = () => undefined;
    const { host } = setup(null, opening - 3600, {
      confirmDelete: (() => new Promise<boolean>((resolve) => { release = resolve; })) as never,
    } as never);
    await host.start();
    const id = await created(host, "900001");
    const pending = host.invoke("job.delete", { id });
    await tick();
    expect((await host.invoke("job.arm", { id })).ok).toBe(true);
    release(true);
    // PR-55 H2: Die Fassungsprüfung steht vor der Laufprüfung; Scharfschalten ist eine neue Fassung → stale (nicht gelöscht).
    expect(await pending).toEqual({ ok: false, error: { code: "stale" } });
    expect(host.snapshot().jobs.map((job) => job.id)).toEqual([id]);
  });

  test("G1: Plan über der Grenze (Planpunkte, Gruppen, Zeitpunkt) → unavailable, laut, Host-Zustand unverändert", async () => {
    const { planLimits } = await import("../../src/shared/app-bridge.js");
    const cases = [plan(planLimits.planPoints + 1), plan(1, planLimits.groupsPerPoint + 1), { ...plan(1), fetchedAt: Number.MAX_VALUE }];
    for (const value of cases) {
      const { host, logs, events } = setup(null, opening - 3600, { loadPlan: (async () => ({ ok: true, value })) as never });
      await expect(host.invoke("plan.load", {})).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
      expect(logs).toContainEqual({ event: "host.plan-rejected", fields: {} });
      expect(host.snapshot().plan).toBeNull();
      expect(events.filter((event) => event.type === "plan.updated")).toEqual([]);
    }
    const ok = setup(null, opening - 3600, { loadPlan: (async () => ({ ok: true, value: plan(planLimits.planPoints) })) as never });
    expect((await ok.host.invoke("plan.load", {})).ok).toBe(true);
  });
});

describe("GP32 (UI-3-ANSCHLUSS-N1): F3 bestätigte Fassung, F4 darstellbare Zeitpunkte, F5 synthetische Signatur", () => {
  test("F3: während der Rückfrage bearbeitet → stale, nichts gelöscht, die neue Fassung bleibt", async () => {
    let release: (value: boolean) => void = () => undefined;
    const { host, logs } = setup(null, opening - 3600, {
      confirmDelete: (() => new Promise<boolean>((resolve) => { release = resolve; })) as never,
    } as never);
    await host.start();
    const id = await created(host, "900001");
    const pending = host.invoke("job.delete", { id });
    await tick();
    expect((await host.invoke("job.update", { id, draft: { ...draft("900001"), groups: ["9002"] } })).ok).toBe(true);
    release(true);
    expect(await pending).toEqual({ ok: false, error: { code: "stale" } });
    expect(host.snapshot().jobs.map((job) => [job.id, job.groups])).toEqual([[id, ["9002"]]]);
    expect(logs).toContainEqual({ event: "host.delete-stale", fields: { job: id } });
    // Unverändert bestätigt → gelöscht.
    const again = host.invoke("job.delete", { id });
    await tick();
    release(true);
    expect(await again).toEqual({ ok: true, value: { id } });
  });

  test("F4: undarstellbarer Zeitpunkt beim Anlegen/Ändern → invalid-payload (auch ohne IPC-Prüfung)", async () => {
    const { planLimits } = await import("../../src/shared/app-bridge.js");
    const { host } = setup();
    const tooLate = planLimits.maxInstantSec + 1;
    expect(await host.invoke("job.create", { draft: draft("900001", tooLate) })).toEqual({ ok: false, error: { code: "invalid-payload" } });
    const id = await created(host, "900001");
    expect(await host.invoke("job.update", { id, draft: draft("900001", tooLate) })).toEqual({ ok: false, error: { code: "invalid-payload" } });
    expect(host.snapshot().jobs[0]?.opensAt).toBe(opening);
  });

  test("F4: Altbestand mit undarstellbarem Zeitpunkt → Entwurf ohne Öffnung, laut, nie scharf", async () => {
    const stored: StoredJob = {
      id: "job-alt", sppId: "900001", title: "Demo-Planpunkt", groups: ["9001"], waitlist: "firstChoice", opensAt: 1e15,
      opensAtSource: "manual", armedAt: opening - 7200, phase: "ARMED", immediate: false, attention: null, outcome: null,
    };
    const { host, logs, notices } = setup([stored]);
    await host.start();
    expect(host.snapshot().jobs[0]).toMatchObject({ id: "job-alt", opensAt: null, phase: "DRAFT" });
    expect(logs).toContainEqual({ event: "host.opens-at-unrepresentable", fields: { job: "job-alt" } });
    expect(notices("job.guard-failed")).toHaveLength(1);
    expect(runs).toHaveLength(0);
  });

  test("F5 (D-250): Live-Modus → jedes Scharfschalten fragt den Hauptprozess; bestätigt → scharf mit dauerhaftem Hinweis, geplant wird nur der bestätigte", async () => {
    const asked: string[] = [];
    const { host, clock } = setup(null, opening - 3600, { confirmSynthetic: (async (title: string) => { asked.push(title); return true; }) as never }, false);
    await host.start();
    const first = await created(host, "900001");
    const second = await created(host, "900002");
    const armed = await host.invoke("job.arm", { id: first });
    expect(armed.ok && armed.value.phase).toBe("ARMED");
    expect(armed.ok && armed.value.hints).toContain("synthetic-signature");
    // Je Scharfschalten, nicht je Sitzung: der zweite Auftrag fragt erneut.
    const next = await host.invoke("job.arm", { id: second });
    expect(next.ok && next.value.hints).toContain("synthetic-signature");
    expect(asked).toHaveLength(2);
    // Entwürfe tragen den Hinweis nicht (er gilt für scharfe Aufträge).
    expect((await host.invoke("job.disarm", { id: second })).ok).toBe(true);
    expect(host.snapshot().jobs.find((job) => job.id === second)?.hints).not.toContain("synthetic-signature");
    // Erneutes Scharfschalten nach dem Entschärfen fragt wieder.
    expect((await host.invoke("job.arm", { id: second })).ok).toBe(true);
    expect(asked).toHaveLength(3);
    expect((await host.invoke("job.disarm", { id: second })).ok).toBe(true);
    clock.advanceTo(startAt);
    await tick();
    await tick();
    expect(runs.map((run) => run.spec.id)).toEqual([first]);
  });

  test("F5: ohne Bestätigung plant der Host nichts, auch nicht zum Startpunkt", async () => {
    const { host, clock } = setup(null, opening - 3600, {}, false);
    await host.start();
    const id = await created(host, "900001");
    expect((await host.invoke("job.arm", { id })).ok).toBe(false);
    clock.advanceTo(startAt);
    await tick();
    await tick();
    expect(runs).toHaveLength(0);
    expect(host.snapshot().jobs[0]?.phase).toBe("DRAFT");
  });

  test("F5: Testmodus (fake) → keine Rückfrage, kein Hinweis", async () => {
    const { host } = setup(null, opening - 3600, { env: { PLATZHIRSCH_TESTNETZ: "sperren" }, lpisBaseUrl: "http://127.0.0.1:4173/" }, false);
    const id = await created(host, "900001");
    const armed = await host.invoke("job.arm", { id });
    expect(armed.ok && armed.value.phase).toBe("ARMED");
    expect(armed.ok && armed.value.hints).not.toContain("synthetic-signature");
  });

  test("F5: Warnung des Kerns beim Scharfschalten erreicht die Oberfläche als Hinweis (info), nicht als Vollbild-Alarm; ein verhinderter Klick bleibt Alarm", async () => {
    const { host, clock, events } = setup();
    const id = await created(host, "900001");
    await host.invoke("job.arm", { id });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    const run = runs[0];
    if (!run) throw new Error("kein Lauf");
    run.deps.sink?.report({ kind: "notify", source: "job", jobId: id, level: "alarm", code: "job.synthetic-signature-live" });
    run.deps.sink?.report({ kind: "notify", source: "job", jobId: id, level: "alarm", code: "job.click-synthetic-signature" });
    const levels = events.flatMap((event) => (event.type === "notify" ? [[event.notice.code, event.notice.level]] : []));
    expect(levels).toContainEqual(["job.synthetic-signature-live", "info"]);
    expect(levels).not.toContainEqual(["job.synthetic-signature-live", "alarm"]);
    expect(levels).toContainEqual(["job.click-synthetic-signature", "alarm"]);
  });
});

describe("GP33 (UI-3-ANSCHLUSS-N2): F3 jeder Lauf ist eine neue Fassung", () => {
  test("F3: Jetzt anmelden läuft und endet während des Löschdialogs → stale, Auftrag samt Ergebnis bleibt", async () => {
    let release: (value: boolean) => void = () => undefined;
    const { host } = setup(null, opening - 3600, {
      confirmDelete: (() => new Promise<boolean>((resolve) => { release = resolve; })) as never,
    } as never);
    await host.start();
    const id = await created(host, "900001");
    const pending = host.invoke("job.delete", { id });
    await tick();
    expect((await host.invoke("job.runNow", { id })).ok).toBe(true);
    await tick();
    const run = runs[0];
    if (!run) throw new Error("kein Lauf");
    run.finish({ phase: "GAVE_UP" });
    await tick();
    await tick();
    release(true);
    expect(await pending).toEqual({ ok: false, error: { code: "stale" } });
    expect(host.snapshot().jobs.map((job) => job.id)).toEqual([id]);
  });

  test("PR-55 H2: Jetzt anmelden startet während des Löschdialogs, ohne Phasenwechsel aus dem Kern und ohne Laufende → stale", async () => {
    let release: (value: boolean) => void = () => undefined;
    const { host } = setup(null, opening - 3600, {
      confirmDelete: (() => new Promise<boolean>((resolve) => { release = resolve; })) as never,
    } as never);
    await host.start();
    const id = await created(host, "900001");
    const pending = host.invoke("job.delete", { id });
    await tick();
    expect((await host.invoke("job.runNow", { id })).ok).toBe(true);
    // Sofort bestätigen: kein Kern-Rückruf, kein finishJob – nur runNow selbst kann die Fassung erhöht haben.
    release(true);
    expect(await pending).toEqual({ ok: false, error: { code: "stale" } });
    expect(host.snapshot().jobs.map((job) => job.id)).toEqual([id]);
  });
});

describe("D-250 (OR-ANSCHLUSS F5): Bestätigung „synthetische Signatur“ nur aus dem Hauptprozess", () => {
  const live = (confirm?: (title: string) => Promise<boolean>) =>
    setup(null, opening - 3600, confirm ? { confirmSynthetic: confirm as never } : {}, false);
  const fromWindow: IpcSenderEvent = { sender: { id: 7 }, senderFrame: { url: "file:///app/dist/renderer/index.html" } };

  test("A1: Dialog genau einmal je job.arm; ohne Ergebnis „bestätigt“ nie scharf (kein Dialog, Fehler, false, Nicht-Boolean)", async () => {
    let calls = 0;
    const { host } = live(async () => { calls += 1; return true; });
    await host.start();
    const id = await created(host, "900001");
    expect((await host.invoke("job.arm", { id })).ok).toBe(true);
    expect(calls).toBe(1);
    for (const dialog of [undefined, async () => false, async () => { throw new Error("Dialog"); }, async () => 1 as unknown as boolean]) {
      runs.length = 0;
      const { host: other, clock } = live(dialog);
      await other.start();
      const job = await created(other, "900001");
      const reply = await other.invoke("job.arm", { id: job }).catch(() => ({ ok: false }));
      expect(reply.ok).toBe(false);
      expect(other.snapshot().jobs[0]?.phase).toBe("DRAFT");
      clock.advanceTo(startAt);
      await tick();
      await tick();
      expect(runs).toHaveLength(0);
    }
  });

  test("A2: job.arm mit zusätzlichem confirmed/Token über IPC → invalid-payload, kein Dialog, nicht scharf", async () => {
    let calls = 0;
    const { host } = live(async () => { calls += 1; return true; });
    await host.start();
    const id = await created(host, "900001");
    const handlers = new Map<string, (event: IpcSenderEvent, message: unknown) => Promise<unknown>>();
    installIpc({ handle: (channel: string, listener: never) => void handlers.set(channel, listener), removeHandler: () => undefined }, {
      host, trusted: mainWindowSender(() => 7), target: () => null,
    });
    const handle = handlers.get(ipcChannels.invoke);
    if (!handle) throw new Error("kein Handler");
    for (const extra of [{ confirmed: true }, { confirmSynthetic: true }, { confirmSynthetic: "0b9e6f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c" }, { token: "0b9e6f1c" }]) {
      expect(await handle(fromWindow, { type: "job.arm", payload: { id, ...extra } })).toEqual({ ok: false, error: { code: "invalid-payload" } });
    }
    expect(calls).toBe(0);
    expect(host.snapshot().jobs[0]?.phase).toBe("DRAFT");
    // Ohne Zusatz: der normale Weg mit Dialog.
    expect(await handle(fromWindow, { type: "job.arm", payload: { id } })).toMatchObject({ ok: true });
    expect(calls).toBe(1);
  });

  test("A3: Abbrechen bzw. Dialog geschlossen → nicht scharf, job.arm-cancelled, Antwort cancelled ohne Token", async () => {
    const { host, notices, logs } = live(async () => false);
    await host.start();
    const id = await created(host, "900001");
    const reply = await host.invoke("job.arm", { id });
    expect(reply).toEqual({ ok: false, error: { code: "cancelled" } });
    expect(JSON.stringify(reply)).not.toMatch(/token/i);
    expect(host.snapshot().jobs[0]?.phase).toBe("DRAFT");
    expect(notices("job.arm-cancelled")).toHaveLength(1);
    expect(logs).toContainEqual({ event: "host.arm-cancelled", fields: { job: id, reason: "not-confirmed" } });
  });

  test("A4: Fassung ändert sich während des offenen Dialogs → nach Bestätigung trotzdem abgelehnt (stale), nicht scharf", async () => {
    let release: (value: boolean) => void = () => undefined;
    const { host, notices, clock } = live(() => new Promise<boolean>((resolve) => { release = resolve; }));
    await host.start();
    const id = await created(host, "900001");
    const pending = host.invoke("job.arm", { id });
    await tick();
    expect((await host.invoke("job.update", { id, draft: { ...draft("900001"), groups: ["9002"] } })).ok).toBe(true);
    release(true);
    expect(await pending).toEqual({ ok: false, error: { code: "stale" } });
    expect(host.snapshot().jobs[0]?.phase).toBe("DRAFT");
    expect(notices("job.arm-cancelled")).toHaveLength(1);
    clock.advanceTo(startAt);
    await tick();
    await tick();
    expect(runs).toHaveLength(0);
  });

  test("A4b: gezeigte Fassung veraltet → stale ohne Dialog; während des Dialogs gelöscht → nicht scharf", async () => {
    let calls = 0;
    let release: (value: boolean) => void = () => undefined;
    const { host } = live(() => { calls += 1; return new Promise<boolean>((resolve) => { release = resolve; }); });
    await host.start();
    const id = await created(host, "900001");
    const shown = host.snapshot().jobs[0]?.revision ?? 0;
    expect((await host.invoke("job.update", { id, draft: { ...draft("900001"), groups: ["9002"] } })).ok).toBe(true);
    expect(await host.invoke("job.arm", { id, revision: shown })).toEqual({ ok: false, error: { code: "stale" } });
    expect(calls).toBe(0);
    const pending = host.invoke("job.arm", { id });
    await tick();
    expect((await host.invoke("job.delete", { id })).ok).toBe(true);
    release(true);
    expect((await pending).ok).toBe(false);
    expect(host.snapshot().jobs).toHaveLength(0);
  });

  test("A5: erkundete Signatur (Testmodus fake) → kein Dialog, scharf", async () => {
    let calls = 0;
    const { host } = setup(null, opening - 3600, {
      env: { PLATZHIRSCH_TESTNETZ: "sperren" }, lpisBaseUrl: "http://127.0.0.1:4173/",
      confirmSynthetic: (async () => { calls += 1; return false; }) as never,
    }, false);
    const id = await created(host, "900001");
    const armed = await host.invoke("job.arm", { id });
    expect(armed.ok && armed.value.phase).toBe("ARMED");
    expect(calls).toBe(0);
  });

  test("A6: Renderer kann sich nicht selbst bestätigen – zweite Anfrage mit zurückgegebenem Token/Flag schaltet nicht scharf", async () => {
    let calls = 0;
    const { host } = live(async () => { calls += 1; return false; });
    await host.start();
    const id = await created(host, "900001");
    const first = await host.invoke("job.arm", { id }) as { ok: boolean; error?: { token?: string } };
    expect(first.ok).toBe(false);
    // Stand 4883281: Antwort trug ein Token, das die zweite Anfrage scharf schaltete.
    const token = first.error?.token ?? "0b9e6f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c";
    const second = await host.invoke("job.arm", { id, confirmSynthetic: token } as never);
    expect(second.ok).toBe(false);
    expect(host.snapshot().jobs[0]?.phase).toBe("DRAFT");
    expect(calls).toBe(2);
  });
});

describe("GP37 A5 (UI-3-ANSCHLUSS-N5): Live-Modus – erkundete Signatur ohne Dialog, synthetische mit Dialog", () => {
  /** Erkundete Signaturen nur für die Dauer eines Tests ergänzen (gleiches Array, das Host und Kern lesen). */
  async function withExplored<T>(actions: readonly ClickSignature["action"][], body: () => Promise<T>): Promise<T> {
    const list = clickSignatures as ClickSignature[];
    const before = list.length;
    for (const action of actions) {
      list.push({ formPrefix: action === "register" ? "LVA_" : "WLADD_", tag: "button", type: "submit", label: "Demo", action, quelle: "erkundung" });
    }
    try {
      return await body();
    } finally {
      list.splice(before);
    }
  }
  const counting = () => {
    const asked: string[] = [];
    const harness = setup(null, opening - 3600, { confirmSynthetic: (async (title: string) => { asked.push(title); return true; }) as never }, false);
    return { ...harness, asked };
  };

  test("Live, alle Zielaktionen erkundet (Anmelden und Warteliste) → kein Dialog, scharf, kein Hinweis", async () => {
    await withExplored(["register", "waitlist"], async () => {
      const { host, asked } = counting();
      await host.start();
      const id = await created(host, "900001");
      const armed = await host.invoke("job.arm", { id });
      expect(armed.ok && armed.value.phase).toBe("ARMED");
      expect(armed.ok && armed.value.hints).not.toContain("synthetic-signature");
      expect(asked).toEqual([]);
    });
  });

  test("Live, nur Anmelden erkundet, Warteliste aktiv → Dialog (die Warteliste ist noch synthetisch)", async () => {
    await withExplored(["register"], async () => {
      const { host, asked } = counting();
      await host.start();
      const id = await created(host, "900001");
      expect((await host.invoke("job.arm", { id })).ok).toBe(true);
      expect(asked).toHaveLength(1);
    });
  });

  test("Live, nur Anmelden erkundet, ohne Warteliste → kein Dialog", async () => {
    await withExplored(["register"], async () => {
      const { host, asked } = counting();
      await host.start();
      const reply = await host.invoke("job.create", { draft: { ...draft("900001"), waitlist: "none" } });
      if (!reply.ok) throw new Error(reply.error.code);
      expect((await host.invoke("job.arm", { id: reply.value.id })).ok).toBe(true);
      expect(asked).toEqual([]);
    });
  });

  test("Live, synthetische Signatur (Auslieferungsstand) → Dialog genau einmal, danach scharf mit Hinweis", async () => {
    expect(clickSignatures.every((signature) => signature.quelle === "synthetisch")).toBe(true);
    const { host, asked } = counting();
    await host.start();
    const id = await created(host, "900001");
    const armed = await host.invoke("job.arm", { id });
    expect(armed.ok && armed.value.hints).toContain("synthetic-signature");
    expect(asked).toHaveLength(1);
  });
});

describe("LB-VORLAUF (D-346): Vorlauf je Auftrag vom Entwurf bis zum JobSpec", () => {
  test("Entwurf mit ausdrücklich −2 s: Ansicht, Speicher und JobSpec tragen den Wert; ohne Angabe fehlt er (Standard −2 s, D-348)", async () => {
    const { host, clock, writes, events } = setup();
    const reply = await host.invoke("job.create", { draft: { ...draft("900001"), arrivalOffset: -2 } });
    if (!reply.ok) throw new Error(reply.error.code);
    const plain = await created(host, "900002", opening + 60);
    expect(reply.value.arrivalOffset).toBe(-2);
    expect(host.snapshot().jobs.find((job) => job.id === plain)).not.toHaveProperty("arrivalOffset");
    await host.persist();
    expect(writes.at(-1)?.jobs.find((job) => job.id === reply.value.id)?.arrivalOffset).toBe(-2);
    await host.invoke("job.arm", { id: reply.value.id });
    await host.invoke("job.arm", { id: plain });
    clock.advanceTo(startAt + 60);
    await tick();
    await tick();
    expect(runs.find(({ spec }) => spec.id === reply.value.id)?.spec.arrivalOffset).toBe(-2);
    expect(runs.find(({ spec }) => spec.id === plain)?.spec).not.toHaveProperty("arrivalOffset");
    for (const event of events) expect(validateEvent(event)).toEqual({ ok: true, value: event });
  });

  test("zwei Aufträge derselben Öffnung mit verschiedenem Vorlauf → der zweite läuft nicht mit, laut (job.arrival-mismatch)", async () => {
    const { host, clock, notices, phaseOf } = setup();
    // D-348: Standard ist −2 s; der erste Auftrag weicht ausdrücklich ab (−1,5 s), der zweite nutzt den Standard.
    const first = await host.invoke("job.create", { draft: { ...draft("900001"), arrivalOffset: -1.5 } });
    if (!first.ok) throw new Error(first.error.code);
    const second = await created(host, "900002");
    await host.invoke("job.arm", { id: first.value.id });
    await host.invoke("job.arm", { id: second });
    clock.advanceTo(startAt);
    await tick();
    await tick();
    expect(runs.map(({ spec }) => spec.id)).toEqual([first.value.id]);
    expect(phaseOf(second)).toBe("DRAFT");
    expect(notices("job.arrival-mismatch").length).toBeGreaterThanOrEqual(1);
  });

  test("gespeicherter Auftrag mit Vorlauf wird wiederhergestellt und behält ihn", async () => {
    const stored: StoredJob = {
      id: "job-7", sppId: "900001", title: "X", groups: ["9001"], waitlist: "firstChoice", opensAt: opening, opensAtSource: "manual",
      arrivalOffset: -1.5, armedAt: null, phase: "DRAFT", immediate: false, attention: null, outcome: null,
    };
    const { host } = setup([stored]);
    await host.start();
    expect(host.snapshot().jobs[0]?.arrivalOffset).toBe(-1.5);
  });
});
