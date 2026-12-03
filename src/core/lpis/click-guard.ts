import type { Result } from "../ports.js";
import { clickActions, type ClickTarget, type GroupRow, type PageSnapshot } from "./model.js";

export type ClickRefusal =
  /** Kein Gruppen-Dokument geladen. */
  | "no-groups-page"
  /** Der Klick bezieht sich nicht auf das aktuell geladene Dokument (L1, kein veraltetes Formular). */
  | "stale-snapshot"
  /** Auf diesem Dokument wurde schon geklickt; vor dem nächsten Klick neu laden (L1, L3). */
  | "already-clicked"
  | "unknown-lv"
  | "no-button"
  /** Der Button ist eine Abmelde- oder Austrage-Aktion (L2). */
  | "forbidden-action"
  /** Der Button passt nicht zur gewünschten Aktion. */
  | "action-mismatch"
  /** Deaktivierte Buttons werden nie ausgelöst (L1, kein Direktschuss). */
  | "button-disabled";

/**
 * Prüft vor jedem echten DOM-Klick, ob er die Leitplanken L1 und L2 einhält. Jeder `PageAdapter`
 * ruft das unmittelbar vor dem Klick mit seinem aktuellen Dokument auf und klickt nur bei `ok`.
 */
export function checkClick(
  current: PageSnapshot | null,
  lastClickedSnapshotId: number | null,
  target: ClickTarget,
): Result<GroupRow, { readonly code: "invalid-state"; readonly details: ClickRefusal }> {
  const refuse = (details: ClickRefusal) => ({ ok: false, error: { code: "invalid-state", details } }) as const;

  if (!current || current.kind !== "GROUPS") {
    return refuse("no-groups-page");
  }
  if (current.snapshotId !== target.snapshotId) {
    return refuse("stale-snapshot");
  }
  if (lastClickedSnapshotId === current.snapshotId) {
    return refuse("already-clicked");
  }
  const row = Object.hasOwn(current.rowsByLv, target.lv) ? current.rowsByLv[target.lv] : undefined;
  if (!row) {
    return refuse("unknown-lv");
  }
  if (!row.button) {
    return refuse("no-button");
  }
  // Laufzeitprüfung zusätzlich zum Typ, weil die Werte aus dem DOM stammen.
  if (!(clickActions as readonly string[]).includes(row.button.action) ||
    !(clickActions as readonly string[]).includes(target.action)) {
    return refuse("forbidden-action");
  }
  if (row.button.action !== target.action) {
    return refuse("action-mismatch");
  }
  if (!row.button.enabled) {
    return refuse("button-disabled");
  }
  return { ok: true, value: row };
}
