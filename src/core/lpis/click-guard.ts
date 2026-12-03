import type { Result } from "../ports.js";
import { clickActions, type ClickAction, type ClickTarget, type GroupRow, type PageSnapshot } from "./model.js";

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
  | "unknown-button-text"
  | "ambiguous-button-text"
  /** Deaktivierte Buttons werden nie ausgelöst (L1, kein Direktschuss). */
  | "button-disabled";

const allowedButtonText = new Map<string, ClickAction>([
  ["anmelden", "register"],
  ["eintragen", "waitlist"],
  ["warteliste", "waitlist"],
]);
// LVDEL und WLDEL sind die LPIS-Präfixe der Abmelde- und Austrageformulare (K1-3).
const forbiddenToken = /abmeld|austrag|wldel|lvdel/u;
const namedSpace = /&(?:amp;)*(?:nbsp(?:;|(?![\da-z=]))|(?:nonbreakingspace|tab|newline|ensp|emsp(?:1[34])?|numsp|puncsp|thinsp|thinspace|hairsp|verythinspace|mediumspace|thickspace|negative(?:verythin|thin|medium|thick)space|zerowidthspace|shy|zwnj|zwj|lrm|rlm);)/giu;

function normalizeText(value: string | null | undefined): string {
  // DOM-Attribute kommen üblicherweise dekodiert an. Auch numerische HTML-Referenzen und
  // benannte Leerraumreferenzen dürfen die Aktionswörter nicht verdecken.
  return (value ?? "")
    .replace(/&(?:amp;)*#(x[\da-f]+|\d+);?/giu, (_reference, code: string) => {
      const hex = code[0].toLowerCase() === "x";
      const point = Number.parseInt(hex ? code.slice(1) : code, hex ? 16 : 10);
      return point > 0x10ffff ? "\ufffd" : String.fromCodePoint(point);
    })
    .replace(namedSpace, "")
    // Kompatibilitätszerlegung, dann Kombinationszeichen entfernen: „abme\u0301lden“ → „abmelden“ (K1-4).
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu, "");
}

/** %-Dekodierung bis zum Fixpunkt (K1-4: „%2561bmelden“ → „%61bmelden“ → „abmelden“), höchstens 8 Runden. */
function normalizeRoute(value: string | null | undefined): string {
  let decoded = value ?? "";
  for (let round = 0; round < 8; round++) {
    const next = decoded.replace(/%([0-7][\da-f])/giu, (_encoded, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (next === decoded) {
      break;
    }
    decoded = next;
  }
  return normalizeText(decoded);
}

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
  const row = Object.hasOwn(current.rowsByLv, target.lv) ? current.rowsByLv[target.lv] : undefined;
  const button = row?.button;
  const label = normalizeText(button?.label);
  const value = normalizeText(button?.value);
  const name = normalizeText(button?.name);

  const observedFields = [
    label,
    value,
    name,
    normalizeText(button?.id),
    normalizeText(button?.formName),
    normalizeRoute(button?.formAction),
    normalizeRoute(button?.href),
  ];
  // Deny wins (B1): Verbotstoken in einem Feld oder ein verbotener Aktionscode sperren vor allen anderen Prüfungen;
  // Laufzeitprüfung zusätzlich zum Typ, weil die Werte aus dem DOM stammen.
  if (observedFields.some((text) => forbiddenToken.test(text)) ||
    (button && !(clickActions as readonly string[]).includes(button.action)) ||
    !(clickActions as readonly string[]).includes(target.action)) {
    return refuse("forbidden-action");
  }
  // Der Leser hat widersprüchliche Quellen gefunden (Präfix, Wert, Beschriftung, Ziel): nie klicken.
  if (button?.ambiguous === true) {
    return refuse("ambiguous-button-text");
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
  if (!button) {
    return refuse("no-button");
  }
  if (button.action !== target.action) {
    return refuse("action-mismatch");
  }
  const labelAction = allowedButtonText.get(label);
  const valueAction = allowedButtonText.get(value);
  const nameAction = allowedButtonText.get(name);
  const textAction = labelAction ?? valueAction ?? nameAction;
  if (!textAction || (label && !labelAction) || (value && !valueAction)) {
    return refuse("unknown-button-text");
  }
  if ([labelAction, valueAction, nameAction].some((action) => action !== undefined && action !== textAction)) {
    return refuse("ambiguous-button-text");
  }
  if (textAction !== button.action) {
    return refuse("action-mismatch");
  }
  if (!button.enabled) {
    return refuse("button-disabled");
  }
  return { ok: true, value: row };
}
