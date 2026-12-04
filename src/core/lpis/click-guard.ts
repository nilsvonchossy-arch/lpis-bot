import type { Result } from "../ports.js";
import { createElementJudge } from "./element-facts.js";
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
  /** Die Bedienung ist eine Abmelde- oder Austrage-Aktion oder trägt ein Verbotstoken (L2). */
  | "forbidden-action"
  /** Die Bedienung passt nicht zur gewünschten Aktion. */
  | "action-mismatch"
  /** Widersprüchliche oder unklare Bedienung (L5): nie klicken. */
  | "ambiguous-button-text"
  | "unknown-signature"
  /** Links werden nie geklickt (D-054). */
  | "link-not-clickable"
  /** Deaktivierte Buttons werden nie ausgelöst (L1, kein Direktschuss). */
  | "button-disabled";

const kit = createElementJudge();

/**
 * Prüft vor jedem echten DOM-Klick L1 und L2 (dünne Prüfung, LB-22b): Snapshot frisch, Ziel ist die einzige erlaubte
 * Bedienung der Zeile, nicht doppelt. Das Urteil stammt aus `element-facts.ts`; hier wird es zusätzlich auf den
 * gespeicherten Fakten wiederholt (deny wins), falls ein Aufrufer ein Urteil von Hand gesetzt hat.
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
  const row = Object.hasOwn(current.rowsByLv, target.lv) ? current.rowsByLv[target.lv] : undefined;
  const button = row?.button ?? null;
  const again = button ? kit.judge(button.facts) : null;
  // Deny wins: Verbot vor allen anderen Prüfungen, auch vor veraltetem oder verbrauchtem Snapshot (Laufzeitprüfung
  // zusätzlich zum Typ, weil die Werte aus dem DOM stammen).
  if (!(clickActions as readonly string[]).includes(target.action) || button?.verdict === "forbidden" ||
    again?.kind === "forbidden" || (button !== null && !(clickActions as readonly string[]).includes(button.action) && button.verdict !== "ambiguous")) {
    return refuse("forbidden-action");
  }
  if (row?.ambiguous || button?.verdict === "ambiguous" || again?.kind === "ambiguous") {
    return refuse("ambiguous-button-text");
  }
  if (button?.verdict === "link" || again?.kind === "link") {
    return refuse("link-not-clickable");
  }
  if (button?.verdict === "refused" || again?.kind === "refused") {
    return refuse("unknown-signature");
  }
  if (current.snapshotId !== target.snapshotId) {
    return refuse("stale-snapshot");
  }
  if (lastClickedSnapshotId === current.snapshotId) {
    return refuse("already-clicked");
  }
  if (!row) {
    return refuse("unknown-lv");
  }
  if (button?.verdict !== "allowed" || again?.kind !== "allowed") {
    return refuse("no-button");
  }
  if (button.action !== target.action || again.action !== target.action) {
    return refuse("action-mismatch");
  }
  if (!button.enabled || !again.enabled) {
    return refuse("button-disabled");
  }
  return { ok: true, value: row };
}
