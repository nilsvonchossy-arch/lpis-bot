import type { GroupRow } from "./model.js";

type ObservedButton = Pick<NonNullable<GroupRow["button"]>, "action" | "enabled">;

/** Button, Status und Position müssen aus der Zielzeile der gewünschten LV stammen. */
export interface ClassificationObservation {
  readonly alert: string | null;
  readonly button: ObservedButton | null;
  readonly status: string | null;
  readonly pageChanged: boolean;
  readonly waitlistPositionTitle?: string | null;
  /** Text des am Titel erkannten Positionsfelds, falls der Titel nur die Beschriftung enthält. */
  readonly waitlistPositionText?: string | null;
}

export interface WaitlistPosition {
  readonly position: number;
  readonly total: number;
}

export type Classification =
  | { readonly kind: "WAITLISTED"; readonly alert: string | null; readonly position: WaitlistPosition | null }
  | { readonly kind: "REGISTERED" | "ALREADY_REGISTERED" | "NOT_REGISTERED_RETRY" | "UNCLEAR"; readonly alert: string | null };

export interface ClassificationPatterns {
  readonly waitlistAlert: readonly RegExp[];
  readonly waitlistStatus: readonly RegExp[];
  readonly alreadyRegisteredAlert: readonly RegExp[];
  readonly failureAlert: readonly RegExp[];
}

export const classificationPatterns: ClassificationPatterns = {
  waitlistAlert: [
    /\bwarteliste(?:n(?:eintrag|platz)?)?\b/iu,
    /\b(?:waiting[\s-]*list|wait[\s-]*list(?:ed)?)\b/iu,
  ],
  waitlistStatus: [
    /^(?:wartelisteneintrag|auf der warteliste)$/iu,
    /^(?:on (?:the )?waiting[\s-]*list|wait[\s-]*listed)$/iu,
  ],
  alreadyRegisteredAlert: [
    /\b(?:bereits|schon)\b[^.!?]*\b(?:angemeldet|registriert)\b/iu,
    /\balready\s+(?:registered|enrolled|signed up)\b/iu,
  ],
  failureAlert: [
    /\b(?:fehlgeschlagen|abgelaufen|geschlossen|nicht möglich|not possible|failed|expired|closed|unable to)\b/iu,
    /\b(?:kein(?:e[nmrs]?)?\s+warteliste|warteliste\s+(?:ist\s+)?voll|nicht\s+(?:(?:bereits|erfolgreich)\s+)?(?:angemeldet|registriert|auf\s+(?:der|die)\s+warteliste))\b/iu,
    /\b(?:waiting[\s-]*list|wait[\s-]*list)\s+(?:is\s+)?full\b/iu,
    /\b(?:no\s+(?:waiting[\s-]*list|wait[\s-]*list)|not\s+(?:(?:already\s+)?(?:registered|enrolled)|on\s+(?:the\s+)?(?:waiting[\s-]*list|wait[\s-]*list)))\b/iu,
  ],
};

const positionPattern = /^(\d+)\s*\/\s*(\d+)$/u;
const positionTitlePrefix = /^(?:(?:aktuelle\s+)?wartelistenposition(?:\s*\/\s*anzahl wartelisteneinträge)?|waiting[\s-]*list position|position)\s*:?\s*/iu;

function matches(value: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => (pattern.global || pattern.sticky ? new RegExp(pattern) : pattern).test(value));
}

function parsePosition(value: string, waitingRow: boolean): WaitlistPosition | null {
  const match = positionPattern.exec(value);
  if (!match) {
    return null;
  }
  const position = Number(match[1]);
  const total = Number(match[2]);
  // Bei bestätigter Zielzeile gelten Rang und Zähler wie angezeigt, auch wenn sie auseinanderlaufen.
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(total) || position < 1 || total < 1 || (!waitingRow && position > total)) {
    return null;
  }
  return { position, total };
}

export function classify(
  observation: ClassificationObservation,
  patterns: ClassificationPatterns = classificationPatterns,
): Classification {
  const { alert, button, status, pageChanged, waitlistPositionTitle, waitlistPositionText } = observation;
  const message = (alert ?? "").trim().replace(/\s+/gu, " ");
  const activeSignup = button?.enabled && (button.action === "register" || button.action === "waitlist");
  const waitlistedStatus = matches((status ?? "").trim(), patterns.waitlistStatus);
  if (activeSignup) {
    // C2: widersprüchliches Ergebnis laut und anhalten. Nur die unveränderte Zeile ohne Meldung oder Status erlaubt den Retry.
    return { kind: !message && !pageChanged && !waitlistedStatus ? "NOT_REGISTERED_RETRY" : "UNCLEAR", alert };
  }
  const failed = matches(message, patterns.failureAlert);
  const alreadyRegisteredAlert = !failed && matches(message, patterns.alreadyRegisteredAlert);
  const hasSeat = button?.action === "unregister";
  const waitingRow = button?.action === "leave-waitlist" || waitlistedStatus;

  // C3: bei Fehlermeldung mit bloßem Button laut und anhalten. Bestätigt die Zeile den Eintrag, laut und weiter.
  if (waitlistedStatus || (!failed && (waitingRow || matches(message, patterns.waitlistAlert)))) {
    if (hasSeat) {
      // Abmeldebutton und Wartelistensignal widersprechen sich: laut und anhalten.
      return { kind: "UNCLEAR", alert };
    }
    // Fehlende oder unsichere Positionsangabe: laut und weiter, bestätigter Eintrag mit position: null.
    const value = waitlistPositionText?.trim() || (waitlistPositionTitle ?? "").trim().replace(positionTitlePrefix, "");
    return { kind: "WAITLISTED", alert, position: parsePosition(value, waitingRow) };
  }
  if (!failed && hasSeat) {
    return { kind: alreadyRegisteredAlert || !pageChanged ? "ALREADY_REGISTERED" : "REGISTERED", alert };
  }
  return { kind: "UNCLEAR", alert };
}
