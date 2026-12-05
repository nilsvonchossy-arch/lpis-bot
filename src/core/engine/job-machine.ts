/**
 * Auftrags-Zustandsautomat nach 04 §3.2, §5, §9.1 (LB-11). Reine Übergangsfunktion: Zustand + Ereignis →
 * Zustand + Effekte, ohne Zeitgeber und I/O. Effekte sind Befehle an Scheduler, JobRunner, Tab und Notifier;
 * ausgeführt werden sie vom Aufrufer. Jede Ablehnung ist ein Fehlerergebnis, das der Aufrufer protokolliert und
 * meldet (L5). Terminalzustände sind endgültig.
 */

export type JobOutcome =
  | "REGISTERED"
  | "WAITLISTED"
  | "ALREADY_REGISTERED"
  | "NEVER_OPENED"
  | "GAVE_UP"
  | "UNCLEAR";

/** RECOVERING: Mini-Vorprüfung nach einer Unterbrechung in FIRING, bevor erneut gefeuert wird (D-056). */
export type ActivePhase = "ARMED" | "PREFLIGHT" | "HOLDING" | "FINAL_SYNC" | "FIRING" | "RECOVERING";

export type JobPhase =
  | "DRAFT"
  | "READY"
  | ActivePhase
  | "NEEDS_ATTENTION"
  /** Öffnung während einer Ausfallzeit verstrichen (§9.1); „Jetzt anmelden“ nur auf Nutzerwunsch. */
  | "MISSED"
  | JobOutcome;

export const jobOutcomes: readonly JobOutcome[] = [
  "REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED", "GAVE_UP", "UNCLEAR",
];

export const jobPhases: readonly JobPhase[] = [
  "DRAFT", "READY", "ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "RECOVERING", "NEEDS_ATTENTION", "MISSED", ...jobOutcomes,
];

/** Gründe für NEEDS_ATTENTION (04 §3.2, §5, §9, §9.1). */
export type AttentionReason =
  | "login"
  | "lv-missing"
  | "layout"
  | "opening-changed"
  | "lpis-status"
  | "clock"
  | "network"
  /** Session-Fehlerbremse ausgelöst (D-049 a): zu viele Seitenaufrufe aller Tabs in den ersten 10 s. */
  | "load-brake"
  | "exception"
  /** GP11 R1/PR-24b G2: möglicherweise unkontrollierter Seitenstart (Port-Vertragsbruch); laut anhalten. */
  | "unclear-start"
  /** PR-24 H5/H6: `opens:`-Auftrag erst ab Z.start gestartet; er lädt nicht mehr (OR-N3 §1.4). */
  | "started-too-late";

export const attentionReasons: readonly AttentionReason[] = [
  "login", "lv-missing", "layout", "opening-changed", "lpis-status", "clock", "network", "load-brake", "exception",
  "unclear-start", "started-too-late",
];

/**
 * Gründe, die schon vor READY anhalten können (Ereignis `halt`, kein aktiver Zustand). `opening-changed`: Die erste
 * Seite zeigt eine andere Öffnung als der Auftrag (GP15 F1).
 */
export type HaltReason = Extract<AttentionReason, "unclear-start" | "started-too-late" | "opening-changed">;

/** Textschlüssel des Alarms je Grund (P-004): eigene Schlüssel für die LB-40c-Gründe, sonst `job.attention.<grund>`. */
export function attentionCode(reason: AttentionReason): string {
  return reason === "unclear-start" || reason === "started-too-late" ? `job.${reason}` : `job.attention.${reason}`;
}

export type ValidationProblem = "plan-point-missing" | "no-groups" | "no-opening" | "plan-point-conflict";

export interface JobState {
  readonly phase: JobPhase;
  /** Öffnung in LPIS-Serverzeit (Unix-Sekunden); null, wenn keine bekannt ist. */
  readonly opensAt: number | null;
  /** „Jetzt anmelden“ (AC-26): PREFLIGHT führt direkt nach FIRING. */
  readonly immediate: boolean;
  /** `from`: Zustand vor dem Anhalten; DRAFT nur über `halt` (vor READY, keine Wiederaufnahme, LB-40c-A). */
  readonly attention: { readonly reason: AttentionReason; readonly from: ActivePhase | "DRAFT"; readonly details: string | null } | null;
  readonly outcome: {
    readonly lv: string | null;
    readonly position: { readonly position: number; readonly total: number } | null;
    readonly alert: string | null;
  } | null;
  /** Ausgelöste Klicks je Gruppe in diesem Lauf; zählen über die Erholung hinweg (D-056, höchstens 3 je Gruppe). */
  readonly clicksByGroup: Readonly<Record<string, number>>;
}

export interface ValidationInput {
  readonly planPointFound: boolean;
  readonly groups: number;
  readonly opensAt: number | null;
  /** Anmeldung schon offen (kein „ab …“-Zeitstempel, Button aktiv). */
  readonly openNow: boolean;
  /** Andere aktive Aufträge desselben Planpunkts (L6), siehe `planPointConflicts`. */
  readonly conflicts: readonly string[];
}

export type JobEvent =
  | { readonly type: "validate"; readonly check: ValidationInput }
  | { readonly type: "edit" }
  | { readonly type: "arm"; readonly conflicts: readonly string[] }
  | { readonly type: "disarm" }
  | { readonly type: "preflightDue" }
  | { readonly type: "preflightOk" }
  | { readonly type: "finalSyncDue" }
  | { readonly type: "fireDue" }
  | { readonly type: "fireNow"; readonly opensAt: number | null; readonly buttonActive: boolean; readonly conflicts: readonly string[] }
  | { readonly type: "problem"; readonly reason: AttentionReason; readonly details?: string | null }
  /** Vor READY laut anhalten (unclear-start beim ersten Load, Start zu spät): NEEDS_ATTENTION statt still DRAFT. */
  | { readonly type: "halt"; readonly reason: HaltReason; readonly details?: string | null }
  | { readonly type: "resume" }
  /** Mini-Vorprüfung nach der Erholung bestanden (Session, URL, Seite ohne Endzustand): zurück nach FIRING (D-056). */
  | { readonly type: "recovered" }
  /** Ein echter Klick wurde ausgelöst (für `clicksByGroup`). */
  | { readonly type: "clicked"; readonly lv: string }
  | { readonly type: "tabCrashed" }
  | {
    readonly type: "finished";
    readonly outcome: JobOutcome;
    readonly lv?: string | null;
    readonly position?: { readonly position: number; readonly total: number } | null;
    readonly alert?: string | null;
  }
  | { readonly type: "stop" }
  /**
   * OR-GP18 §2.4 (LB-40c-A-N5): Session-Einstieg nach der spätesten Feuerfrist abgelehnt. Der Auftrag kann nichts mehr
   * erreichen: laut und anhalten. Ohne Klick GAVE_UP (`job.too-late-for-login`), mit erfasstem Klick UNCLEAR.
   */
  | { readonly type: "tooLate" };

export type JobEventType = JobEvent["type"];

export type NotifyLevel = "info" | "result" | "alarm";

export type JobEffect =
  | { readonly type: "start-schedule" }
  | { readonly type: "cancel-schedule" }
  | { readonly type: "run-preflight" }
  | { readonly type: "start-keepalive" }
  | { readonly type: "run-final-sync" }
  | { readonly type: "fire" }
  | { readonly type: "run-recovery-check" }
  | { readonly type: "stop-firing" }
  | { readonly type: "recreate-tab" }
  | { readonly type: "archive" }
  | { readonly type: "notify"; readonly level: NotifyLevel; readonly code: string };

export type JobRejection =
  | { readonly code: "invalid-transition"; readonly phase: JobPhase; readonly event: JobEventType }
  | { readonly code: "guard-failed"; readonly phase: JobPhase; readonly event: JobEventType; readonly problems: readonly ValidationProblem[] };

export type JobTransition =
  | { readonly ok: true; readonly state: JobState; readonly effects: readonly JobEffect[] }
  | { readonly ok: false; readonly error: JobRejection };

const disarmResult = "READY | UNCLEAR (Klick erfasst)";
const stopResult = "GAVE_UP | UNCLEAR (Klick erfasst)";
const tooLateResult = stopResult;

/**
 * Erlaubte Übergänge je Zustand (Ereignis → Folgezustand). Ein Paar außerhalb dieser Tabelle wird abgelehnt.
 * `*` steht für einen vom Ereignis abhängigen Folgezustand.
 */
export const jobTransitionTable: Readonly<Record<JobPhase, Partial<Record<JobEventType, string>>>> = {
  // LB-40c-A-N4 (OR-HOST §3): `stop` (Entschärfen im Lauf) aus jeder Phase, in der ein Lauf aktiv sein kann.
  DRAFT: { validate: "READY", halt: "NEEDS_ATTENTION", stop: stopResult },
  READY: { edit: "DRAFT", arm: "ARMED", fireNow: "PREFLIGHT", halt: "NEEDS_ATTENTION", stop: stopResult },
  // LB-40c-A-N5 (OR-GP18 §2.4): `tooLate` aus jeder scharfen Phase vor dem Feuern, in der ein Session-Einstieg möglich
  // ist (in der Feuerphase gilt der Abschluss über `finished`, K1/K2).
  ARMED: { disarm: disarmResult, preflightDue: "PREFLIGHT", fireNow: "PREFLIGHT", problem: "NEEDS_ATTENTION", stop: stopResult, tooLate: tooLateResult },
  PREFLIGHT: { disarm: disarmResult, preflightOk: "HOLDING | FIRING (immediate)", problem: "NEEDS_ATTENTION", tabCrashed: "PREFLIGHT", stop: stopResult, tooLate: tooLateResult },
  HOLDING: { disarm: disarmResult, finalSyncDue: "FINAL_SYNC", problem: "NEEDS_ATTENTION", tabCrashed: "HOLDING", stop: stopResult, tooLate: tooLateResult },
  FINAL_SYNC: { disarm: disarmResult, fireDue: "FIRING", problem: "NEEDS_ATTENTION", tabCrashed: "FINAL_SYNC", stop: stopResult, tooLate: tooLateResult },
  FIRING: { finished: "* (Ergebnis)", problem: "NEEDS_ATTENTION", tabCrashed: "FIRING", stop: stopResult, clicked: "FIRING" },
  RECOVERING: { recovered: "FIRING", finished: "* (Ergebnis)", problem: "NEEDS_ATTENTION", tabCrashed: "RECOVERING", stop: stopResult },
  NEEDS_ATTENTION: { resume: "PREFLIGHT | RECOVERING", disarm: disarmResult, stop: stopResult, tooLate: tooLateResult },
  MISSED: { fireNow: "PREFLIGHT", disarm: disarmResult },
  REGISTERED: {},
  WAITLISTED: {},
  ALREADY_REGISTERED: {},
  NEVER_OPENED: {},
  GAVE_UP: {},
  UNCLEAR: {},
};

export const initialJobState: JobState = { phase: "DRAFT", opensAt: null, immediate: false, attention: null, outcome: null, clicksByGroup: {} };

export function isTerminal(phase: JobPhase): phase is JobOutcome {
  return (jobOutcomes as readonly string[]).includes(phase);
}

/** Aufträge, die einen Planpunkt belegen: alles außer Entwurf und Terminalzuständen (L6, 04 §12). */
export function occupiesPlanPoint(phase: JobPhase): boolean {
  return phase !== "DRAFT" && !isTerminal(phase);
}

/** Kennungen anderer Aufträge desselben Planpunkts, die ihn belegen (L6). */
export function planPointConflicts(
  jobs: readonly { readonly id: string; readonly sppId: string; readonly phase: JobPhase }[],
  candidate: { readonly id: string; readonly sppId: string },
): string[] {
  return jobs
    .filter((job) => job.id !== candidate.id && job.sppId === candidate.sppId && occupiesPlanPoint(job.phase))
    .map((job) => job.id);
}

/** Eindeutige Prüfung der Voraussetzungen für READY (04 §3.2). */
export function validationProblems(check: ValidationInput): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  if (!check.planPointFound) {
    problems.push("plan-point-missing");
  }
  if (!Number.isSafeInteger(check.groups) || check.groups < 1) {
    problems.push("no-groups");
  }
  if (!check.openNow && (check.opensAt === null || !Number.isFinite(check.opensAt))) {
    problems.push("no-opening");
  }
  if (check.conflicts.length > 0) {
    problems.push("plan-point-conflict");
  }
  return problems;
}

const notify = (level: NotifyLevel, code: string): JobEffect => ({ type: "notify", level, code });
const outcomeLevel: Readonly<Record<JobOutcome, NotifyLevel>> = {
  REGISTERED: "result",
  WAITLISTED: "result",
  ALREADY_REGISTERED: "result",
  // Kein Platz und unklarer Ausgang: laut melden (L5).
  NEVER_OPENED: "alarm",
  GAVE_UP: "alarm",
  UNCLEAR: "alarm",
};

function isActive(phase: JobPhase): phase is ActivePhase {
  return phase === "ARMED" || phase === "PREFLIGHT" || phase === "HOLDING" || phase === "FINAL_SYNC" || phase === "FIRING" || phase === "RECOVERING";
}

/** Zustand + Ereignis → Zustand + Effekte. Nie Zeitgeber, nie I/O. */
export function transitionJob(state: JobState, event: JobEvent): JobTransition {
  const ok = (next: Partial<JobState>, effects: readonly JobEffect[] = []): JobTransition =>
    ({ ok: true, state: { ...state, ...next }, effects });
  const invalid = (): JobTransition =>
    ({ ok: false, error: { code: "invalid-transition", phase: state.phase, event: event.type } });
  const guard = (problems: readonly ValidationProblem[]): JobTransition =>
    ({ ok: false, error: { code: "guard-failed", phase: state.phase, event: event.type, problems } });

  if (jobTransitionTable[state.phase][event.type] === undefined) {
    return invalid();
  }

  switch (event.type) {
    case "validate": {
      const problems = validationProblems(event.check);
      return problems.length > 0 ? guard(problems) : ok({ phase: "READY", opensAt: event.check.opensAt });
    }
    case "edit":
      return ok({ phase: "DRAFT" });
    case "arm":
      if (state.opensAt === null) {
        return guard(["no-opening"]);
      }
      // L6 erneut prüfen: Zwischen Validierung und Scharfschalten kann ein anderer Auftrag dazugekommen sein.
      if (event.conflicts.length > 0) {
        return guard(["plan-point-conflict"]);
      }
      return ok({ phase: "ARMED", immediate: false }, [{ type: "start-schedule" }]);
    case "disarm": {
      // J1/H1: laut und anhalten. Ein erfasster Klick kann bereits wirksam sein, auch nach einem Neustart.
      if (Object.values(state.clicksByGroup).some((clicks) => clicks > 0)) {
        return ok(
          { phase: "UNCLEAR", immediate: false, attention: null, outcome: { lv: null, position: null, alert: null } },
          [{ type: "cancel-schedule" }, notify("alarm", "job.outcome.UNCLEAR"), { type: "archive" }],
        );
      }
      const from = state.phase === "NEEDS_ATTENTION" ? state.attention?.from : undefined;
      if (from === "DRAFT") {
        // Vor READY angehalten (`halt`): zurück in den Entwurf, nie scharf.
        return ok({ phase: "DRAFT", immediate: false, attention: null }, [notify("info", "job.disarmed")]);
      }
      const interruptedFiring = from === "FIRING" || from === "RECOVERING";
      // J1 ohne Klick: laut und anhalten. Der laufende Versuch endet, der Auftrag ist wieder bereit.
      return ok(
        { phase: "READY", immediate: false, attention: null },
        [{ type: "cancel-schedule" }, notify(interruptedFiring ? "alarm" : "info", "job.disarmed")],
      );
    }
    case "preflightDue":
      return ok({ phase: "PREFLIGHT" }, [{ type: "run-preflight" }]);
    case "fireNow": {
      // AC-26: nur bei offener Anmeldung (kein „ab …“-Zeitstempel) und aktivem Button.
      const problems: ValidationProblem[] = [];
      if (event.opensAt !== null || !event.buttonActive) {
        problems.push("no-opening");
      }
      if (event.conflicts.length > 0) {
        problems.push("plan-point-conflict");
      }
      if (problems.length > 0) {
        return guard(problems);
      }
      const effects: JobEffect[] = state.phase === "ARMED" ? [{ type: "cancel-schedule" }] : [];
      return ok({ phase: "PREFLIGHT", immediate: true, opensAt: null, attention: null }, [...effects, { type: "run-preflight" }]);
    }
    case "preflightOk":
      return state.immediate
        ? ok({ phase: "FIRING" }, [{ type: "fire" }])
        : ok({ phase: "HOLDING" }, [{ type: "start-keepalive" }]);
    case "finalSyncDue":
      return ok({ phase: "FINAL_SYNC" }, [{ type: "run-final-sync" }]);
    case "fireDue":
      return ok({ phase: "FIRING" }, [{ type: "fire" }]);
    case "problem": {
      // Laut Tabelle nur aus aktiven Zuständen erreichbar. Ein Problem in RECOVERING gilt weiter als Unterbrechung des
      // Feuerns: die nächste Wiederaufnahme führt wieder über RECOVERING (D-056).
      const from: ActivePhase = state.phase === "RECOVERING" ? "FIRING" : state.phase as ActivePhase;
      const effects: JobEffect[] = state.phase === "FIRING" ? [{ type: "stop-firing" }] : [];
      return ok(
        { phase: "NEEDS_ATTENTION", attention: { reason: event.reason, from, details: event.details ?? null } },
        [...effects, notify("alarm", attentionCode(event.reason))],
      );
    }
    case "halt": {
      return ok(
        { phase: "NEEDS_ATTENTION", attention: { reason: event.reason, from: "DRAFT", details: event.details ?? null } },
        [notify("alarm", attentionCode(event.reason))],
      );
    }
    case "resume": {
      const from = state.attention?.from;
      if (from === "DRAFT") {
        // Vor READY angehalten: keine Wiederaufnahme, nur `disarm` zurück in den Entwurf.
        return invalid();
      }
      if (from === "FIRING" || from === "RECOVERING") {
        // D-056 (PR-03b B1): nie direkt nach FIRING; erst die Mini-Vorprüfung (Session, URL, Seite, schon angemeldet?).
        return ok({ phase: "RECOVERING", attention: null }, [{ type: "run-recovery-check" }]);
      }
      // Vor dem Feuern: Preflight neu (frische Session, URLs neu auflösen, 04 §9).
      return ok({ phase: "PREFLIGHT", attention: null }, [{ type: "run-preflight" }]);
    }
    case "recovered":
      return ok({ phase: "FIRING" }, [{ type: "fire" }]);
    case "clicked":
      return ok({ clicksByGroup: { ...state.clicksByGroup, [event.lv]: (state.clicksByGroup[event.lv] ?? 0) + 1 } });
    case "tabCrashed":
      // AC-29: Tab neu erzeugen, Seite neu laden, Zustand fortsetzen.
      return ok({}, [{ type: "recreate-tab" }, notify("info", "job.tab-recreated")]);
    case "finished":
      return ok(
        {
          phase: event.outcome,
          outcome: { lv: event.lv ?? null, position: event.position ?? null, alert: event.alert ?? null },
        },
        [notify(outcomeLevel[event.outcome], `job.outcome.${event.outcome}`), { type: "archive" }],
      );
    case "stop":
      // OR-HOST §3 (LB-40c-A-N4): Entschärfen ist eine Nutzeraktion, kein Fehler: Info, kein Alarm (LE-026).
      // Wie J1/H1: Ein erfasster Klick kann wirksam sein → UNCLEAR mit Alarm, kein sicheres „aufgegeben“.
      if (Object.values(state.clicksByGroup).some((clicks) => clicks > 0)) {
        return ok(
          { phase: "UNCLEAR", immediate: false, attention: null, outcome: { lv: null, position: null, alert: null } },
          [{ type: "stop-firing" }, notify("info", "job.stopped-by-user"), notify("alarm", "job.outcome.UNCLEAR"), { type: "archive" }],
        );
      }
      return ok(
        { phase: "GAVE_UP", outcome: { lv: null, position: null, alert: null } },
        [{ type: "stop-firing" }, notify("info", "job.stopped-by-user"), { type: "archive" }],
      );
    case "tooLate":
      // OR-GP18 §2.4: laut und anhalten. Ein erfasster Klick kann wirksam sein → UNCLEAR (wie K1), sonst GAVE_UP.
      if (Object.values(state.clicksByGroup).some((clicks) => clicks > 0)) {
        return ok(
          { phase: "UNCLEAR", immediate: false, attention: null, outcome: { lv: null, position: null, alert: null } },
          [{ type: "stop-firing" }, notify("alarm", "job.click-outcome-unknown"), notify("alarm", "job.outcome.UNCLEAR"), { type: "archive" }],
        );
      }
      return ok(
        { phase: "GAVE_UP", immediate: false, attention: null, outcome: { lv: null, position: null, alert: null } },
        [{ type: "stop-firing" }, notify("alarm", "job.too-late-for-login"), notify("alarm", "job.outcome.GAVE_UP"), { type: "archive" }],
      );
  }
}

/**
 * Wiederaufnahme nach Neustart (04 §9.1) aus dem persistierten Zustand. `now` und `opensAt` in LPIS-Serverzeit.
 * - Scharf und Öffnung in der Zukunft → ARMED, Zeitplan neu, Meldung „wieder scharf“.
 * - Öffnung verstrichen oder Absturz während FIRING → MISSED mit Alarm; „Jetzt anmelden“ nur auf Nutzerwunsch.
 * - NEEDS_ATTENTION bleibt und wird erneut gemeldet; Entwurf, READY, MISSED und Terminalzustände bleiben unverändert.
 */
export function restoreJob(persisted: JobState, now: number): { readonly state: JobState; readonly effects: readonly JobEffect[] } {
  if (!Number.isFinite(now)) {
    throw new RangeError("Invalid restore time");
  }
  const { phase } = persisted;
  if (phase === "NEEDS_ATTENTION") {
    return { state: persisted, effects: [notify("alarm", attentionCode(persisted.attention?.reason ?? "exception"))] };
  }
  if (!isActive(phase)) {
    return { state: persisted, effects: [] };
  }
  const missed = (code: string) => ({
    state: { ...persisted, phase: "MISSED" as const, immediate: false, attention: null },
    effects: [notify("alarm", code)],
  });
  if (phase === "FIRING" || phase === "RECOVERING") {
    return missed("job.interrupted-while-firing");
  }
  if (persisted.immediate || persisted.opensAt === null || persisted.opensAt <= now) {
    return missed("job.missed");
  }
  return {
    state: { ...persisted, phase: "ARMED", attention: null },
    effects: [{ type: "start-schedule" }, notify("info", "job.rearmed-after-restart")],
  };
}
