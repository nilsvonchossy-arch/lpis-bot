import type { Result } from "../ports.js";
import { clickSignatures, type ClickMode } from "./click-signatures.js";
import { createElementJudge, type Candidate } from "./element-facts.js";
import type { InspectElement, InspectNode } from "./exploration-projection.js";
import type { ClickAction, CourseGroup, CourseGroups, ElementFacts, GroupRow, PageSnapshot } from "./model.js";
import { pageOpening } from "./opening.js";

export interface CourseRow extends GroupRow {
  readonly status?: string;
  readonly waitlistPositionText?: string;
  readonly waitlistPositionTitle?: string;
}

/** Ergebnis des In-Page-Scans; `snapshotId` vergibt der Adapter. */
export type CourseScan =
  | {
    readonly kind: "GROUPS";
    readonly opensAt: number | null;
    /** „ab …“-Text, der nicht minutengenau war (z. B. mit Sekunden); laut melden, nie runden (D-047, L5). */
    readonly openingRejected: string | null;
    readonly rowsByLv: Readonly<Record<string, CourseRow>>;
    readonly alert: string | null;
  }
  | { readonly kind: "BUSY" }
  /** Ohne Kurstabelle; `page` grob nach Inhalt (Fehler-/Hinweisseite), nur für `pageClass` (OR-SESSION-C §3). */
  | { readonly kind: "NO_TABLE"; readonly page?: "error" | "info" | null }
  /**
   * OR-SESSION-C §1 (Merkmale unbelegt bis S-03, Stand Fake): Anmeldeformular (Passwortfeld) bzw. Abmelde-/„Sitzung
   * abgelaufen“-Seite, jeweils nur ohne Kurstabelle. Ob daraus ein Beleg wird, entscheidet `classifyDocument`.
   */
  | { readonly kind: "LOGIN_FORM" | "LOGOUT_PAGE" };

export interface CourseGroupsError {
  readonly code: "layout-unknown" | "duplicate-lv" | "conflicting-counts" | "invalid-time";
}

export interface ClickableElement extends InspectElement {
  click(): void;
}

/**
 * Liest eine LPIS-Kursseite (Selektoren nur hier, P-004). Selbstenthalten, damit per `toString()` in die Seite
 * übertragbar; liest nur und löst nichts aus. Erhebung und Urteil jeder Bedienung kommen ausschließlich aus dem
 * Urteils-Kit (`createElementJudge`, LB-22b), das mit in die Seite übertragen wird.
 */
export function createCourseReader(kit: ReturnType<typeof createElementJudge>, mode: ClickMode = "live") {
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

  /** Wien-Lokalzeit „dd.mm.yyyy hh:mm“ als Unix-Sekunden (P-009). */
  function viennaToUnix(value: string, strict = false): number | null {
    const match = /(\d{1,2})\.(\d{1,2})\.(\d{4}) (\d{1,2}):(\d{2})(?![:.,]\d)/.exec(value);
    if (!match) {
      return null;
    }
    const [, day, month, year, hour, minute] = match.map(Number);
    const guess = Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute);
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Vienna", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric",
    });
    const localParts = (ms: number) => {
      const parts = formatter.formatToParts(ms);
      const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
      return [part("year"), part("month"), part("day"), part("hour"), part("minute")];
    };
    const offset = (ms: number) => {
      const [y, m, d, h, min] = localParts(ms);
      return Date.UTC(y, m - 1, d, h, min) - ms;
    };
    if (!strict) return (guess - offset(guess)) / 1000;
    // Planimport: Beide Seiten einer Zeitumstellung prüfen. Lücken, doppelte Ortszeiten und
    // von Date.UTC normalisierte Kalenderfehler sind keine eindeutigen Zeitpunkte.
    const dayMs = 86_400_000;
    const offsets = new Set([offset(guess - dayMs), offset(guess + dayMs)]);
    const expected = [year, month, day, hour, minute];
    const valid = [...offsets].map((delta) => guess - delta).filter((ms) =>
      localParts(ms).every((part, index) => part === expected[index]));
    return valid.length === 1 ? valid[0] / 1000 : null;
  }

  /**
   * Kandidaten einer Zeile (Skizze §1): jedes interaktive Element der Zeile (button, input außer hidden, a, onclick,
   * role=button) und jedes übrige Element der Aktionszelle (passiv, nur Verbotsprüfung). Das zugeordnete Formular ist
   * `element.form` (echter DOM), sonst das umgebende Formular.
   */
  function candidates(row: InspectElement, ancestorForms: readonly InspectElement[]): { interactive: Candidate[]; passive: Candidate[] } {
    const interactive: Candidate[] = [];
    const passive: Candidate[] = [];
    const walk = (node: InspectNode, forms: readonly InspectElement[], inAction: boolean) => {
      for (const child of node.childNodes) {
        if (!isElement(child)) {
          continue;
        }
        const owner = (child as { form?: InspectElement | null }).form;
        const form = owner !== undefined ? owner : child.hasAttribute("form") ? null : forms.at(-1) ?? null;
        const tag = child.localName.toLowerCase();
        const action = inAction || (tag === "td" && classes(child).includes("action"));
        if (kit.isInteractive(child)) {
          interactive.push({ element: child, form, ancestorForms: forms });
        } else if (action && tag !== "td") {
          passive.push({ element: child, form, ancestorForms: forms });
        }
        walk(child, tag === "form" ? [...forms, child] : forms, action);
      }
    };
    walk(row, ancestorForms, false);
    return { interactive, passive };
  }
  const control = (row: InspectElement, lv: string, forms: readonly InspectElement[]) => {
    const { interactive, passive } = candidates(row, forms);
    return kit.rowControl(lv, interactive, passive);
  };

  function lvOf(row: InspectElement): string | null {
    const id = Array.from(row.childNodes).find((child) =>
      isElement(child) && child.localName === "td" && classes(child).includes("ver_id"));
    // LV-Nummer: genau vier Ziffern, auch direkt vor Text („9001Testsemester“).
    return id ? /(?<!\d)(\d{4})(?!\d)/.exec(text(id))?.[1] ?? null : null;
  }

  function rowStatus(row: InspectElement) {
    const cells = Array.from(row.childNodes).filter((child): child is InspectElement =>
      isElement(child) && child.localName === "td" && classes(child).includes("box"));
    const status = cells.length === 1 ? cells[0] : undefined;
    return status ? { status: text(status) } : {};
  }

  function capacityFields(row: InspectElement) {
    const cells = Array.from(row.childNodes).filter((child): child is InspectElement =>
      isElement(child) && child.localName === "td" && classes(child).includes("capacity"));
    return cells.flatMap((cell) => [cell, ...descendants(cell)]);
  }

  const isSeatCount = (element: InspectElement) => classes(element).some((name) => name.startsWith("capacity_entry"));
  const isPosition = (title: string) =>
    /^(?:aktuelle\s+)?wartelistenposition(?:\s*\/\s*anzahl wartelisteneinträge)?\s*(?::|$)/iu
      .test(title);

  function waitlistPositionFields(row: InspectElement) {
    const fields = capacityFields(row).filter((element) => isPosition(element.getAttribute("title")?.trim() ?? ""));
    const field = fields.length === 1 ? fields[0] : undefined;
    // Mehrdeutiges oder fehlendes Positionsfeld: laut und weiter, die Auswertung meldet WAITLISTED ohne Position.
    return field ? { waitlistPositionText: text(field), waitlistPositionTitle: field.getAttribute("title") ?? "" } : {};
  }

  /** LV-Zeilen auf der gesamten Seite zählen. Klickziele kommen aus Kurstabellen. */
  function rows(root: InspectNode) {
    const byLv = new Map<string, { courseRow: InspectElement | null; forms: readonly InspectElement[]; count: number }>();
    function walk(node: InspectNode, forms: readonly InspectElement[], inCourseTable: boolean): void {
      for (const child of node.childNodes) {
        if (!isElement(child)) {
          continue;
        }
        const lv = child.localName === "tr" ? lvOf(child) : null;
        if (lv !== null) {
          const entry = byLv.get(lv) ?? { courseRow: null, forms: [], count: 0 };
          entry.count += 1;
          if (inCourseTable && entry.courseRow === null) {
            entry.courseRow = child;
            entry.forms = forms;
          }
          byLv.set(lv, entry);
        }
        walk(child, child.localName === "form" ? [...forms, child] : forms,
          child.localName === "table" ? classes(child).includes("b3k-data") : inCourseTable);
      }
    }
    walk(root, [], false);
    return byLv;
  }

  /** Nur die ausdrücklich ausgewiesenen Zahlen übernehmen, auch bei unvollständigen Paaren. */
  function groupCounts(row: InspectElement) {
    const count = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
    const pair = (value: string) => {
      const parts = value.split("/").map((part) => count(part.trim()));
      return parts.length === 2 ? parts : [null, null];
    };
    const fields = capacityFields(row);
    const seats = fields.filter(isSeatCount);
    if (seats.length > 1) return null;
    const [free, capacity] = pair(seats.length ? text(seats[0]) : "");
    if (free !== null && capacity !== null && free > capacity) return null;

    let waitlist: number | null = null;
    let waitlistPosition: number | null = null;
    for (const field of fields) {
      const title = field.getAttribute("title")?.trim() ?? "";
      const size = /^anzahl warteliste(?:neinträge)?\s*(?::|$)/iu.test(title);
      if (!size && !isPosition(title)) continue;
      const labelledValue = title.includes(":") ? title.slice(title.indexOf(":") + 1).trim() : "";
      for (const value of [text(field), labelledValue]) {
        if (!value) continue;
        // Eine einzelne Zahl im kombinierten Feld lässt sich keiner Seite sicher zuordnen.
        const [own, total] = size ? [null, count(value)]
          : value.includes("/") || title.includes("/") ? pair(value) : [count(value), null];
        if (own !== null && (own < 1 || (waitlistPosition !== null && own !== waitlistPosition))) return null;
        if (total !== null && waitlist !== null && total !== waitlist) return null;
        waitlistPosition ??= own;
        waitlist ??= total;
      }
    }
    if (waitlistPosition !== null && waitlist !== null && waitlistPosition > waitlist) return null;
    return { free, capacity, waitlist, waitlistPosition };
  }

  /** D-361: dieselbe LV-Zuordnung wie beim Scan, ohne Token, angeheftete Knoten oder Klickurteil. */
  function readPlanGroups(root: InspectNode): Result<CourseGroups, CourseGroupsError> {
    const fail = (code: CourseGroupsError["code"]) => ({ ok: false, error: { code } } as const);
    const tables = [...descendants(root)].filter((element) => element.localName === "table" && classes(element).includes("b3k-data"));
    if (tables.length !== 1) return fail("layout-unknown");
    const sections = Array.from(tables[0].childNodes).filter(isElement);
    const bodies = sections.filter((child) => child.localName === "tbody");
    if (!bodies.length || sections.some((child) => child.localName === "tr")) return fail("layout-unknown");
    const pending = new Set(bodies.flatMap((body) => Array.from(body.childNodes).filter(isElement)));
    const groups: CourseGroup[] = [];
    let opensAt: number | null = null;
    let closesAt: number | null = null;
    for (const [lv, { courseRow: row, count }] of rows(root)) {
      if (!row) continue;
      if (count !== 1) return fail("duplicate-lv");
      if (!pending.delete(row)) return fail("layout-unknown");
      // Eine vierstellige Jahreszahl im Semester darf keine fehlende LV ersetzen.
      const cells = Array.from(row.childNodes).filter(isElement);
      const ids = cells.filter((cell) => cell.localName === "td" && classes(cell).includes("ver_id"));
      if (ids.length !== 1) return fail("layout-unknown");
      const links = [...descendants(ids[0])].filter((element) => element.localName === "a");
      if (links.length > 1 || text(links[0] ?? ids[0]) !== lv) return fail("layout-unknown");
      const counts = groupCounts(row);
      if (!counts) return fail("conflicting-counts");
      groups.push({ lv, ...counts });
      for (const cell of cells) {
        if (cell.localName !== "td" || !classes(cell).includes("action")) continue;
        for (const stamp of descendants(cell)) {
          if (!classes(stamp).includes("timestamp")) continue;
          const value = text(stamp);
          const kind = /^(ab|bis) \d{1,2}\.\d{1,2}\.\d{4} \d{1,2}:\d{2}$/.exec(value)?.[1];
          const instant = kind ? viennaToUnix(value, true) : null;
          if (instant === null) return fail("invalid-time");
          if (kind === "ab") {
            if (opensAt !== null && opensAt !== instant) return fail("invalid-time");
            opensAt = instant;
          } else {
            if (closesAt !== null && closesAt !== instant) return fail("invalid-time");
            closesAt = instant;
          }
        }
      }
    }
    // Kein Teilergebnis, wenn auch nur eine Tabellenzeile ohne lesbare LV zurückbleibt.
    if (pending.size) return fail("layout-unknown");
    if (opensAt !== null && closesAt !== null && opensAt >= closesAt) return fail("invalid-time");
    return { ok: true, value: { groups, opensAt, closesAt } };
  }

  const logoutPhrase = /^\W*(ihre\s+)?(sitzung\s+(ist\s+)?abgelaufen|session\s+(has\s+)?expired|sie\s+wurden\s+(erfolgreich\s+)?abgemeldet|sie\s+sind\s+(jetzt\s+)?abgemeldet)\b/i;
  const isStatusArea = (element: InspectElement) =>
    /^h[1-3]$/.test(element.localName) || classes(element).includes("b3k_alert_content");
  const inputs = (form: InspectElement) => {
    const found: InspectElement[] = [];
    find(form, (element) => {
      if (element.localName === "input") found.push(element);
      return false;
    });
    return found;
  };
  const isLoginForm = (form: InspectElement) => {
    const types = inputs(form).map((input) => (input.getAttribute("type") ?? "text").toLowerCase());
    return types.includes("password") && types.some((type) => type === "text" || type === "email");
  };

  // Auch der Planleser prüft diese Merkmale, ohne einen Scan oder ein Klickurteil auszulösen.
  function sessionPage(root: InspectNode): { kind: "LOGIN_FORM" | "LOGOUT_PAGE" } | null {
    // OR-SESSION-C §1 b (GP43 F1): nur ein echtes Anmeldeformular – ein <form> mit Passwortfeld **und** Benutzerfeld.
    if (find(root, (element) => element.localName === "form" && isLoginForm(element))) {
      return { kind: "LOGIN_FORM" };
    }
    // OR-SESSION-C §1 (GP43 F1): Abmelde-/Ablaufseite nur über das bestimmte Merkmal – Überschrift oder LPIS-Statusbereich
    // (`b3k_alert_content`), nie über den Text des ganzen Dokuments (z. B. zitierter Satz auf einer Hilfeseite).
    if (find(root, (element) => isStatusArea(element) && logoutPhrase.test(text(element)))) {
      return { kind: "LOGOUT_PAGE" };
    }
    return null;
  }

  const pinnedNodesKey = "__platzhirschScannedNodes";
  const pinnedNodes = (root: InspectNode) =>
    (root as unknown as Record<string, Map<string, InspectElement> | undefined>)[pinnedNodesKey];

  function scan(root: InspectNode): CourseScan {
    const table = find(root, (element) => element.localName === "table" && classes(element).includes("b3k-data"));
    if (!table) {
      const content = text(root);
      if (/bitte warten/i.test(content)) {
        return { kind: "BUSY" };
      }
      const session = sessionPage(root);
      if (session) return session;
      const page = /fehler|error/i.test(content) ? "error" : /hinweis|information/i.test(content) ? "info" : null;
      return page === null ? { kind: "NO_TABLE" } : { kind: "NO_TABLE", page };
    }
    let pins = pinnedNodes(root);
    if (!pins) {
      pins = new Map<string, InspectElement>();
      Object.defineProperty(root, pinnedNodesKey, { value: pins });
    }
    const rowsByLv: Record<string, CourseRow> = {};
    let opensAt: number | null = null;
    let openingRejected: string | null = null;
    for (const [lv, { courseRow: row, forms, count }] of rows(root)) {
      if (!row) {
        continue;
      }
      const capacity = find(row, isSeatCount);
      const free = capacity ? /(\d+)\s*\/\s*\d+/.exec(text(capacity))?.[1] : undefined;
      const found = count === 1 ? control(row, lv, forms) : null;
      // Ein weiterer Scan desselben Dokuments darf den geprüften Knoten nicht durch einen neuen ersetzen.
      if (found?.control.verdict === "allowed" && !pins.has(lv)) {
        pins.set(lv, found.element);
      }
      rowsByLv[lv] = {
        lv, free: free === undefined ? null : Number(free),
        button: found?.control ?? null,
        ...(count > 1 ? { ambiguous: "duplicate-lv" } as const : { ...rowStatus(row), ...waitlistPositionFields(row) }),
      };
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
   * Echter DOM-Klick (L1); nie Abmelden/Austragen (L2). Das Klickskript erhebt frisch und urteilt erneut (B-b, D-061):
   * geklickt wird nur bei gleichem Dokument-Token, gleicher Element-Identität und weiterhin `allowed` mit der
   * gewünschten Aktion. Kein tiefer Vergleich aller Attribute; ein Unterschied der Fakten geht nur in die Timeline.
   * Prüfung und Klick laufen im selben synchronen Durchlauf.
   */
  function click(root: InspectNode, lv: string, wanted: ClickAction, token: string, expectedPath: string, expected: ElementFacts | null, notAfterMs?: number): ClickOutcome {
    if (tokenOf(root) !== token) {
      return { outcome: "stale-snapshot", diff: [] };
    }
    if (wanted !== "register" && wanted !== "waitlist") {
      return { outcome: "refused", diff: [] };
    }
    const row = rows(root).get(lv);
    const found = row?.count === 1 && row.courseRow ? control(row.courseRow, lv, row.forms) : null;
    const diff = kit.factsDiff(expected, found?.control.facts ?? null);
    const pinned = pinnedNodes(root)?.get(lv);
    if ((row?.count ?? 0) > 1) {
      return { outcome: "refused", diff };
    }
    if (pinned && (!row?.courseRow || (found?.element !== pinned && !find(row.courseRow, (element) => element === pinned)))) {
      return { outcome: "changed", diff };
    }
    if (!found || found.control.verdict !== "allowed" || found.control.action !== wanted || !found.control.enabled) {
      return { outcome: "refused", diff };
    }
    if (found.element !== pinned || found.control.path !== expectedPath) {
      return { outcome: "changed", diff };
    }
    if (mode !== "fake" && found.quelle !== "erkundung") {
      return { outcome: "synthetic-signature", diff };
    }
    // F4: Der CDP-Aufruf kann im Renderer warten. Erst hier steht fest, ob die Startfrist noch gilt.
    const clickedAtMs = notAfterMs === undefined ? undefined : performance.now();
    if (clickedAtMs !== undefined && notAfterMs !== undefined && clickedAtMs >= notAfterMs) {
      return { outcome: "late-start", diff };
    }
    (found.element as ClickableElement).click();
    return { outcome: "clicked", diff, ...(clickedAtMs === undefined ? {} : { clickedAtMs }) };
  }

  return { scan, stamp, click, readPlanGroups, sessionPage };
}

/**
 * Snapshot aus einem Scan (D-047): Nur hier wird aus dem Seitenwert ein `PageOpening`. Ein Wert, der nicht auf der
 * vollen Minute liegt, wird nicht übernommen, sondern als `openingRejected` gemeldet (L5).
 */
export function snapshotFromScan(scan: CourseScan, snapshotId: number): PageSnapshot {
  if (scan.kind !== "GROUPS") {
    // Anmelde-/Abmeldeseite wird nur in `classifyDocument` (session-evidence.ts) zum Beleg; hier ohne Tabelle.
    return { kind: scan.kind === "BUSY" ? "BUSY" : "NO_TABLE" };
  }
  const opening = scan.opensAt === null ? null : pageOpening(scan.opensAt);
  const rejected = scan.openingRejected ?? (scan.opensAt !== null && opening === null ? String(scan.opensAt) : null);
  return { ...scan, opensAt: opening, openingRejected: rejected, snapshotId };
}

/** Ergebnis des In-Page-Klicks; nur `clicked` hat einen Klick ausgelöst. `diff`: geänderte Fakten (nur Timeline). */
export interface ClickOutcome {
  readonly outcome: "clicked" | "stale-snapshot" | "changed" | "refused" | "synthetic-signature" | "late-start";
  readonly diff: readonly string[];
  readonly clickedAtMs?: number;
}

/** Leser für Node (Tests, Fake-Adapter): derselbe Code wie in der Seite. */
export const courseReader = (mode: ClickMode = "live") => createCourseReader(createElementJudge(), mode);

const pageReader = (mode: ClickMode = "live") =>
  `(${createCourseReader.toString()})((${createElementJudge.toString()})(${JSON.stringify(clickSignatures)}), ${JSON.stringify(mode)})`;

/** In-Page-Skript: Token setzen bzw. lesen und das aktuelle Dokument scannen. */
export function courseScanScript(candidateToken: string): string {
  return `(() => { const reader = ${pageReader()}; ` +
    `return { token: reader.stamp(document, ${JSON.stringify(candidateToken)}), scan: reader.scan(document) }; })()`;
}

/** In-Page-Skript: echter Klick nur im Dokument mit `token` und am Element `path`; liefert ein `ClickOutcome`. */
export function courseClickScript(lv: string, action: ClickAction, token: string, path: string, expected: ElementFacts | null, mode: ClickMode = "live", notAfterMs?: number): string {
  const deadlineArg = notAfterMs === undefined ? "" : `, ${JSON.stringify(notAfterMs)}`;
  return `${pageReader(mode)}.click(document, ${JSON.stringify(lv)}, ${JSON.stringify(action)}, ` +
    `${JSON.stringify(token)}, ${JSON.stringify(path)}, ${JSON.stringify(expected)}${deadlineArg})`;
}
