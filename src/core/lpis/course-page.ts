import type { InspectElement, InspectNode } from "./exploration-projection.js";
import type { ButtonAction, ClickAction, GroupRow } from "./model.js";

/** Ergebnis des In-Page-Scans; `snapshotId` vergibt der Adapter. */
export type CourseScan =
  | {
    readonly kind: "GROUPS";
    readonly opensAt: number | null;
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
    const match = /(\d{1,2})\.(\d{1,2})\.(\d{4}) (\d{1,2}):(\d{2})/.exec(value);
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
      const prefix = /^([A-Z]+)_/.exec(attribute(form, "name") ?? "")?.[1] ?? "";
      const kind = prefixes[prefix] ?? labels[label.trim().toLowerCase()] ?? labels[(value ?? "").trim().toLowerCase()];
      if (!kind) {
        return null;
      }
      const enabled = !submit.hasAttribute("disabled");
      return {
        element: submit, action: kind, enabled,
        button: {
          action: kind, label, enabled, value, name: attribute(submit, "name"), id: attribute(submit, "id"),
          formAction: attribute(submit, "formaction") ?? attribute(form, "action"), formName: attribute(form, "name"),
        },
      };
    }
    const link = find(action, (element) => element.localName === "a" && element.hasAttribute("href"));
    const label = link ? text(link) : "";
    const kind = labels[label.toLowerCase()];
    return link && kind
      ? { element: link, action: kind, enabled: true, button: { action: kind, label, enabled: true, id: attribute(link, "id"), href: attribute(link, "href") } }
      : null;
  }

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
      opensAt ??= opening;
    }
    const alert = find(root, (element) => classes(element).includes("b3k_alert_content"));
    return { kind: "GROUPS", opensAt, rowsByLv, alert: alert ? text(alert) : null };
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
  function click(root: InspectNode, lv: string, wanted: ClickAction, token: string): ClickOutcome {
    if (tokenOf(root) !== token) {
      return "stale-snapshot";
    }
    if (wanted !== "register" && wanted !== "waitlist") {
      return "refused";
    }
    const row = rows(root).find((candidate) => lvOf(candidate) === lv);
    const found = row ? control(row) : null;
    if (!found || found.action !== wanted || !found.enabled) {
      return "refused";
    }
    (found.element as ClickableElement).click();
    return "clicked";
  }

  return { scan, stamp, click };
}

/** Ergebnis des In-Page-Klicks; nur `clicked` hat einen Klick ausgelöst. */
export type ClickOutcome = "clicked" | "stale-snapshot" | "refused";

/** In-Page-Skript: Token setzen bzw. lesen und das aktuelle Dokument scannen. */
export function courseScanScript(candidateToken: string): string {
  return `(() => { const reader = (${createCourseReader.toString()})(); ` +
    `return { token: reader.stamp(document, ${JSON.stringify(candidateToken)}), scan: reader.scan(document) }; })()`;
}

/** In-Page-Skript: echter Klick nur im Dokument mit `token`; liefert ein `ClickOutcome`. */
export function courseClickScript(lv: string, action: ClickAction, token: string): string {
  return `(${createCourseReader.toString()})().click(document, ${JSON.stringify(lv)}, ${JSON.stringify(action)}, ${JSON.stringify(token)})`;
}
