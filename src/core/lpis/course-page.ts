import type { InspectElement, InspectNode } from "./exploration-projection.js";
import type { ButtonAction, ClickAction, GroupRow, PageSnapshot } from "./model.js";
import { pageOpening } from "./opening.js";

/** Ergebnis des In-Page-Scans; `snapshotId` vergibt der Adapter. */
export type CourseScan =
  | {
    readonly kind: "GROUPS";
    readonly opensAt: number | null;
    /** „ab …“-Text, der nicht minutengenau war (z. B. mit Sekunden); laut melden, nie runden (D-047, L5). */
    readonly openingRejected: string | null;
    readonly rowsByLv: Readonly<Record<string, GroupRow>>;
    readonly alert: string | null;
  }
  | { readonly kind: "BUSY" | "NO_TABLE" };

export interface ClickableElement extends InspectElement {
  click(): void;
}

/**
 * Liest eine LPIS-Kursseite (Selektoren nur hier, P-004). Selbstenthalten, damit per `toString()` in die Seite
 * übertragbar; liest nur und löst nichts aus.
 */
export function createCourseReader() {
  const prefixes: Readonly<Record<string, ButtonAction>> = {
    LVA: "register", WLADD: "waitlist", LVDEL: "unregister", WLDEL: "leave-waitlist",
  };
  const labels: Readonly<Record<string, ButtonAction>> = {
    anmelden: "register", eintragen: "waitlist", abmelden: "unregister", austragen: "leave-waitlist",
  };

  const isElement = (node: InspectNode): node is InspectElement => node.nodeType === 1;
  const classes = (element: InspectElement) => Array.from(element.classList);
  // `document.textContent` ist null; dann den Text der Kindknoten verwenden.
  const raw = (node: InspectNode): string =>
    node.textContent ?? Array.from(node.childNodes, raw).join(" ");
  const text = (node: InspectNode) => raw(node).replace(/\s+/g, " ").trim();

  function* descendants(node: InspectNode): Generator<InspectElement> {
    for (const child of node.childNodes) {
      if (isElement(child)) {
        yield child;
        yield* descendants(child);
      }
    }
  }
  const find = (node: InspectNode, match: (element: InspectElement) => boolean) => {
    for (const element of descendants(node)) {
      if (match(element)) {
        return element;
      }
    }
    return null;
  };
  const cell = (row: InspectElement, name: string) =>
    find(row, (element) => element.localName === "td" && classes(element).includes(name));

  /** Wien-Lokalzeit „dd.mm.yyyy hh:mm“ als Unix-Sekunden (P-009). */
  function viennaToUnix(value: string): number | null {
    const match = /(\d{1,2})\.(\d{1,2})\.(\d{4}) (\d{1,2}):(\d{2})(?![:.,]\d)/.exec(value);
    if (!match) {
      return null;
    }
    const [, day, month, year, hour, minute] = match.map(Number);
    const guess = Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute);
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Vienna", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric",
    }).formatToParts(guess);
    const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
    const shown = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
    return (guess - (shown - guess)) / 1000;
  }

  type Control = { element: InspectElement; action: ButtonAction; enabled: boolean; button: NonNullable<GroupRow["button"]> };
  const attribute = (element: InspectElement | null, name: string) => element?.getAttribute(name) ?? null;
  // Absende-Element: <input type=submit> oder <button> mit type submit bzw. ohne type (HTML-Standard).
  const isSubmit = (element: InspectElement) =>
    (element.localName === "input" && (element.getAttribute("type") ?? "").toLowerCase() === "submit") ||
    (element.localName === "button" && ["", "submit"].includes((element.getAttribute("type") ?? "").toLowerCase()));

  /** Verbotstoken in einem Attribut (L2): Präfixe und Wortstämme, auch %-kodiert oder mit Kombinationszeichen. */
  function forbiddenIn(value: string | null): ButtonAction | null {
    let decoded = value ?? "";
    for (let round = 0; round < 8; round++) {
      let next = decoded;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        next = decoded;
      }
      if (next === decoded) {
        break;
      }
      decoded = next;
    }
    const plain = decoded.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z]/g, "");
    if (/wldel|austrag/.test(plain)) {
      return "leave-waitlist";
    }
    return /lvdel|abmeld/.test(plain) ? "unregister" : null;
  }

  /**
   * Aktion aus allen Quellen (B1): Präfix des Formulars, Wert, Beschriftung bzw. Linktext und Verbotstokens in
   * name, id, Formularziel, Formularname und href. Nennt eine Quelle eine verbotene Aktion, gilt sie (deny wins);
   * widersprechen sich die Quellen, ist der Button mehrdeutig.
   */
  function decide(sources: readonly (ButtonAction | null | undefined)[]): { action: ButtonAction; ambiguous: boolean } | null {
    const found = sources.filter((source): source is ButtonAction => typeof source === "string");
    const distinct = Array.from(new Set(found));
    const forbidden = distinct.find((action) => action === "unregister" || action === "leave-waitlist");
    const action = forbidden ?? distinct[0];
    return action === undefined ? null : { action, ambiguous: distinct.length > 1 };
  }
  const word = (value: string | null) => labels[(value ?? "").trim().toLowerCase()];

  /**
   * Bedienelement einer Zeile: Absende-Button eines Formulars oder Aktionslink. Alle Felder, die die Klicksperre
   * auf Verbotstokens prüft (D-033 b), werden mitgeliefert: value, name, id, Formularziel, Formularname, href.
   */
  function control(row: InspectElement): Control | null {
    const action = cell(row, "action");
    if (!action) {
      return null;
    }
    const form = find(action, (element) => element.localName === "form");
    if (form) {
      const submit = find(form, isSubmit);
      if (!submit) {
        return null;
      }
      const value = attribute(submit, "value");
      const label = text(submit) || (value ?? "");
      const formName = attribute(form, "name");
      const formAction = attribute(submit, "formaction") ?? attribute(form, "action");
      const name = attribute(submit, "name");
      const id = attribute(submit, "id");
      const prefix = /^([A-Z]+)_/.exec(formName ?? "")?.[1] ?? "";
      const decision = decide([
        prefixes[prefix], word(value), word(label),
        forbiddenIn(formName), forbiddenIn(formAction), forbiddenIn(name), forbiddenIn(id), forbiddenIn(value), forbiddenIn(label),
      ]);
      if (!decision) {
        return null;
      }
      const enabled = !submit.hasAttribute("disabled");
      return {
        element: submit, action: decision.action, enabled,
        button: {
          action: decision.action, label, enabled, value, name, id, formAction, formName,
          ...(decision.ambiguous ? { ambiguous: true } : {}),
        },
      };
    }
    const link = find(action, (element) => element.localName === "a" && element.hasAttribute("href"));
    if (!link) {
      return null;
    }
    const label = text(link);
    const href = attribute(link, "href");
    const id = attribute(link, "id");
    const decision = decide([word(label), forbiddenIn(href), forbiddenIn(id), forbiddenIn(label)]);
    return decision
      ? {
        element: link, action: decision.action, enabled: true,
        button: { action: decision.action, label, enabled: true, id, href, ...(decision.ambiguous ? { ambiguous: true } : {}) },
      }
      : null;
  }

  /** Alle Felder, die die letzte Klickentscheidung im Dokument mit dem geprüften Snapshot vergleicht (B1). */
  const fields = ["action", "label", "enabled", "value", "name", "id", "formAction", "formName", "href", "ambiguous"] as const;
  const sameButton = (live: GroupRow["button"], expected: GroupRow["button"]) =>
    live !== null && expected !== null &&
    fields.every((field) => (live[field] ?? null) === (expected[field] ?? null));

  function rows(root: InspectNode): InspectElement[] {
    const table = find(root, (element) => element.localName === "table" && classes(element).includes("b3k-data"));
    return table ? Array.from(descendants(table)).filter((element) => element.localName === "tr") : [];
  }

  function lvOf(row: InspectElement): string | null {
    const id = cell(row, "ver_id");
    // LV-Nummer: genau vier Ziffern, auch direkt vor Text („9001Testsemester“).
    return id ? /(?<!\d)(\d{4})(?!\d)/.exec(text(id))?.[1] ?? null : null;
  }

  function scan(root: InspectNode): CourseScan {
    const table = find(root, (element) => element.localName === "table" && classes(element).includes("b3k-data"));
    if (!table) {
      return { kind: /bitte warten/i.test(text(root)) ? "BUSY" : "NO_TABLE" };
    }
    const rowsByLv: Record<string, GroupRow> = {};
    let opensAt: number | null = null;
    let openingRejected: string | null = null;
    for (const row of rows(root)) {
      const lv = lvOf(row);
      if (!lv) {
        continue;
      }
      const capacity = find(row, (element) => classes(element).some((name) => name.startsWith("capacity_entry")));
      const free = capacity ? /(\d+)\s*\/\s*\d+/.exec(text(capacity))?.[1] : undefined;
      rowsByLv[lv] = { lv, free: free === undefined ? null : Number(free), button: control(row)?.button ?? null };
      const stamp = find(row, (element) => classes(element).includes("timestamp"));
      const opening = stamp && /^ab /.test(text(stamp)) ? viennaToUnix(text(stamp)) : null;
      // Ein „ab …“ mit Sekunden (hh:mm:ss) oder Bruchteilen wird nicht gelesen, sondern gemeldet (D-047).
      if (stamp && /^ab /.test(text(stamp)) && opening === null) {
        openingRejected ??= text(stamp);
      }
      opensAt ??= opening;
    }
    const alert = find(root, (element) => classes(element).includes("b3k_alert_content"));
    return { kind: "GROUPS", opensAt, openingRejected, rowsByLv, alert: alert ? text(alert) : null };
  }

  // Identität des Dokuments (B2, L1): Der Scan setzt ein Token am Dokument; eine Navigation erzeugt ein neues
  // Dokument ohne Token. Geklickt wird nur im Dokument, das das Token des geprüften Snapshots trägt.
  const tokenKey = "__platzhirschDocumentToken";
  const tokenOf = (root: InspectNode): unknown => (root as unknown as Record<string, unknown>)[tokenKey];

  /** Setzt das Token, falls das Dokument noch keins hat, und liefert das tatsächlich gültige Token. */
  function stamp(root: InspectNode, candidate: string): string {
    const existing = tokenOf(root);
    if (typeof existing === "string") {
      return existing;
    }
    Object.defineProperty(root, tokenKey, { value: candidate, enumerable: false, writable: false, configurable: false });
    return candidate;
  }

  /**
   * Echter DOM-Klick auf das aktive Bedienelement der Zeile (L1); nie Abmelden/Austragen (L2). Prüfung und Klick
   * laufen im selben synchronen Durchlauf, damit sich das Dokument dazwischen nicht ändern kann.
   */
  function click(root: InspectNode, lv: string, wanted: ClickAction, token: string, expected: GroupRow["button"]): ClickOutcome {
    if (tokenOf(root) !== token) {
      return "stale-snapshot";
    }
    if (wanted !== "register" && wanted !== "waitlist") {
      return "refused";
    }
    const row = rows(root).find((candidate) => lvOf(candidate) === lv);
    const found = row ? control(row) : null;
    // Letzte Entscheidung auf den tatsächlichen DOM-Feldern: genau der geprüfte Button, eindeutig, erlaubt, aktiv.
    if (!found || found.button.ambiguous || found.action !== wanted || !found.enabled) {
      return "refused";
    }
    if (!sameButton(found.button, expected)) {
      return "changed";
    }
    (found.element as ClickableElement).click();
    return "clicked";
  }

  return { scan, stamp, click };
}

/**
 * Snapshot aus einem Scan (D-047): Nur hier wird aus dem Seitenwert ein `PageOpening`. Ein Wert, der nicht auf der
 * vollen Minute liegt, wird nicht übernommen, sondern als `openingRejected` gemeldet (L5).
 */
export function snapshotFromScan(scan: CourseScan, snapshotId: number): PageSnapshot {
  if (scan.kind !== "GROUPS") {
    return scan;
  }
  const opening = scan.opensAt === null ? null : pageOpening(scan.opensAt);
  const rejected = scan.openingRejected ?? (scan.opensAt !== null && opening === null ? String(scan.opensAt) : null);
  return { ...scan, opensAt: opening, openingRejected: rejected, snapshotId };
}

/** Ergebnis des In-Page-Klicks; nur `clicked` hat einen Klick ausgelöst. */
export type ClickOutcome = "clicked" | "stale-snapshot" | "changed" | "refused";

/** In-Page-Skript: Token setzen bzw. lesen und das aktuelle Dokument scannen. */
export function courseScanScript(candidateToken: string): string {
  return `(() => { const reader = (${createCourseReader.toString()})(); ` +
    `return { token: reader.stamp(document, ${JSON.stringify(candidateToken)}), scan: reader.scan(document) }; })()`;
}

/** In-Page-Skript: echter Klick nur im Dokument mit `token`; liefert ein `ClickOutcome`. */
export function courseClickScript(lv: string, action: ClickAction, token: string, expected: GroupRow["button"]): string {
  return `(${createCourseReader.toString()})().click(document, ${JSON.stringify(lv)}, ${JSON.stringify(action)}, ` +
    `${JSON.stringify(token)}, ${JSON.stringify(expected)})`;
}
