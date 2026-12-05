import { describe, expect, test } from "vitest";
import {
  initialJobState,
  isTerminal,
  jobOutcomes,
  jobPhases,
  jobTransitionTable,
  planPointConflicts,
  restoreJob,
  transitionJob,
  type JobEffect,
  type JobEvent,
  type JobEventType,
  type JobPhase,
  type JobState,
} from "../../src/core/engine/job-machine.js";
import cases from "../gemeinsam/job-zustaende.json" with { type: "json" };

const effectKey = (effect: JobEffect) => (effect.type === "notify" ? `notify:${effect.level}:${effect.code}` : effect.type);
const state = (partial: object): JobState => ({ ...initialJobState, ...partial } as JobState);

/** Je Ereignisart ein gültiges Beispiel, damit jedes Paar Zustand × Ereignis geprüft werden kann. */
const sampleEvents: Readonly<Record<JobEventType, JobEvent>> = {
  validate: { type: "validate", check: { planPointFound: true, groups: 1, opensAt: 1796400000, openNow: false, conflicts: [] } },
  edit: { type: "edit" },
  arm: { type: "arm", conflicts: [] },
  disarm: { type: "disarm" },
  preflightDue: { type: "preflightDue" },
  preflightOk: { type: "preflightOk" },
  finalSyncDue: { type: "finalSyncDue" },
  fireDue: { type: "fireDue" },
  fireNow: { type: "fireNow", opensAt: null, buttonActive: true, conflicts: [] },
  problem: { type: "problem", reason: "layout" },
  halt: { type: "halt", reason: "unclear-start" },
  resume: { type: "resume" },
  recovered: { type: "recovered" },
  clicked: { type: "clicked", lv: "9001" },
  tabCrashed: { type: "tabCrashed" },
  finished: { type: "finished", outcome: "REGISTERED", lv: "9001" },
  stop: { type: "stop" },
  tooLate: { type: "tooLate" },
};
const eventTypes = Object.keys(sampleEvents) as JobEventType[];

describe("Auftrags-Zustandsautomat: gemeinsame Fälle", () => {
  test.each(cases.job)("$name", ({ from, event, expected }) => {
    const result = transitionJob(state(from), event as JobEvent);
    if ("error" in expected) {
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toMatchObject({ ...expected.error, phase: from.phase, event: event.type });
      return;
    }
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { effects, ...fields } = expected;
    expect(result.state).toMatchObject(fields);
    expect(result.effects.map(effectKey)).toEqual(effects);
  });

  test("jedes erlaubte Paar der Übergangstabelle hat mindestens einen gemeinsamen Fall", () => {
    const covered = new Set(cases.job.map(({ from, event }) => `${from.phase}/${event.type}`));
    for (const phase of jobPhases) {
      for (const type of Object.keys(jobTransitionTable[phase])) {
        expect(covered, `${phase}/${type}`).toContain(`${phase}/${type}`);
      }
    }
  });
});

describe("Verbotene Übergänge werden laut abgelehnt (L5)", () => {
  const forbidden = jobPhases.flatMap((phase) =>
    eventTypes.filter((type) => jobTransitionTable[phase][type] === undefined).map((type) => [phase, type] as const));

  test("die Tabelle verbietet mehr als sie erlaubt", () => {
    expect(forbidden.length).toBeGreaterThan(150);
  });

  test.each(forbidden)("%s × %s", (phase, type) => {
    const before = state({ phase, opensAt: 1796400000, attention: { reason: "login", from: "HOLDING", details: null } });
    expect(transitionJob(before, sampleEvents[type])).toEqual({ ok: false, error: { code: "invalid-transition", phase, event: type } });
  });

  test("Terminalzustände sind endgültig: kein Ereignis führt heraus", () => {
    for (const outcome of jobOutcomes) {
      expect(isTerminal(outcome)).toBe(true);
      expect(Object.keys(jobTransitionTable[outcome])).toEqual([]);
      for (const type of eventTypes) {
        expect(transitionJob(state({ phase: outcome }), sampleEvents[type]).ok).toBe(false);
      }
    }
    expect(jobPhases.filter(isTerminal)).toEqual(jobOutcomes);
  });

  test("eine Ablehnung ändert den übergebenen Zustand nicht", () => {
    const before = state({ phase: "ARMED", opensAt: 1796400000 });
    const copy = structuredClone(before);
    transitionJob(before, { type: "finished", outcome: "REGISTERED" });
    expect(before).toEqual(copy);
  });
});

describe("Ablauf und Effekte", () => {
  test("vollständiger Lauf DRAFT → REGISTERED", () => {
    const steps: JobEvent[] = [
      sampleEvents.validate, sampleEvents.arm, sampleEvents.preflightDue, sampleEvents.preflightOk,
      sampleEvents.finalSyncDue, sampleEvents.fireDue, sampleEvents.finished,
    ];
    const phases: JobPhase[] = [];
    let current = initialJobState;
    for (const step of steps) {
      const result = transitionJob(current, step);
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      current = result.state;
      phases.push(current.phase);
    }
    expect(phases).toEqual(["READY", "ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "REGISTERED"]);
  });

  test("der Auftragsautomat erzeugt nie Login- oder Logout-Effekte (Session gehört dem SessionManager, L2/L4)", () => {
    const seen = new Set<string>();
    for (const phase of jobPhases) {
      for (const type of eventTypes) {
        const result = transitionJob(state({ phase, opensAt: 1796400000, attention: { reason: "login", from: "FIRING", details: null } }), sampleEvents[type]);
        if (result.ok) result.effects.forEach((effect) => seen.add(effect.type));
      }
    }
    expect([...seen].filter((type) => /log(in|out)|password|passwort|credential/i.test(type))).toEqual([]);
    expect(seen).toContain("fire");
  });

  test("Validierung lehnt ungültige Gruppenzahl und unendliche Öffnung ab", () => {
    const check = { planPointFound: true, groups: 1.5, opensAt: Infinity, openNow: false, conflicts: [] };
    expect(transitionJob(initialJobState, { type: "validate", check })).toMatchObject({
      ok: false, error: { problems: ["no-groups", "no-opening"] },
    });
  });
});

describe("L6: ein aktiver Auftrag je Planpunkt", () => {
  const jobs = [
    { id: "a", sppId: "900001", phase: "ARMED" as const },
    { id: "b", sppId: "900001", phase: "DRAFT" as const },
    { id: "c", sppId: "900001", phase: "REGISTERED" as const },
    { id: "d", sppId: "900002", phase: "HOLDING" as const },
    { id: "e", sppId: "900001", phase: "NEEDS_ATTENTION" as const },
    { id: "f", sppId: "900001", phase: "MISSED" as const },
  ];

  test("belegt durch alle nicht-terminalen Zustände außer Entwurf, nie durch sich selbst", () => {
    expect(planPointConflicts(jobs, { id: "new", sppId: "900001" })).toEqual(["a", "e", "f"]);
    expect(planPointConflicts(jobs, { id: "a", sppId: "900001" })).toEqual(["e", "f"]);
    expect(planPointConflicts(jobs, { id: "new", sppId: "900003" })).toEqual([]);
  });
});

describe("Wiederaufnahme nach Neustart (04 §9.1)", () => {
  test.each(cases.restore)("$name", ({ persisted, now, expected }) => {
    const { effects, ...fields } = expected;
    const result = restoreJob(state(persisted), now);
    expect(result.state).toMatchObject(fields);
    expect(result.effects.map(effectKey)).toEqual(effects);
  });

  test.each(["FIRING", "RECOVERING"] as const)("H1: nach Neustart aus %s und erfasstem Klick führt Entschärfen zu UNCLEAR", (phase) => {
    const restored = restoreJob(state({ phase, opensAt: 1796400000, clicksByGroup: { "9001": 1 } }), 1796400010);
    expect(restored.state).toMatchObject({ phase: "MISSED", attention: null, clicksByGroup: { "9001": 1 } });
    expect(transitionJob(restored.state, sampleEvents.disarm)).toMatchObject({ ok: true, state: { phase: "UNCLEAR" } });
  });

  test("der wiederhergestellte Zustand erlaubt nur zulässige Folgeereignisse", () => {
    const missed = restoreJob(state({ phase: "FIRING", opensAt: 1796400000 }), 1796400010).state;
    expect(Object.keys(jobTransitionTable[missed.phase]).sort()).toEqual(["disarm", "fireNow"]);
    expect(transitionJob(missed, sampleEvents.fireDue).ok).toBe(false);
    const rearmed = restoreJob(state({ phase: "FINAL_SYNC", opensAt: 1796400000 }), 1796399990).state;
    expect(transitionJob(rearmed, sampleEvents.preflightDue)).toMatchObject({ ok: true, state: { phase: "PREFLIGHT" } });
  });

  test("ungültige Zeit wird abgelehnt", () => {
    expect(() => restoreJob(initialJobState, NaN)).toThrow(RangeError);
  });
});
