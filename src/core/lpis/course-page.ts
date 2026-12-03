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

  /** Bedienelement einer Zeile: Absende-Button eines Formulars oder Aktionslink. */
  function control(row: InspectElement): { element: InspectElement; action: ButtonAction; enabled: boolean } | null {
    const action = cell(row, "action");
    if (!action) {
      return null;
    }
    const form = find(action, (element) => element.localName === "form");
    if (form) {
      const submit = find(form, (element) => element.localName === "input" && element.getAttribute("type") === "submit");
      const prefix = /^([A-Z]+)_/.exec(form.getAttribute("name") ?? "")?.[1] ?? "";
      const kind = prefixes[prefix] ?? labels[(submit?.getAttribute("value") ?? "").trim()];
      return submit && kind ? { element: submit, action: kind, enabled: !submit.hasAttribute("disabled") } : null;
    }
    const link = find(action, (element) => element.localName === "a" && element.hasAttribute("href"));
    const kind = link ? labels[text(link)] : undefined;
    return link && kind ? { element: link, action: kind, enabled: true } : null;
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
      const found = control(row);
      rowsByLv[lv] = {
        lv,
        free: free === undefined ? null : Number(free),
        button: found ? { action: found.action, label: text(found.element) || (found.element.getAttribute("value") ?? ""), enabled: found.enabled } : null,
      };
      const stamp = find(row, (element) => classes(element).includes("timestamp"));
      const opening = stamp && /^ab /.test(text(stamp)) ? viennaToUnix(text(stamp)) : null;
      opensAt ??= opening;
    }
    const alert = find(root, (element) => classes(element).includes("b3k_alert_content"));
    return { kind: "GROUPS", opensAt, rowsByLv, alert: alert ? text(alert) : null };
  }

  /** Echter DOM-Klick auf das aktive Bedienelement der Zeile (L1); nie Abmelden/Austragen (L2). */
  function click(root: InspectNode, lv: string, wanted: ClickAction): boolean {
    if (wanted !== "register" && wanted !== "waitlist") {
      return false;
    }
    const row = rows(root).find((candidate) => lvOf(candidate) === lv);
    const found = row ? control(row) : null;
    if (!found || found.action !== wanted || !found.enabled) {
      return false;
    }
    (found.element as ClickableElement).click();
    return true;
  }

  return { scan, click };
}

/** In-Page-Skript: Scan des aktuellen Dokuments. */
export function courseScanScript(): string {
  return `(${createCourseReader.toString()})().scan(document)`;
}

/** In-Page-Skript: echter Klick; liefert true, wenn geklickt wurde. */
export function courseClickScript(lv: string, action: ClickAction): string {
  return `(${createCourseReader.toString()})().click(document, ${JSON.stringify(lv)}, ${JSON.stringify(action)})`;
}
