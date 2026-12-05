/**
 * Gemeinsame Schnittstelle der einmaligen Klick-Erlaubnis (OR-POST §2, D-198, PR-33-ERG M1). Der Electron-Adapter (H1)
 * ruft sie, die Session (`session-electron.cts`) implementiert sie. Zeitbasis ist die monotone Engine-Uhr (P-009), nie
 * `Date.now()`.
 */
import type { Result } from "../core/ports.js";

export interface SubmitPermitter {
  /**
   * Erlaubnis für genau einen Formular-POST dieses Tabs, nach `admit` und positivem click-guard, unmittelbar vor dem
   * Klickskript. `untilMonoMs`: monotone Engine-Uhr (ms), in der Regel die Feuerfrist der Bindung. Die Session kappt
   * selbst auf jetzt + `submitPermitWindowMs`. Eine Ablehnung ist ein Fehler-Result, nie ein Wahrheitswert.
   */
  permitSubmit(webContentsId: number, untilMonoMs: number): Result<void>;
  /** Offene Erlaubnis dieses Tabs aufheben (z. B. abgelehntes Klickskript). Idempotent. */
  revokeSubmit(webContentsId: number): void;
}
