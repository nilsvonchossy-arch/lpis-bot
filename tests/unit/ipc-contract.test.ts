import { expect, expectTypeOf, test, vi } from "vitest";
import type { AppCommandError, AppCommands, AppCommandType, AppEvent } from "../../src/shared/app-bridge.js";
import { appCommandTypes, appEventTypes } from "../../src/shared/app-bridge.js";
import { contractMatches, validateCommand, validateEvent, validateReply } from "../../src/shared/ipc-contract.js";
import { createDemoBridge } from "../../src/renderer/demo-bridge.js";

/**
 * D-179 (UI-3-H4): `ipc-contract.ts` prüft zur Laufzeit die Typen aus `app-bridge.ts`. Umgestellt von der alten Skizze
 * (LB-T2a), deren Befehle und Ereignisse es im Vertrag nicht mehr gibt; die Guard-Eigenschaften (geschlossene Objekte,
 * keine Getter, unbekannte Typen, Hülle) sind unverändert geprüft.
 */
const draft = { sppId: "900001", groups: ["9001", "9002"], waitlist: "none", opensAt: null } as const;
const badEmpty = { unexpected: true };

const commandCases: { [C in AppCommandType]: readonly [AppCommands[C]["payload"], unknown] } = {
  "app.snapshot": [{}, badEmpty],
  "job.create": [{ draft }, { draft: { ...draft, groups: ["9001", "9001"] } }],
  "job.update": [{ id: "job-1", draft: { ...draft, opensAt: 1_800_000_000 } }, { id: "job-1", draft: { ...draft, opensAt: Infinity } }],
  "job.delete": [{ id: "job-1" }, { id: "../job-1" }],
  "job.arm": [{ id: "job-1" }, { id: 1 }],
  "job.disarm": [{ id: "job-1" }, { id: "" }],
  "job.stop": [{ id: "job-1" }, { id: "job-1", force: true }],
  "job.runNow": [{ id: "job-1" }, {}],
  "session.openLogin": [{}, badEmpty],
  "plan.load": [{}, badEmpty],
  // UI-5b: Bestätigung trägt nur eine Auftrags-ID oder null; der Testalarm nichts.
  "alarm.acknowledge": [{ jobId: "job-1" }, { jobId: "/kdcs/1/2" }],
  "alarm.test": [{}, badEmpty],
  "app.openLogFolder": [{}, badEmpty],
};

test("Typprüfung: Guards und App-Bridge stimmen in beide Richtungen überein", () => {
  expect(contractMatches).toBe(true);
  expect(Object.keys(commandCases).sort()).toEqual([...appCommandTypes].sort());
});

test.each(Object.entries(commandCases))("%s akzeptiert den gültigen Befehl und verwirft ungültige Daten", (type, [valid, invalid]) => {
  const message = { type, payload: valid };
  expect(validateCommand(message)).toEqual({ ok: true, value: message });
  expect(validateCommand({ type, payload: invalid })).toEqual({ ok: false, error: "invalid-payload" });
});

test("Entwurf: zusätzliche Felder, falsche Wartelistenregel, leere oder doppelte Gruppen, Session-Pfad als ID → abgelehnt", () => {
  for (const bad of [
    { ...draft, baseUrl: "https://lpis.example/kdcs/1/2/" },
    { ...draft, waitlist: "inOrder" },
    { ...draft, groups: [] },
    { ...draft, groups: ["12345"] },
    { ...draft, sppId: "/kdcs/1/2" },
    { ...draft, opensAt: -1 },
  ]) {
    expect(validateCommand({ type: "job.create", payload: { draft: bad } })).toEqual({ ok: false, error: "invalid-payload" });
  }
});

test("weist unbekannte Typen, alte Befehle, falsche Richtung und unvollständige Hüllen ab", () => {
  expect(validateCommand({ type: "__proto__", payload: {} })).toEqual({ ok: false, error: "unknown-type" });
  expect(validateCommand({ type: "data.deleteAll", payload: {} })).toEqual({ ok: false, error: "unknown-type" });
  expect(validateCommand({ type: "notify", payload: {} })).toEqual({ ok: false, error: "unknown-type" });
  expect(validateEvent({ type: "job.arm", id: "job-1" })).toEqual({ ok: false, error: "unknown-type" });
  expect(validateCommand({ type: "plan.load" })).toEqual({ ok: false, error: "invalid-envelope" });
  expect(validateCommand({ type: "plan.load", payload: {}, extra: true })).toEqual({ ok: false, error: "invalid-envelope" });
  expect(validateCommand(Object.assign(Object.create({ polluted: true }), { type: "plan.load", payload: {} }))).toEqual({
    ok: false, error: "invalid-envelope",
  });
});

test("führt Getter in Hülle, Objekten und Listen nicht aus", () => {
  const getter = vi.fn(() => { throw new Error("Unerwarteter Getter"); });
  expect(validateCommand(Object.defineProperty({ payload: {} }, "type", { get: getter }))).toEqual({
    ok: false, error: "invalid-envelope",
  });
  expect(validateCommand({ type: "job.arm", payload: Object.defineProperty({}, "id", { get: getter, enumerable: true }) })).toEqual({
    ok: false, error: "invalid-payload",
  });
  const groups = Object.defineProperty(["9001"], 0, { get: getter });
  expect(validateCommand({ type: "job.create", payload: { draft: { ...draft, groups } } })).toEqual({ ok: false, error: "invalid-payload" });
  expect(getter).not.toHaveBeenCalled();
});

test("alle Demo-Zustände (Snapshot, Karten, Ereignisse) erfüllen den Vertrag", async () => {
  const bridge = createDemoBridge();
  const events: AppEvent[] = [];
  bridge.subscribe((event) => events.push(event));
  const reply = await bridge.invoke("app.snapshot", {});
  if (!reply.ok) throw new Error(reply.error.code);
  expect(validateReply("app.snapshot", reply.value)).toBe(true);
  expect(reply.value.jobs.length).toBeGreaterThan(5);
  for (const job of reply.value.jobs) {
    expect(validateEvent({ type: "job.changed", job })).toEqual({ ok: true, value: { type: "job.changed", job } });
  }
  // Ein Planpunkt aus dem Demo-Plan, der noch keinen Auftrag hat.
  const plan = await bridge.invoke("plan.load", {});
  if (!plan.ok) throw new Error(plan.error.code);
  expect(validateReply("plan.load", plan.value)).toBe(true);
  const free = plan.value.planPoints.find((point) => !reply.value.jobs.some((job) => job.sppId === point.sppId));
  if (!free) throw new Error("kein freier Demo-Planpunkt");
  const created = await bridge.invoke("job.create", {
    draft: { sppId: free.sppId, groups: [free.groups[0]?.lv ?? "9901"], waitlist: "firstChoice", opensAt: free.opensAt ?? 1_900_000_000 },
  });
  if (!created.ok) throw new Error(created.error.code);
  expect(validateReply("job.create", created.value)).toBe(true);
  for (const event of events) {
    expect(validateEvent(event).ok).toBe(true);
  }
});

test("Ereignisse: jedes Ereignis ist bekannt, zusätzliche Felder und ein Session-Pfad im Ergebnis werden abgelehnt", () => {
  expect(appEventTypes.length).toBe(10);
  const finished = {
    type: "job.finished", result: { jobId: "job-1", outcome: "WAITLISTED", lv: "9001", alert: "Demo", position: { position: 3, total: 14 }, clockWarnings: [] },
  };
  expect(validateEvent(finished).ok).toBe(true);
  expect(validateEvent({ ...finished, result: { ...finished.result, outcome: "WATCHING" } })).toEqual({ ok: false, error: "invalid-payload" });
  expect(validateEvent({ ...finished, result: { ...finished.result, baseUrl: "https://lpis.example/kdcs/1/2/" } })).toEqual({
    ok: false, error: "invalid-payload",
  });
  expect(validateEvent({ type: "session.changed", session: { phase: "LOGGED_IN", since: 1, baseUrl: "x" } })).toEqual({
    ok: false, error: "invalid-payload",
  });
  expect(validateEvent({ type: "notify", notice: { source: "job", jobId: "job-1", level: "alarm", code: "job.missed" } }).ok).toBe(true);
  expect(validateEvent({ type: "notify", notice: { source: "job", jobId: "job-1", level: "alarm", code: "Freitext mit Leerzeichen" } })).toEqual({
    ok: false, error: "invalid-payload",
  });
  expect(validateEvent({ type: "job.removed", id: "job-1", [Symbol("x")]: 1 })).toEqual({ ok: false, error: "invalid-payload" });
});

test("LB-FIRE-REASON: IPC prüft den letzten Feuergrund als geschlossenen Wert", () => {
  const event = (lastAnswer: string) => ({
    type: "job.finished", result: { jobId: "job-1", outcome: "GAVE_UP", lv: null, alert: null, clockWarnings: [], lastAnswer },
  });
  for (const reason of ["full", "network", "button-changed", "none"]) {
    expect(validateEvent(event(reason)).ok).toBe(true);
  }
  expect(validateEvent(event("unbekannter Grund"))).toEqual({ ok: false, error: "invalid-payload" });
});

test("UI-5b: Ton- und Strom-Ereignisse tragen nur geschlossene Werte", () => {
  expect(validateCommand({ type: "alarm.acknowledge", payload: { jobId: null } }).ok).toBe(true);
  expect(validateCommand({ type: "alarm.acknowledge", payload: {} })).toEqual({ ok: false, error: "invalid-payload" });
  for (const sound of ["success", "no-place", "gave-up", "alarm", null]) {
    expect(validateEvent({ type: "alarm.sound", sound }).ok).toBe(true);
  }
  expect(validateEvent({ type: "alarm.sound", sound: "file:///C:/alarm.wav" })).toEqual({ ok: false, error: "invalid-payload" });
  expect(validateEvent({ type: "power.changed", kind: "show", code: "battery-unknown" }).ok).toBe(true);
  expect(validateEvent({ type: "power.changed", kind: "show", code: "battery-low", percent: 12 })).toEqual({ ok: false, error: "invalid-payload" });
  expect(validateEvent({ type: "power.changed", kind: "toggle", code: "network-lost" })).toEqual({ ok: false, error: "invalid-payload" });
});

test("PR-31 M1: attention.details ist ein geschlossener Kurzwert (id), kein freier Text", async () => {
  const bridge = createDemoBridge();
  const reply = await bridge.invoke("app.snapshot", {});
  if (!reply.ok) throw new Error(reply.error.code);
  const base = reply.value.jobs[0];
  if (!base) throw new Error("kein Demo-Auftrag");
  const withDetails = (details: string | null) => ({ type: "job.changed", job: { ...base, phase: "NEEDS_ATTENTION", attention: { reason: "layout", details } } });
  expect(validateEvent(withDetails("NO_TABLE")).ok).toBe(true);
  expect(validateEvent(withDetails(null)).ok).toBe(true);
  for (const bad of ["page.goto: net::ERR_ABORTED at https://lpis.example/kdcs/bach-s12/A1B2C3/", "zwei Wörter", ""]) {
    expect(validateEvent(withDetails(bad))).toEqual({ ok: false, error: "invalid-payload" });
  }
});

test("UI-3-ANSCHLUSS GP24 G1: Studienplan begrenzt (Planpunkte, Gruppen, darstellbare Zeitpunkte), Antwort und Ereignis", async () => {
  const { planLimits } = await import("../../src/shared/app-bridge.js");
  const { isPlanView } = await import("../../src/shared/ipc-contract.js");
  const point = (index: number, groups = 1) => ({
    sppId: `9${String(index).padStart(5, "0")}`, title: `Demo-Planpunkt ${index}`, opensAt: 1_800_000_000,
    groups: Array.from({ length: groups }, (_, group) => ({ lv: `${1000 + group}`, free: 1, capacity: 25, waitlist: null })),
  });
  const plan = (points: number, groups = 1) => ({ fetchedAt: 1_800_000_000, planPoints: Array.from({ length: points }, (_, index) => point(index, groups)) });
  expect(isPlanView(plan(planLimits.planPoints))).toBe(true);
  expect(isPlanView(plan(1, planLimits.groupsPerPoint))).toBe(true);
  expect(isPlanView(plan(planLimits.planPoints + 1))).toBe(false);
  expect(isPlanView(plan(1, planLimits.groupsPerPoint + 1))).toBe(false);
  expect(isPlanView({ ...plan(1), fetchedAt: planLimits.maxInstantSec + 1 })).toBe(false);
  expect(isPlanView({ ...plan(1), fetchedAt: -1 })).toBe(false);
  expect(isPlanView({ fetchedAt: 1, planPoints: [{ ...point(0), opensAt: Number.MAX_VALUE }] })).toBe(false);
  expect(validateReply("plan.load", plan(planLimits.planPoints))).toBe(true);
  expect(validateReply("plan.load", plan(planLimits.planPoints + 1))).toBe(false);
  expect(validateEvent({ type: "plan.updated", plan: plan(1, planLimits.groupsPerPoint + 1) }).ok).toBe(false);
});

test("UI-3-ANSCHLUSS-N1 GP32 F4: opensAt in Entwurf und Karte nur im darstellbaren Bereich", async () => {
  const { planLimits } = await import("../../src/shared/app-bridge.js");
  const ok = { ...draft, opensAt: planLimits.maxInstantSec };
  expect(validateCommand({ type: "job.create", payload: { draft: ok } }).ok).toBe(true);
  for (const opensAt of [planLimits.maxInstantSec + 1, Number.MAX_VALUE, 1e15]) {
    expect(validateCommand({ type: "job.create", payload: { draft: { ...draft, opensAt } } })).toEqual({ ok: false, error: "invalid-payload" });
    expect(validateCommand({ type: "job.update", payload: { id: "job-1", draft: { ...draft, opensAt } } })).toEqual({ ok: false, error: "invalid-payload" });
  }
  const bridge = createDemoBridge();
  const snapshot = await bridge.invoke("app.snapshot", {});
  if (!snapshot.ok) throw new Error("kein Snapshot");
  const card = snapshot.value.jobs.find((job) => job.opensAt !== null);
  if (!card) throw new Error("keine Karte mit Öffnung");
  expect(validateReply("job.arm", card)).toBe(true);
  expect(validateReply("job.arm", { ...card, opensAt: planLimits.maxInstantSec + 1 })).toBe(false);
});

test("D-250 F5: job.arm trägt nur ID und Fassung – kein Token, kein Flag; Hinweis synthetic-signature ist Teil der Karte", async () => {
  expect(validateCommand({ type: "job.arm", payload: { id: "job-1" } }).ok).toBe(true);
  expect(validateCommand({ type: "job.arm", payload: { id: "job-1", revision: 3 } }).ok).toBe(true);
  for (const extra of [
    { confirmSynthetic: "0b9e6f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c" }, { confirmSynthetic: true }, { confirmed: true }, { token: "0b9e6f1c" },
    { revision: -1 }, { revision: "3" }, { revision: 1.5 },
  ]) {
    expect(validateCommand({ type: "job.arm", payload: { id: "job-1", ...extra } })).toEqual({ ok: false, error: "invalid-payload" });
  }
  // Kein Antwort- oder Fehlertyp trägt ein Token oder eine Rückfrage an den Renderer (Typprüfung).
  expectTypeOf<Extract<AppCommandError, { token: unknown }>>().toBeNever();
  expectTypeOf<Extract<AppCommandError, { code: "confirm-required" }>>().toBeNever();
  expectTypeOf<AppCommands["job.arm"]["payload"]>().toEqualTypeOf<{ readonly id: string; readonly revision?: number }>();
  const bridge = createDemoBridge();
  const snapshot = await bridge.invoke("app.snapshot", {});
  if (!snapshot.ok) throw new Error("kein Snapshot");
  const card = snapshot.value.jobs[0];
  if (!card) throw new Error("keine Karte");
  expect(validateReply("job.arm", { ...card, hints: ["synthetic-signature"] })).toBe(true);
  expect(validateReply("job.arm", { ...card, hints: ["unbekannt"] })).toBe(false);
});
