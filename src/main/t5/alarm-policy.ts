export const ALARM_REPEAT_MS = 5_000;

const resultTextKeys = {
  success: "job.result.success",
  waitlist: "job.result.waitlist",
  "no-place": "job.result.no-place",
  // PR-44 M2: GAVE_UP ohne Platzantwort heißt „Nicht angemeldet“ mit Grund, nie „Kein Platz“.
  "not-registered-stopped": "job.result.not-registered.stopped",
  "not-registered-recovery-deadline": "job.result.not-registered.recovery-deadline",
  "not-registered-too-late-for-login": "job.result.not-registered.too-late-for-login",
  // UI-REASON (D-240): Grund aus `job.finished.lastAnswer` des Kerns.
  "not-registered-network": "job.result.not-registered.network",
  "not-registered-button-changed": "job.result.not-registered.button-changed",
  "not-registered": "job.result.not-registered.other",
  unclear: "job.result.unclear",
  "gave-up": "job.result.gave-up",
  missed: "job.result.missed",
} as const;
const testAlarmTextKey = "settings.test-alarm";

export type AlarmResultKind = keyof typeof resultTextKeys;
/** PR-44 M1: Warteliste hat einen eigenen ruhigen Ton und eine eigene Schwere (nicht wie Erfolg, nicht wie Alarm). */
export type AlarmSound = "success" | "waitlist" | "no-place" | "gave-up" | "alarm";
export type AlarmSeverity = "result" | "waitlist" | "warning" | "alarm";

/** Alle Textschlüssel der Politik (Test „Schlüssel vollständig“, PR-38 G4). */
export const alarmTextKeys: readonly string[] = [...Object.values(resultTextKeys), testAlarmTextKey];

export type AlarmCommand =
  | { readonly kind: "notify"; readonly textKey: string; readonly severity: AlarmSeverity }
  | { readonly kind: "playSound"; readonly sound: AlarmSound }
  | { readonly kind: "bringToFront" }
  | { readonly kind: "scheduleRepeat"; readonly ms: number }
  | { readonly kind: "stopSound" };

export interface AlarmClock {
  nowMs(): number;
}

/**
 * Der Host hält einen einzelnen Einmal-Timer. `scheduleRepeat` ersetzt ihn und ruft bei Ablauf `repeat()` auf.
 * `stopSound` beendet den Alarmton und löscht den Timer. Die Policy führt selbst keine Befehle aus.
 */
export class AlarmPolicy {
  private readonly pending = new Map<string, string>();
  private repeatAtMs: number | null = null;

  constructor(private readonly clock: AlarmClock) {}

  /** Für `gave-up` übergibt der Host, ob in diesem Lauf schon ein Klick ausgelöst wurde. */
  result(jobId: string, kind: AlarmResultKind, afterClick = false): readonly AlarmCommand[] {
    const textKey = resultTextKeys[kind];
    if (kind === "unclear" || kind === "missed" || (kind === "gave-up" && afterClick)) {
      return this.raise(jobId, textKey);
    }

    switch (kind) {
      case "no-place":
        return [
          { kind: "notify", textKey, severity: "warning" },
          { kind: "playSound", sound: "no-place" },
        ];
      case "gave-up":
        return [
          { kind: "notify", textKey, severity: "result" },
          { kind: "playSound", sound: "gave-up" },
        ];
      case "not-registered-stopped":
      case "not-registered-recovery-deadline":
      case "not-registered-too-late-for-login":
      case "not-registered-network":
      case "not-registered-button-changed":
      case "not-registered":
        return [
          { kind: "notify", textKey, severity: "warning" },
          { kind: "playSound", sound: "gave-up" },
        ];
      case "waitlist":
        return [
          { kind: "notify", textKey, severity: "waitlist" },
          { kind: "playSound", sound: "waitlist" },
        ];
      default:
        return [
          { kind: "notify", textKey, severity: "result" },
          { kind: "playSound", sound: "success" },
        ];
    }
  }

  /** `code` ist der vom Host gelieferte Textschlüssel. */
  attention(jobId: string, code: string): readonly AlarmCommand[] {
    return this.raise(jobId, code);
  }

  /** Ohne Auftragskennung werden alle Alarme bestätigt. */
  acknowledge(jobId?: string): readonly AlarmCommand[] {
    if (jobId === undefined) {
      this.pending.clear();
    } else {
      this.pending.delete(jobId);
    }
    if (this.pending.size > 0 || this.repeatAtMs === null) {
      return [];
    }
    this.repeatAtMs = null;
    return [{ kind: "stopSound" }];
  }

  /** Ein Test spielt den Alarm einmal ab und verändert laufende Alarme nicht. */
  testAlarm(): readonly AlarmCommand[] {
    return [
      { kind: "notify", textKey: testAlarmTextKey, severity: "alarm" },
      { kind: "bringToFront" },
      { kind: "playSound", sound: "alarm" },
    ];
  }

  repeat(): readonly AlarmCommand[] {
    if (this.repeatAtMs === null) {
      return [];
    }
    const now = this.clock.nowMs();
    const remaining = this.repeatAtMs - now;
    if (remaining > 0) {
      return [{ kind: "scheduleRepeat", ms: Math.ceil(remaining) }];
    }
    return this.ring(now);
  }

  private raise(jobId: string, textKey: string): readonly AlarmCommand[] {
    if (this.pending.get(jobId) === textKey) {
      return [];
    }
    this.pending.set(jobId, textKey);
    const commands: AlarmCommand[] = [
      { kind: "notify", textKey, severity: "alarm" },
      { kind: "bringToFront" },
    ];
    if (this.repeatAtMs === null) {
      commands.push(...this.ring(this.clock.nowMs()));
    }
    return commands;
  }

  private ring(now: number): readonly AlarmCommand[] {
    this.repeatAtMs = now + ALARM_REPEAT_MS;
    return [
      { kind: "playSound", sound: "alarm" },
      { kind: "scheduleRepeat", ms: ALARM_REPEAT_MS },
    ];
  }
}
