import { expect, test } from "vitest";
import {
  attentionReasons, initialJobState, jobOutcomes, jobPhases, restoreJob, transitionJob, type JobEvent, type JobState,
} from "../../src/core/engine/job-machine.js";
import { initialSessionState, sessionPhases, transitionSession, type SessionEvent } from "../../src/core/engine/session-machine.js";
import { texts } from "../../src/renderer/texte.js";

/** P-004: Jeder Meldecode aus Auftrag, Session und JobRunner hat einen Benutzertext in `texte.ts`. */
test("alle notify-Codes haben einen Text", () => {
  const codes = new Set<string>([
    "job.invalid-transition", "job.guard-failed", "job.session-unavailable", "job.click-refused", "job.opening-rejected",
    "job.click-synthetic-signature", "job.click-outcome-unknown", "job.recovery-deadline", "fire.late-join", "fire.gate-error",
    "session.invalid-transition", "session.show-login-window", "session.hide-login-window",
    ...jobOutcomes.map((outcome) => `job.outcome.${outcome}`),
    ...attentionReasons.map((reason) => `job.attention.${reason}`),
  ]);
  // Alle Codes, die die Automaten über alle Zustände und Ereignisse tatsächlich erzeugen.
  const jobEvents: JobEvent[] = [
    { type: "disarm" }, { type: "tabCrashed" }, { type: "stop" }, { type: "finished", outcome: "UNCLEAR" },
    ...attentionReasons.map((reason): JobEvent => ({ type: "problem", reason })),
  ];
  for (const phase of jobPhases) {
    const state: JobState = { ...initialJobState, phase, opensAt: 100, attention: { reason: "layout", from: "HOLDING", details: null } };
    for (const event of jobEvents) {
      const result = transitionJob(state, event);
      for (const effect of result.ok ? result.effects : []) {
        if (effect.type === "notify") codes.add(effect.code);
      }
    }
    for (const effect of restoreJob({ ...state, opensAt: phase === "ARMED" ? 200 : 100 }, 150).effects) {
      if (effect.type === "notify") codes.add(effect.code);
    }
  }
  const sessionEvents: SessionEvent[] = [
    { type: "expired" }, { type: "clearData", confirmedByUser: true },
    { type: "loginResult", result: { kind: "FAILED" } }, { type: "loginResult", result: { kind: "INTERACTIVE_REQUIRED" } },
  ];
  for (const phase of sessionPhases) {
    for (const event of sessionEvents) {
      const result = transitionSession({ ...initialSessionState, phase, baseUrl: phase === "LOGGED_IN" ? "x" : null }, event);
      for (const effect of result.ok ? result.effects : []) {
        if (effect.type === "notify") codes.add(effect.code);
      }
    }
  }
  const missing = [...codes].filter((code) => !Object.hasOwn(texts.notify, code));
  expect(missing).toEqual([]);
  expect(codes.size).toBeGreaterThan(25);
});
