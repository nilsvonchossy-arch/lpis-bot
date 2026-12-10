/**
 * App-Bridge (UI-0): Vertrag zwischen Engine-Host (Main-Prozess, UI-3) und Oberfläche (Renderer, UI-1/UI-4).
 * Nur Typen, Konstanten und eine reine Abbildung der Engine-Ereignisse; Doku: docs/architektur/ipc-vertrag.md.
 *
 * - Der Renderer spricht nur über `window.platzhirsch` (Preload, OR-SHELL §5) bzw. im Browser über `demo-bridge`.
 *   Der Hauptprozess prüft jede Nutzlast zur Laufzeit gegen diese Typen (`ipc-contract.ts`, D-179).
 * - Texte stehen nie im Vertrag: Meldungen tragen nur einen Schlüssel aus `src/renderer/texte.ts` (P-004, AC-22).
 *   Einzige Ausnahme ist `alert`, der LPIS-Originaltext (AC-09), der unverändert angezeigt wird.
 * - Zeitpunkte sind Unix-Sekunden. Öffnungen und Ergebnisse in LPIS-Serverzeit; angezeigt wird in Europe/Vienna (P-009).
 * - Die Ereignistypen spiegeln `EngineNotice` aus `src/core/ports.ts` lesend (`toAppEvent`). Ändert sich dort etwas,
 *   bricht die Typprüfung hier, nicht erst im Renderer.
 */
import type { ClockWarning } from "../core/clock/clock-math.js";
import type { AttentionReason, JobOutcome, JobPhase, ValidationProblem } from "../core/engine/job-machine.js";
import type { SessionPhase } from "../core/engine/session-machine.js";
import { engineConfig } from "../core/config.js";
import type { EngineNotice, FireLastAnswer, Result } from "../core/ports.js";

/** Höchstzahl der Aufträge je Öffnung (E-031, D-172); eine Stelle: `engineConfig.maxJobsPerOpening` (P-004). */
export const maxJobsPerOpeningDefault = engineConfig.maxJobsPerOpening;

/** Unter dieser Restzeit bis zur Öffnung warnt die Oberfläche beim Scharfschalten (OR-40c §3 H6). */
export const tooCloseSeconds = 60;

export type NoticeLevel = "info" | "result" | "alarm";
export type WaitlistRule = "firstChoice" | "none";
export type WaitlistPosition = { readonly position: number; readonly total: number };

// ---------------------------------------------------------------------------------------------------------------
// Daten, die der Renderer anzeigt
// ---------------------------------------------------------------------------------------------------------------

/** Eingabe beim Anlegen oder Ändern (04 §1, `JobSpec` ohne `id`). LV-Nummern in Wunschreihenfolge. */
export interface JobDraft {
  readonly sppId: string;
  readonly groups: readonly string[];
  readonly waitlist: WaitlistRule;
  /** Manuell gesetzte exakte Öffnung (D-047); `null`: der minutengenaue Wert der Kursseite gilt. */
  readonly opensAt: number | null;
  /**
   * LB-VORLAUF (D-346): Vorlauf dieses Auftrags in Sekunden relativ zur Öffnung (−3 … +0,02, `arrivalOffsetRange`).
   * Fehlt oder `null`: Standard `clockConfig.arrivalOffset`, −2 s (D-348). Optional, damit ältere Entwürfe gültig bleiben.
   */
  readonly arrivalOffset?: number | null;
}

/** Gründe für NEEDS_ATTENTION, deckungsgleich mit der Engine (seit LB-40c-A, fa657cc). */
export type AppAttentionReason = AttentionReason;

/** Hinweise ohne Zustandswechsel, die die Karte zusätzlich zeigt. */
export type JobHint =
  /** Öffnung weniger als `tooCloseSeconds` entfernt (H6). */
  | "too-close"
  /** Für die Öffnung sind schon `maxJobsPerOpening` Aufträge scharf (D-172); dieser kann nicht scharf werden. */
  | "opening-full"
  /**
   * D-191 / GP32 F5: scharf im Live-Modus, aber für die Zielaktion gibt es nur eine synthetische Klicksignatur (keine
   * erkundete). Der Klick wird in LPIS gesperrt bleiben (Live-Riegel); dauerhafter Hinweis statt Vollbild-Alarm.
   */
  | "synthetic-signature";

export interface JobView {
  readonly id: string;
  readonly sppId: string;
  /** Planpunkt-Name aus dem eigenen Studienplan (Anzeige); keine Daten anderer Personen. */
  readonly title: string;
  readonly groups: readonly string[];
  readonly waitlist: WaitlistRule;
  readonly opensAt: number | null;
  readonly opensAtSource: "page" | "manual" | null;
  /** LB-VORLAUF (D-348): eigener Vorlauf in Sekunden; fehlt = Standard `clockConfig.arrivalOffset`, −2 s. */
  readonly arrivalOffset?: number | null;
  readonly phase: JobPhase;
  /** „Jetzt anmelden“ (AC-26) läuft oder lief. */
  readonly immediate: boolean;
  readonly attention: { readonly reason: AppAttentionReason; readonly details: string | null } | null;
  readonly outcome: {
    readonly outcome: JobOutcome;
    readonly lv: string | null;
    /** Wartelistenposition (AC-07, LB-41); `null`, wenn LPIS keine zeigt. */
    readonly position: WaitlistPosition | null;
    /** LPIS-Originaltext (AC-09). */
    readonly alert: string | null;
    /**
     * PR-44 M2: Warum ein GAVE_UP endete. „Kein Platz“ nur bei `no-place`; fehlt der Wert (alter Stand, Stopp ohne
     * Ergebnis), zeigt die Oberfläche „Nicht angemeldet“, nie „Kein Platz“.
     */
    readonly endReason?: EndReason | null;
  } | null;
  /** Letzte Meldung zu diesem Auftrag (Text-Schlüssel). */
  readonly lastNotice: { readonly level: NoticeLevel; readonly code: string } | null;
  readonly hints: readonly JobHint[];
  /** GP32/GP33 F3, D-250: Fassung des Auftrags (jede Änderung, jeder Lauf zählt hoch); `job.arm` schickt sie mit. */
  readonly revision?: number;
}

export interface SessionView {
  readonly phase: SessionPhase;
  /** Seit wann der Zustand gilt (Unix-Sekunden); `null`, wenn unbekannt. */
  readonly since: number | null;
  /**
   * LB-HOST1-N7 (OR-HOST-D, D-307): Die Verlängerung der bestehenden Anmeldung verlangt eine Eingabe; der Auftrag läuft
   * weiter, die App bietet die Anmeldung an (Auslöser für genau einen stillen Versuch).
   */
  readonly renewal?: "interactive-required";
}

/** Uhrstatus aus der letzten Messung (`EngineNotice` `clock-warnings`) plus Offset für den Countdown. */
export interface ClockView {
  readonly measuredAt: number | null;
  readonly warnings: readonly ClockWarning[];
  readonly visible: readonly ClockWarning[];
  readonly alarm: boolean;
  /** LPIS-Serverzeit minus PC-Zeit in Sekunden; `null` vor der ersten Messung. Liefert der Host, nicht die Engine. */
  readonly serverOffset: number | null;
}

export interface LimitsView {
  readonly maxJobsPerOpening: number;
  /** Scharfe bzw. laufende Aufträge je Öffnung, nach `opensAt` sortiert. */
  readonly openings: readonly { readonly opensAt: number; readonly jobs: number }[];
}

export interface PlanGroup {
  readonly lv: string;
  readonly free: number | null;
  readonly capacity: number | null;
  readonly waitlist: number | null;
}

export interface PlanPoint {
  readonly sppId: string;
  readonly title: string;
  readonly opensAt: number | null;
  readonly groups: readonly PlanGroup[];
}

export interface PlanView {
  readonly fetchedAt: number;
  readonly planPoints: readonly PlanPoint[];
}

/**
 * GP24 G1 (UI-3-ANSCHLUSS): Grenzen eines Studienplans, bevor er in den Host-Zustand oder an die Oberfläche geht.
 * Listenlängen begrenzt; Zeitpunkte (Unix-Sekunden) nur im darstellbaren Datumsbereich (`Date` bis ±8,64·10¹⁵ ms).
 */
export const planLimits = { planPoints: 500, groupsPerPoint: 100, maxInstantSec: 8.64e12 } as const;

/** Gesamtzustand beim Start der Oberfläche; danach kommen nur Ereignisse. */
export interface AppSnapshot {
  readonly jobs: readonly JobView[];
  readonly session: SessionView;
  readonly clock: ClockView;
  readonly limits: LimitsView;
  readonly plan: PlanView | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Befehle (Renderer → Main)
// ---------------------------------------------------------------------------------------------------------------

export interface AppCommands {
  "app.snapshot": { readonly payload: Record<never, never>; readonly reply: AppSnapshot };
  "job.create": { readonly payload: { readonly draft: JobDraft }; readonly reply: JobView };
  "job.update": { readonly payload: { readonly id: string; readonly draft: JobDraft }; readonly reply: JobView };
  "job.delete": { readonly payload: { readonly id: string }; readonly reply: { readonly id: string } };
  /**
   * D-250 (OR-ANSCHLUSS F5): nur Auftrag und gezeigte Fassung. Die Bestätigung „synthetische Signatur“ holt der
   * Hauptprozess selbst (nativer Dialog); der Renderer kann nie bestätigen (kein Token, kein Flag).
   */
  "job.arm": { readonly payload: { readonly id: string; readonly revision?: number }; readonly reply: JobView };
  "job.disarm": { readonly payload: { readonly id: string }; readonly reply: JobView };
  /** Stoppt einen laufenden Auftrag (auch während FIRING); Folgezustand bestimmt die Engine. */
  "job.stop": { readonly payload: { readonly id: string }; readonly reply: JobView };
  /** „Jetzt anmelden“ (AC-26): nur auf ausdrücklichen Nutzerwunsch, z. B. nach MISSED oder bei offener Anmeldung. */
  "job.runNow": { readonly payload: { readonly id: string }; readonly reply: JobView };
  "session.openLogin": { readonly payload: Record<never, never>; readonly reply: SessionView };
  "plan.load": { readonly payload: Record<never, never>; readonly reply: PlanView };
  /**
   * T5 (AC-16, UI-5b): Der Nutzer bestätigt im Alarm-Dialog. `jobId` = bestätigter Auftrag; `null` bestätigt alle.
   * Der Wiederholungston endet erst, wenn kein Alarm mehr offen ist (`AlarmPolicy.acknowledge`).
   */
  "alarm.acknowledge": { readonly payload: { readonly jobId: string | null }; readonly reply: Record<never, never> };
  /** T5 (AC-16 Unterkriterium): Testalarm aus den Einstellungen, einmal Benachrichtigung, Fenster nach vorn und Ton. */
  "alarm.test": { readonly payload: Record<never, never>; readonly reply: Record<never, never> };
  /** LB-OBS1 (D-284): Ordner mit den Engine-Logs im Dateimanager öffnen (S-03). */
  "app.openLogFolder": { readonly payload: Record<never, never>; readonly reply: Record<never, never> };
}

export type AppCommandType = keyof AppCommands;

export const appCommandTypes = [
  "app.snapshot", "job.create", "job.update", "job.delete", "job.arm", "job.disarm", "job.stop", "job.runNow",
  "session.openLogin", "plan.load", "alarm.acknowledge", "alarm.test", "app.openLogFolder",
] as const satisfies readonly AppCommandType[];

/** Töne der Alarm-Politik (`src/main/t5/alarm-policy.ts`, UI-5a); der Renderer erzeugt sie selbst (WebAudio). */
export const alarmSounds = ["success", "waitlist", "no-place", "gave-up", "alarm"] as const;
export type AlarmSoundName = (typeof alarmSounds)[number];
/**
 * PR-44 M2 (PR-40 G1): Grund für das Ende eines GAVE_UP. Nur `no-place` ist eine Platzantwort („Kein Platz“); alle
 * anderen heißen „Nicht angemeldet“ mit Grund.
 */
export const endReasons = ["no-place", "stopped", "recovery-deadline", "too-late-for-login", "network", "button-changed", "other"] as const;
export type EndReason = (typeof endReasons)[number];

/** Meldungen, die ein GAVE_UP ohne Platzantwort erklären (Text-Schlüssel des Kerns bzw. Hosts). */
const endReasonCodes: Readonly<Record<string, EndReason>> = {
  "job.stopped-by-user": "stopped",
  "job.recovery-deadline": "recovery-deadline",
  "job.too-late-for-login": "too-late-for-login",
  "job.started-too-late": "too-late-for-login",
};

/** Ergebnis-Meldungen (`job.outcome.*`) sagen nichts über den Grund; sie stehen nach dem Grund. */
export const isOutcomeNotice = (code: string): boolean => code.startsWith("job.outcome.");

/**
 * Grund eines GAVE_UP (PR-44b M2-Rest, D-240). „Kein Platz“ (`no-place`) **nur**, wenn der Kern eine Platzantwort
 * belegt (`lastAnswer: "full"`: jede Wunschgruppe ausdrücklich ohne freien Platz). `network`/`button-changed` vom
 * Kern → dieser Grund. Ohne belastbare Beobachtung (`none`, fehlend) erklärt die letzte Auftragsmeldung des Laufs den
 * Grund (Stopp, Erholungsfrist, zu später Login); sonst `other`. Fehlende Information wird nie zu „Kein Platz“.
 */
export function endReasonOf(
  lastAnswer: FireLastAnswer | undefined,
  notice: { readonly level: NoticeLevel; readonly code: string } | null,
): EndReason {
  if (lastAnswer === "full") return "no-place";
  if (lastAnswer === "network" || lastAnswer === "button-changed") return lastAnswer;
  return (notice !== null ? endReasonCodes[notice.code] : undefined) ?? "other";
}

/** Hinweise der Strom-/Netz-Politik (`src/main/t5/power-policy.ts`, UI-5a). */
export const powerCodes = ["battery-low", "battery-unknown", "network-lost", "network-back"] as const;
export type PowerCode = (typeof powerCodes)[number];

/** Fehler eines Befehls; die Oberfläche zeigt dazu den Text `texts.notify[...]` bzw. eine Feldmeldung. */
export type AppCommandError =
  | { readonly code: "invalid-payload" }
  | { readonly code: "unknown-job"; readonly id: string }
  /** Der Zustandsautomat lehnt den Übergang ab (`JobRejection` `invalid-transition`). */
  | { readonly code: "invalid-transition"; readonly phase: JobPhase }
  /** Validierung fehlgeschlagen (`JobRejection` `guard-failed`), Probleme je Feld. */
  | { readonly code: "guard-failed"; readonly problems: readonly ValidationProblem[] }
  /** Fünfergrenze der Öffnung erreicht (D-172). */
  | { readonly code: "opening-full"; readonly opensAt: number; readonly limit: number }
  /**
   * Die Aufträge dieser Öffnung laufen schon (Engine-Lauf gestartet, UI-3-H4). Ein weiterer Auftrag kann nicht mehr
   * beitreten, weil Wartepunkt, Zählfenster und Bremse einer Öffnung gemeinsam sind (D-109, D-128, D-049 a).
   */
  | { readonly code: "opening-running"; readonly opensAt: number }
  /** Die Öffnung ist schon verstrichen (ab Beginn des Zählfensters); möglich ist nur „Jetzt anmelden“ (AC-26). */
  | { readonly code: "opening-passed"; readonly opensAt: number }
  /** Höchstzahl gleichzeitiger Aufträge (`engineConfig.maxParallelJobs`, AC-10) erreicht. */
  | { readonly code: "too-many-jobs"; readonly limit: number }
  /** Host oder LPIS nicht erreichbar (z. B. Studienplan ohne Session). */
  | { readonly code: "unavailable" }
  /** GP24 G2: Der Hauptprozess hat nachgefragt, der Nutzer hat „Behalten“ gewählt (nichts geändert). */
  | { readonly code: "cancelled" }
  /** GP32 F3: Der Auftrag wurde während der Rückfrage geändert; die bestätigte Fassung ist nicht mehr aktuell. */
  | { readonly code: "stale" };

export type AppReply<C extends AppCommandType> = Result<AppCommands[C]["reply"], AppCommandError>;

// ---------------------------------------------------------------------------------------------------------------
// Ereignisse (Main → Renderer)
// ---------------------------------------------------------------------------------------------------------------

type EngineNotify = Extract<EngineNotice, { kind: "notify" }>;
type EngineFinished = Extract<EngineNotice, { kind: "job-finished" }>;
type EngineClock = Extract<EngineNotice, { kind: "clock-warnings" }>;

/** Meldung mit Text-Schlüssel, deckungsgleich mit `EngineNotice` `notify` (seit LB-40c-A). */
export type NotifyPayload = Omit<EngineNotify, "kind">;
export type FinishedPayload = Omit<EngineFinished, "kind" | "outcome"> & { readonly outcome: JobOutcome };
export type ClockPayload = Omit<EngineClock, "kind">;

export type AppEvent =
  | { readonly type: "job.changed"; readonly job: JobView }
  | { readonly type: "job.removed"; readonly id: string }
  | { readonly type: "notify"; readonly notice: NotifyPayload }
  | { readonly type: "job.finished"; readonly result: FinishedPayload }
  | { readonly type: "clock.changed"; readonly clock: ClockPayload; readonly serverOffset: number | null }
  | { readonly type: "session.changed"; readonly session: SessionView }
  | { readonly type: "limits.changed"; readonly limits: LimitsView }
  | { readonly type: "plan.updated"; readonly plan: PlanView }
  /** T5: Ton abspielen; `null` beendet einen laufenden Alarmton (Bestätigung). */
  | { readonly type: "alarm.sound"; readonly sound: AlarmSoundName | null }
  /** T5: Strom-/Netzhinweis zeigen oder entfernen (AC-14). `network-back` kommt nur als einmaliges `show`. */
  | { readonly type: "power.changed"; readonly kind: "show" | "clear"; readonly code: PowerCode };

export type AppEventType = AppEvent["type"];

export const appEventTypes = [
  "job.changed", "job.removed", "notify", "job.finished", "clock.changed", "session.changed", "limits.changed",
  "plan.updated", "alarm.sound", "power.changed",
] as const satisfies readonly AppEventType[];

/** Die API, die der Preload als `window.platzhirsch` bereitstellt (UI-3-H4) und `demo-bridge` nachbildet. */
export interface AppBridge {
  invoke<C extends AppCommandType>(type: C, payload: AppCommands[C]["payload"]): Promise<AppReply<C>>;
  /**
   * GP24 G2: Der Hauptprozess fragt vor `job.delete` selbst nach (nativer Dialog). Dann fragt die Oberfläche nicht noch
   * einmal; ohne diese Angabe (Klickdummy, Tests) bestätigt die Oberfläche selbst.
   */
  readonly hostConfirmsDelete?: true;
  /** Liefert ab sofort alle Ereignisse; die Rückgabe meldet ab. */
  subscribe(listener: (event: AppEvent) => void): () => void;
}

const knownOutcomes: Readonly<Record<JobOutcome, true>> = {
  REGISTERED: true, WAITLISTED: true, ALREADY_REGISTERED: true, NEVER_OPENED: true, GAVE_UP: true, UNCLEAR: true,
};

function isOutcome(value: string): value is JobOutcome {
  return Object.hasOwn(knownOutcomes, value);
}

/**
 * Bildet ein Engine-Ereignis auf das App-Ereignis ab (für den Host, UI-3). Ein unbekanntes `outcome` wird nicht still
 * angezeigt, sondern als `UNCLEAR` mit Alarm gemeldet (L5, AC-09: „unklar“ immer mit Alarm).
 */
export function toAppEvent(notice: EngineNotice, serverOffset: number | null = null): readonly AppEvent[] {
  switch (notice.kind) {
    case "notify": {
      const { kind: _kind, ...rest } = notice;
      return [{ type: "notify", notice: rest }];
    }
    case "clock-warnings": {
      const { kind: _kind, ...rest } = notice;
      return [{ type: "clock.changed", clock: rest, serverOffset }];
    }
    case "job-finished": {
      const { kind: _kind, outcome, ...rest } = notice;
      if (isOutcome(outcome)) {
        return [{ type: "job.finished", result: { ...rest, outcome } }];
      }
      return [
        { type: "job.finished", result: { ...rest, outcome: "UNCLEAR" } },
        { type: "notify", notice: { source: "job", jobId: notice.jobId, level: "alarm", code: "job.outcome.UNCLEAR" } },
      ];
    }
  }
}
