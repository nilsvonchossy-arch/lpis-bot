/**
 * T5-Anbindung des Alarms an Electron (AC-16, UI-5b). Die Entscheidungen trifft `AlarmPolicy` (UI-5a); dieser Treiber
 * führt nur ihre Befehle aus:
 * - `notify`        → OS-Benachrichtigung (`Notification`, stumm, weil der Ton aus der App kommt), bei `alarm` dringend.
 * - `playSound`     → Ereignis `alarm.sound` an die Oberfläche (WebAudio im Renderer, keine Datei, keine Abhängigkeit).
 * - `stopSound`     → `alarm.sound` mit `null`; der Wiederholungstimer wird gelöscht.
 * - `bringToFront`  → Fenster wiederherstellen, zeigen, fokussieren.
 * - `scheduleRepeat`→ genau ein Einmal-Timer; bei Ablauf `policy.repeat()`.
 * Er beobachtet die App-Ereignisse des Hosts (`observe`): Ergebnisse (`job.finished`) und Alarm-Meldungen (`notify`
 * mit `level: "alarm"`). Electron kommt als Schnittstelle herein (Tests mit Fakes, P-008). Texte liefert der Aufrufer
 * (P-004); der Treiber kennt nur Textschlüssel.
 */
import type { Logger } from "../core/ports.js";
import type { JobOutcome, JobPhase } from "../core/engine/job-machine.js";
import { endReasonOf, isOutcomeNotice, type AlarmSoundName, type AppEvent, type EndReason, type NoticeLevel } from "../shared/app-bridge.js";
import {
  AlarmPolicy, type AlarmClock, type AlarmCommand, type AlarmResultKind, type AlarmSeverity, type AlarmSound,
} from "../main/t5/alarm-policy.js";
import { errorKind } from "./details.js";

// Typprüfung: Die Tonnamen des Vertrags und der Politik sind dieselben (sonst bricht `tsc`).
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const alarmSoundsMatch: Same<AlarmSound, AlarmSoundName> = true;

export interface NotificationLike {
  show(): void;
  on(event: "click", listener: () => void): unknown;
}

export interface NotificationOptions {
  readonly title: string;
  readonly body: string;
  /** Der Ton kommt aus der App (`alarm.sound`); das System soll nicht zusätzlich klingeln. */
  readonly silent: true;
  readonly urgency: "normal" | "critical";
}

export interface WindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

export interface TimerLike {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** Texte der OS-Benachrichtigung (P-004: Wortlaut aus `texte.ts` `app.osNotification`, hier nur nachgeschlagen). */
export interface AlarmTexts {
  readonly title: string;
  /** Text zu einem Textschlüssel der Politik; unbekannt → `null` (dann `fallback`, nie der Schlüssel selbst). */
  body(textKey: string): string | null;
  readonly fallback: string;
}

export interface AlarmDriverDeps {
  readonly clock: AlarmClock;
  /** `null`, wenn das System keine Benachrichtigungen kann (`Notification.isSupported()`). */
  readonly createNotification: ((options: NotificationOptions) => NotificationLike) | null;
  readonly window: () => WindowLike | null;
  readonly emit: (event: AppEvent) => void;
  readonly timer: TimerLike;
  readonly texts: AlarmTexts;
  readonly logger?: Logger;
}

/**
 * Ergebnis der Engine → Ergebnisart der Politik. „Kein Platz“ ist nie ein Erfolg (D-205). GAVE_UP hängt vom Grund ab
 * (PR-44 M2, `gaveUpKinds`).
 */
const resultKinds: Readonly<Record<Exclude<JobOutcome, "GAVE_UP">, AlarmResultKind>> = {
  REGISTERED: "success",
  ALREADY_REGISTERED: "success",
  WAITLISTED: "waitlist",
  // Nicht geöffnet: aufgegeben ohne Klick (kein Alarm, nur Meldung und Ton).
  NEVER_OPENED: "gave-up",
  UNCLEAR: "unclear",
};

/** Phasen eines laufenden Laufs (ein Wechsel zwischen ihnen beginnt keinen neuen Lauf). */
const runningPhases: ReadonlySet<JobPhase> = new Set(["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "RECOVERING"]);

/** PR-44 M2: „Kein Platz“ nur bei echter Platzantwort; sonst „Nicht angemeldet“ mit Grund. */
const gaveUpKinds: Readonly<Record<EndReason, AlarmResultKind>> = {
  "no-place": "no-place",
  stopped: "not-registered-stopped",
  "recovery-deadline": "not-registered-recovery-deadline",
  "too-late-for-login": "not-registered-too-late-for-login",
  network: "not-registered-network",
  "button-changed": "not-registered-button-changed",
  other: "not-registered",
};

export class AlarmDriver {
  private readonly policy: AlarmPolicy;
  private repeatHandle: unknown = null;
  /** PR-44 M2: letzte Meldung je Auftrag ohne `job.outcome.*` (Grund eines GAVE_UP), bis zu seinem Ergebnis. */
  private readonly reasons = new Map<string, { readonly level: NoticeLevel; readonly code: string }>();
  private readonly phases = new Map<string, JobPhase>();

  constructor(private readonly deps: AlarmDriverDeps) {
    this.policy = new AlarmPolicy(deps.clock);
  }

  /** Vom Host für jedes App-Ereignis gerufen (zusätzlich zum Senden an die Oberfläche). Wirft nie. */
  observe(event: AppEvent): void {
    try {
      if (event.type === "job.finished") {
        const { jobId, outcome } = event.result;
        const kind = outcome === "GAVE_UP" ? gaveUpKinds[endReasonOf(event.result.lastAnswer, this.reasons.get(jobId) ?? null)] : resultKinds[outcome];
        this.reasons.delete(jobId);
        this.run(this.policy.result(jobId, kind));
        return;
      }
      if (event.type === "job.changed") {
        // Ein neuer Lauf beginnt (Wechsel aus einem ruhenden Zustand nach ARMED/PREFLIGHT): alte Gründe gelten nicht mehr.
        // Nur beim Wechsel, nicht bei jeder Wiederholung: Die Phase im Host kann während des Laufs nachhinken.
        const { id, phase } = event.job;
        const previous = this.phases.get(id);
        this.phases.set(id, phase);
        if ((phase === "ARMED" || phase === "PREFLIGHT") && (previous === undefined || !runningPhases.has(previous))) {
          this.reasons.delete(id);
        }
        return;
      }
      if (event.type === "job.removed") {
        this.phases.delete(event.id);
        this.reasons.delete(event.id);
        return;
      }
      if (event.type === "notify" && event.notice.jobId !== null && !isOutcomeNotice(event.notice.code)) {
        this.reasons.set(event.notice.jobId, { level: event.notice.level, code: event.notice.code });
      }
      // Meldungen `job.outcome.*` kommen schon über `job.finished` als Ergebnis (sonst käme der Alarm doppelt).
      if (event.type === "notify" && event.notice.level === "alarm" && !isOutcomeNotice(event.notice.code)) {
        // Alarme ohne Auftrag (Session, Öffnung) laufen unter ihrer Quelle; bestätigt wird dann mit `null` (alle).
        this.run(this.policy.attention(event.notice.jobId ?? `source:${event.notice.source}`, event.notice.code));
      }
    } catch (error) {
      this.deps.logger?.log("alarm.observe-failed", { error: errorKind(error) });
    }
  }

  /** Bestätigung aus dem Alarm-Dialog: stoppt nur, wenn danach kein Alarm mehr offen ist. */
  acknowledge(jobId: string | null): void {
    this.run(this.policy.acknowledge(jobId ?? undefined));
  }

  /** Testknopf in den Einstellungen (AC-16 Unterkriterium): ändert laufende Alarme nicht. */
  test(): void {
    this.run(this.policy.testAlarm());
  }

  dispose(): void {
    this.clearRepeat();
  }

  private run(commands: readonly AlarmCommand[]): void {
    for (const command of commands) {
      try {
        this.execute(command);
      } catch (error) {
        // Ein fehlgeschlagener Befehl (z. B. keine Benachrichtigung möglich) hält die übrigen nicht auf (L5: laut).
        this.deps.logger?.log("alarm.command-failed", { kind: command.kind, error: errorKind(error) });
      }
    }
  }

  private execute(command: AlarmCommand): void {
    switch (command.kind) {
      case "notify":
        this.notify(command.textKey, command.severity);
        return;
      case "playSound":
        this.deps.emit({ type: "alarm.sound", sound: command.sound });
        return;
      case "stopSound":
        this.clearRepeat();
        this.deps.emit({ type: "alarm.sound", sound: null });
        return;
      case "bringToFront":
        this.bringToFront();
        return;
      case "scheduleRepeat":
        this.clearRepeat();
        this.repeatHandle = this.deps.timer.set(() => {
          this.repeatHandle = null;
          this.run(this.policy.repeat());
        }, command.ms);
        return;
    }
  }

  private notify(textKey: string, severity: AlarmSeverity): void {
    const create = this.deps.createNotification;
    if (!create) {
      this.deps.logger?.log("alarm.notification-unsupported", { severity });
      return;
    }
    const { texts } = this.deps;
    const notification = create({
      title: texts.title,
      body: texts.body(textKey) ?? texts.fallback,
      silent: true,
      urgency: severity === "alarm" ? "critical" : "normal",
    });
    notification.on("click", () => this.bringToFront());
    notification.show();
  }

  private bringToFront(): void {
    const window = this.deps.window();
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  private clearRepeat(): void {
    if (this.repeatHandle !== null) {
      this.deps.timer.clear(this.repeatHandle);
      this.repeatHandle = null;
    }
  }
}

/** Hilfe für die Verdrahtung: ein `emit`, das an die Oberfläche sendet und den Alarm-Treiber beobachten lässt. */
export function observingEmit(send: (event: AppEvent) => void, driver: () => AlarmDriver | null): (event: AppEvent) => void {
  return (event) => {
    send(event);
    driver()?.observe(event);
  };
}
