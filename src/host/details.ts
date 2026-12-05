/**
 * Geschlossene Werte für `attention.details` (PR-31 M1, UI-3-H4-N2). Der Kern setzt bei `exception` den rohen Fehlertext
 * (`describeError`), der z. B. eine LPIS-URL mit Session-Pfad tragen kann. Der Host gibt nur bekannte Kurzwerte des Kerns
 * weiter (Detailcodes, Port-Fehlercodes, Seitenarten); für `exception` und alles Unbekannte gilt `null`.
 */
import type { AttentionReason } from "../core/engine/job-machine.js";

export const knownDetails: ReadonlySet<string> = new Set([
  // Detailcodes aus job-runner, request-gate, fire-gate, scheduler (fa657cc)
  "adapter-exception", "admission-reused", "budget", "click-outcome-unknown", "duplicate-job", "initial-load", "late-start",
  "no-anchor", "observe-failed", "opening-full", "opening-passed", "session-brake", "session-changed", "tab-recreated",
  "too-many-jobs", "unclear-start", "not-started", "stopped",
  // PortError-Codes (ports.ts)
  "timeout", "unavailable", "invalid-state", "busy", "io", "crashed",
  // Seitenarten (model.ts)
  "GROUPS", "LOGGED_OUT", "BUSY", "NO_TABLE", "UNEXPECTED_PAGE",
  // OR-SESSION-C §3 (Detail zu `layout`)
  "unexpected-page",
]);

export function closedDetails(reason: AttentionReason, details: string | null | undefined): string | null {
  if (reason === "exception" || typeof details !== "string") return null;
  return knownDetails.has(details) ? details : null;
}

/** Nie werfende, nicht rohe Beschreibung eines Fehlers für Protokolle (PR-31 H2): nur Art, nie Text. */
export function errorKind(error: unknown): string {
  try {
    if (error instanceof Error) return /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error";
    return typeof error;
  } catch {
    return "unknown";
  }
}
