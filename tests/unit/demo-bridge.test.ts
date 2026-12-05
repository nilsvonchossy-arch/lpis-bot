import { describe, expect, test, vi } from "vitest";
import type { EngineNotice } from "../../src/core/ports.js";
import { createDemoBridge, demoAlert, demoNow } from "../../src/renderer/demo-bridge.js";
import { texts } from "../../src/renderer/texte.js";
import {
  appCommandTypes,
  appEventTypes,
  maxJobsPerOpeningDefault,
  toAppEvent,
  type AppEvent,
  type AppSnapshot,
  type JobDraft,
} from "../../src/shared/app-bridge.js";

/**
 * Text-Schlüssel, die erst mit LB-40c-A (agent/worker-3-40c) in texte.ts stehen. Nach dem Merge leeren; dann
 * prüft der Test für jeden Demo-Code einen vorhandenen Text.
 */
// Seit LB-40c-A (fa657cc) stehen alle Schlüssel in texte.ts; die Vorgriffsliste ist leer.
const awaitingLb40cA = new Set<string>();

function hasText(code: string): boolean {
  return Object.hasOwn(texts.notify, code) || awaitingLb40cA.has(code);
}

async function snapshot(bridge = createDemoBridge()): Promise<AppSnapshot> {
  const reply = await bridge.invoke("app.snapshot", {});
  if (!reply.ok) {
    throw new Error(reply.error.code);
  }
  return reply.value;
}

function record(bridge = createDemoBridge()): { readonly bridge: ReturnType<typeof createDemoBridge>; readonly events: AppEvent[] } {
  const events: AppEvent[] = [];
  bridge.subscribe((event) => events.push(event));
  return { bridge, events };
}

describe("Demo-Daten (alle Zustände)", () => {
  test("enthält jede Kartenart aus 05 §3.5 und OR-UI1 §3", async () => {
    const { jobs } = await snapshot();
    const phases = new Set(jobs.map((job) => job.phase));
    for (const phase of [
      "DRAFT", "READY", "ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "REGISTERED", "WAITLISTED", "UNCLEAR",
      "GAVE_UP", "NEEDS_ATTENTION", "MISSED",
    ]) {
      expect(phases, phase).toContain(phase);
    }
    const waitlisted = jobs.find((job) => job.phase === "WAITLISTED");
    expect(waitlisted?.outcome?.position).toEqual({ position: 3, total: 14 });
    const unclear = jobs.find((job) => job.phase === "UNCLEAR");
    expect(unclear?.outcome?.alert).toBe(demoAlert);
    expect(unclear?.lastNotice?.level).toBe("alarm");
    expect(jobs.some((job) => job.attention?.reason === "started-too-late" && job.hints.includes("too-close"))).toBe(true);
    expect(jobs.some((job) => job.hints.includes("opening-full"))).toBe(true);
  });

  test("Fünfergrenze: eine Öffnung hat genau die Höchstzahl aktiver Aufträge", async () => {
    const { limits } = await snapshot();
    expect(limits.maxJobsPerOpening).toBe(maxJobsPerOpeningDefault);
    expect(limits.openings.some((opening) => opening.jobs === maxJobsPerOpeningDefault)).toBe(true);
    expect(limits.openings.every((opening) => opening.jobs <= maxJobsPerOpeningDefault)).toBe(true);
  });

  test("jeder Meldungscode der Demo hat einen Text in texte.ts (P-004, AC-22)", async () => {
    const { bridge, events } = record();
    const { jobs } = await snapshot(bridge);
    await bridge.invoke("job.arm", { id: "demo-full" });
    await bridge.invoke("job.disarm", { id: "demo-armed-1" });
    await bridge.invoke("job.stop", { id: "demo-firing" });
    await bridge.invoke("session.openLogin", {});
    const codes = [
      ...jobs.flatMap((job) => job.lastNotice ? [job.lastNotice.code] : []),
      ...jobs.flatMap((job) => job.attention ? [job.attention.reason === "started-too-late" ? "job.started-too-late" : `job.attention.${job.attention.reason}`] : []),
      ...events.flatMap((event) => event.type === "notify" ? [event.notice.code] : []),
    ];
    expect(codes.length).toBeGreaterThan(10);
    expect(codes.filter((code) => !hasText(code))).toEqual([]);
  });

  test("Gegenprobe: ein Code ohne Text fällt auf", () => {
    expect(hasText("job.demo-ohne-text")).toBe(false);
  });

  test("enthält keine echten Daten (P-003)", async () => {
    // Nur Zeichenketten prüfen: Zeitpunkte sind Zahlen und hätten sonst 10 Ziffern.
    const strings = JSON.stringify(await snapshot(), (_key, value: unknown) => typeof value === "number" ? 0 : value);
    expect(strings).not.toMatch(/wu\.ac\.at|https?:|@|kdcs|h?\d{7,8}/i);
    const { jobs, plan } = await snapshot();
    for (const job of jobs) {
      expect(job.title).toMatch(/^Demo-Kurs /);
      expect(job.groups.every((lv) => /^9\d{3}$/.test(lv))).toBe(true);
    }
    expect(plan?.planPoints.every((point) => point.title.startsWith("Demo-Kurs "))).toBe(true);
    expect(demoAlert).toMatch(/^Demo-Text:/);
  });

  test("Szenario „leer“ für den ersten Start", async () => {
    const empty = await snapshot(createDemoBridge({ scenario: "leer" }));
    expect(empty.jobs).toEqual([]);
    expect(empty.plan).toBeNull();
    expect(empty.session.phase).toBe("LOGGED_OUT");
    expect(empty.clock.serverOffset).toBeNull();
  });
});

describe("Befehle", () => {
  const draft: JobDraft = { sppId: "900102", groups: ["9111", "9112"], waitlist: "firstChoice", opensAt: null };

  test("anlegen, ändern, scharf, entschärfen, löschen", async () => {
    const { bridge, events } = record();
    const created = await bridge.invoke("job.create", { draft });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value).toMatchObject({ phase: "READY", opensAtSource: "page", title: "Demo-Kurs B · Methoden" });

    const manual = demoNow + 3600;
    const updated = await bridge.invoke("job.update", { id: created.value.id, draft: { ...draft, opensAt: manual } });
    expect(updated.ok && updated.value.opensAtSource).toBe("manual");

    const armed = await bridge.invoke("job.arm", { id: created.value.id });
    expect(armed.ok && armed.value.phase).toBe("ARMED");
    expect((await bridge.invoke("job.delete", { id: created.value.id })).ok).toBe(false);

    const disarmed = await bridge.invoke("job.disarm", { id: created.value.id });
    expect(disarmed.ok && disarmed.value.phase).toBe("READY");
    expect(await bridge.invoke("job.delete", { id: created.value.id })).toEqual({ ok: true, value: { id: created.value.id } });

    expect(events.map((event) => event.type)).toEqual([
      "job.changed", "job.changed", "job.changed", "limits.changed", "job.changed", "notify", "limits.changed", "job.removed",
      "limits.changed",
    ]);
  });

  test("Validierung meldet Probleme je Feld", async () => {
    const bridge = createDemoBridge();
    expect(await bridge.invoke("job.create", { draft: { ...draft, sppId: "000000", groups: [] } })).toEqual({
      ok: false, error: { code: "guard-failed", problems: ["plan-point-missing", "no-groups", "no-opening"] },
    });
    await bridge.invoke("job.create", { draft });
    expect(await bridge.invoke("job.create", { draft })).toEqual({
      ok: false, error: { code: "guard-failed", problems: ["plan-point-conflict"] },
    });
  });

  test("Fünfergrenze: der sechste Auftrag wird abgelehnt und laut gemeldet", async () => {
    const { bridge, events } = record();
    const reply = await bridge.invoke("job.arm", { id: "demo-full" });
    expect(reply).toEqual({
      ok: false, error: { code: "opening-full", opensAt: demoNow + 12 * 60 + 41, limit: maxJobsPerOpeningDefault },
    });
    expect(events).toContainEqual({
      type: "notify", notice: { source: "job", jobId: "demo-full", level: "alarm", code: "job.opening-full" },
    });
  });

  test("zu knapp vor der Öffnung: scharf mit Hinweis too-close", async () => {
    const bridge = createDemoBridge();
    const created = await bridge.invoke("job.create", { draft: { ...draft, opensAt: demoNow + 30 } });
    if (!created.ok) throw new Error(created.error.code);
    const armed = await bridge.invoke("job.arm", { id: created.value.id });
    expect(armed.ok && armed.value.hints).toEqual(["too-close"]);
  });

  test("Jetzt anmelden nur aus READY, MISSED oder NEEDS_ATTENTION", async () => {
    const bridge = createDemoBridge();
    const missed = await bridge.invoke("job.runNow", { id: "demo-missed" });
    expect(missed.ok && missed.value).toMatchObject({ phase: "FIRING", immediate: true });
    const tooLate = await bridge.invoke("job.runNow", { id: "demo-too-late" });
    expect(tooLate.ok && tooLate.value.attention).toBeNull();
    expect(await bridge.invoke("job.runNow", { id: "demo-registered" })).toEqual({
      ok: false, error: { code: "invalid-transition", phase: "REGISTERED" },
    });
  });

  test("Stoppen während der Anmeldung; Entschärfen dort abgelehnt", async () => {
    const { bridge, events } = record();
    expect(await bridge.invoke("job.disarm", { id: "demo-firing" })).toEqual({
      ok: false, error: { code: "invalid-transition", phase: "FIRING" },
    });
    const stopped = await bridge.invoke("job.stop", { id: "demo-firing" });
    expect(stopped.ok && stopped.value.lastNotice).toEqual({ level: "info", code: "job.stopped-by-user" });
    expect(events.some((event) => event.type === "notify" && event.notice.code === "job.stopped-by-user")).toBe(true);
  });

  test("unbekannte Auftragskennung", async () => {
    expect(await createDemoBridge().invoke("job.arm", { id: "fehlt" })).toEqual({
      ok: false, error: { code: "unknown-job", id: "fehlt" },
    });
  });

  test("Login und Studienplan", async () => {
    const { bridge, events } = record(createDemoBridge({ scenario: "leer" }));
    expect(await bridge.invoke("session.openLogin", {})).toEqual({ ok: true, value: { phase: "LOGGED_IN", since: demoNow } });
    const plan = await bridge.invoke("plan.load", {});
    expect(plan.ok && plan.value.planPoints.length).toBe(4);
    expect(events.map((event) => event.type)).toEqual(["session.changed", "notify", "plan.updated"]);
  });

  test("Abmelden vom Ereignisstrom; ein fehlerhafter Zuhörer schneidet andere nicht ab", async () => {
    const bridge = createDemoBridge();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seen: string[] = [];
    bridge.subscribe(() => {
      throw new Error("kaputt");
    });
    const stop = bridge.subscribe((event) => seen.push(event.type));
    await bridge.invoke("session.openLogin", {});
    stop();
    await bridge.invoke("plan.load", {});
    expect(seen).toEqual(["session.changed", "notify"]);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  test("jeder Befehl des Vertrags wird beantwortet", async () => {
    const bridge = createDemoBridge();
    for (const type of appCommandTypes) {
      const payload = type === "job.create" ? { draft } : type === "job.update" ? { id: "demo-ready", draft } :
        type.startsWith("job.") ? { id: "demo-ready" } : {};
      // Schleife über alle Befehle; die Nutzlast ist je Typ oben passend gewählt.
      const reply = await bridge.invoke(type, payload);
      expect(typeof reply.ok, type).toBe("boolean");
    }
  });
});

describe("toAppEvent (Spiegel der EngineNotice)", () => {
  test("bildet jede Art ab", () => {
    const notify: EngineNotice = { kind: "notify", source: "session", jobId: null, level: "alarm", code: "session.expired" };
    expect(toAppEvent(notify)).toEqual([
      { type: "notify", notice: { source: "session", jobId: null, level: "alarm", code: "session.expired" } },
    ]);
    const clock: EngineNotice = { kind: "clock-warnings", measuredAt: 5, warnings: ["clock-drift"], visible: ["clock-drift"], alarm: true };
    expect(toAppEvent(clock, 0.3)).toEqual([
      { type: "clock.changed", clock: { measuredAt: 5, warnings: ["clock-drift"], visible: ["clock-drift"], alarm: true }, serverOffset: 0.3 },
    ]);
    const finished: EngineNotice = { kind: "job-finished", jobId: "j", outcome: "WAITLISTED", lv: "9001", alert: null, clockWarnings: [] };
    expect(toAppEvent(finished)).toEqual([
      { type: "job.finished", result: { jobId: "j", outcome: "WAITLISTED", lv: "9001", alert: null, clockWarnings: [] } },
    ]);
  });

  test("unbekanntes Ergebnis wird UNCLEAR mit Alarm (L5, AC-09)", () => {
    const finished: EngineNotice = { kind: "job-finished", jobId: "j", outcome: "SOMETHING", lv: null, alert: "x", clockWarnings: [] };
    expect(toAppEvent(finished)).toEqual([
      { type: "job.finished", result: { jobId: "j", outcome: "UNCLEAR", lv: null, alert: "x", clockWarnings: [] } },
      { type: "notify", notice: { source: "job", jobId: "j", level: "alarm", code: "job.outcome.UNCLEAR" } },
    ]);
  });

  test("Ereignis- und Befehlslisten sind vollständig und eindeutig", () => {
    // Typprüfung: fehlt ein Typ in der Liste, ist `Missing…` nicht `never` und die Zuweisung schlägt fehl.
    type MissingEvents = Exclude<AppEvent["type"], (typeof appEventTypes)[number]>;
    type MissingCommands = Exclude<Parameters<ReturnType<typeof createDemoBridge>["invoke"]>[0], (typeof appCommandTypes)[number]>;
    const complete: [MissingEvents, MissingCommands] extends [never, never] ? true : false = true;
    expect(complete).toBe(true);
    expect(new Set(appEventTypes).size).toBe(appEventTypes.length);
    expect(new Set(appCommandTypes).size).toBe(appCommandTypes.length);
  });
});
