import { expect, test, vi } from "vitest";
import { validateCommand, validateEvent, type IpcCommand, type IpcEvent } from "../../src/shared/ipc-contract.js";

type Cases<M extends { type: string; payload: unknown }> = {
  [T in M as T["type"]]: readonly [T["payload"], unknown];
};

const draft = { programId: "demo", sppId: "900001", groups: ["9001", "9002"], policy: { waitlist: "none" } } as const;
const job = { ...draft, id: "job-1", opensAt: null };
const badEmpty = { unexpected: true };

const commandCases = {
  "session.openLogin": [{}, badEmpty],
  "session.logout": [{}, badEmpty],
  "session.status": [{}, badEmpty],
  "plan.refresh": [{}, badEmpty],
  "plan.get": [{}, badEmpty],
  "job.create": [draft, { ...draft, groups: ["9001", "9001"] }],
  "job.update": [job, { ...job, opensAt: Infinity }],
  "job.delete": [job, draft],
  "job.list": [{}, badEmpty],
  "job.arm": [{ id: "job-1" }, { id: "../job-1" }],
  "job.disarm": [{ id: "job-1" }, { id: 1 }],
  "job.runNow": [{ id: "job-1" }, { id: "" }],
  "run.check": [{ ids: ["job-1"] }, { ids: [] }],
  "run.dry": [{ ids: ["job-1", "job-2"] }, { ids: ["job-1", "job-1"] }],
  "clock.measure": [{}, badEmpty],
  "settings.get": [{}, badEmpty],
  "settings.update": [
    { theme: "dark", notifications: { sound: false }, overrides: { keepaliveEvery: 120 } },
    { overrides: { keepaliveEvery: 119 } },
  ],
  "notify.test": [{}, badEmpty],
  "diagnostics.export": [{ includeHtml: false }, { includeHtml: "false" }],
  "data.deleteAll": [{}, badEmpty],
} satisfies Cases<IpcCommand>;

const group = { lv: "9001", free: null, button: null };
const plan = {
  programs: [{ id: "demo", name: "Teststudium" }],
  planPoints: [{ programId: "demo", sppId: "900001", type: "PI", name: "Test", depth: 0 }],
  groups: [{ ...group, sppId: "900001", capacity: 25 }],
  fetchedAt: 1_767_225_600,
};
const eventCases = {
  "session.changed": [{ state: "LOGGED_IN", since: 20 }, { state: "OK", since: 20 }],
  "plan.updated": [plan, { ...plan, groups: [{ ...group, sppId: "900001", free: -1 }] }],
  "job.changed": [
    { id: "job-1", state: "ARMED", message: "Demo", groups: [group] },
    { id: "job-1", state: "ARMED", message: "Demo", groups: [{ ...group, button: { action: "wrong" } }] },
  ],
  "run.timeline": [
    { runId: "run-1", event: { kind: "load", at: 20, fields: { trip: 0.05 } } },
    { runId: "run-1", event: { kind: "load", at: 20, fields: { trip: { invalid: true } } } },
  ],
  "run.finished": [
    { runId: "run-1", results: [{ jobId: "job-1", state: "WAITLISTED", waitlistPosition: 2 }] },
    { runId: "run-1", results: [{ jobId: "job-1", state: "FIRING" }] },
  ],
  "clock.changed": [
    { offset: -0.02, uncertainty: 0.01, trip: 0.02, source: "ntp", at: 20 },
    { offset: 0, uncertainty: -0.01, trip: 0.02, source: "web", at: 20 },
  ],
  notice: [{ level: "alarm", text: "Demo", action: "session.openLogin" }, { level: "alarm", text: "Demo", action: "https://example.invalid" }],
  "update.status": [{ available: false, version: null, notes: "" }, { available: "false", version: null, notes: "" }],
} satisfies Cases<IpcEvent>;

test.each(Object.entries(commandCases))("%s akzeptiert den gültigen Befehl und verwirft ungültige Daten", (type, [valid, invalid]) => {
  const message = { type, payload: valid };
  expect(validateCommand(message)).toEqual({ ok: true, value: message });
  expect(validateCommand({ type, payload: invalid })).toEqual({ ok: false, error: "invalid-payload" });
});

test.each(Object.entries(eventCases))("%s akzeptiert das gültige Event und verwirft ungültige Daten", (type, [valid, invalid]) => {
  const message = { type, payload: valid };
  expect(validateEvent(message)).toEqual({ ok: true, value: message });
  expect(validateEvent({ type, payload: invalid })).toEqual({ ok: false, error: "invalid-payload" });
});

test("weist unbekannte Typen, falsche Richtung und unvollständige Hüllen ab", () => {
  expect(validateCommand({ type: "__proto__", payload: {} })).toEqual({ ok: false, error: "unknown-type" });
  expect(validateCommand({ type: "notice", payload: {} })).toEqual({ ok: false, error: "unknown-type" });
  expect(validateEvent({ type: "plan.get", payload: {} })).toEqual({ ok: false, error: "unknown-type" });
  expect(validateCommand({ type: "plan.get" })).toEqual({ ok: false, error: "invalid-envelope" });
  expect(validateCommand({ type: "plan.get", payload: {}, extra: true })).toEqual({ ok: false, error: "invalid-envelope" });
});

test("führt Getter in Hülle, Objekten und Listen nicht aus", () => {
  const getter = vi.fn(() => { throw new Error("Unerwarteter Getter"); });
  expect(validateCommand(Object.defineProperty({ payload: {} }, "type", { get: getter }))).toEqual({
    ok: false, error: "invalid-envelope",
  });
  const payload = Object.defineProperty({}, "includeHtml", { get: getter });
  expect(validateCommand({ type: "diagnostics.export", payload })).toEqual({ ok: false, error: "invalid-payload" });
  const ids = Object.defineProperty(["job-1"], 0, { get: getter });
  expect(validateCommand({ type: "run.dry", payload: { ids } })).toEqual({ ok: false, error: "invalid-payload" });
  expect(getter).not.toHaveBeenCalled();
});
