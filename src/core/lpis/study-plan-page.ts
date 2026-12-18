import type { Result } from "../ports.js";
import type { InspectElement, InspectNode } from "./exploration-projection.js";

export interface StudyPlanPoint {
  readonly sppId: string;
  readonly type: string;
  readonly name: string;
  readonly depth: number;
  /** Relative LV-Ansicht aus dem Plan, ohne Session-Pfad. */
  readonly courseHref: string;
}

export interface StudyPlan {
  readonly study: string;
  readonly section: string | null;
  readonly planPoints: readonly StudyPlanPoint[];
}

export interface StudyPlanError {
  readonly code: "layout-unknown" | "duplicate-id" | "link-mismatch";
}

/**
 * Liest nur die aktuelle Auswahl und den dazu angezeigten Plan. Selbstenthalten wie der Kursleser, damit
 * der Adapter die Funktion in die Seite übertragen kann. Struktur bisher nur synthetisch belegt (D-360).
 */
export function parseStudyPlanPage(root: InspectNode): Result<StudyPlan, StudyPlanError> {
  const fail = (code: StudyPlanError["code"]) => ({ ok: false, error: { code } } as const);
  const children = (node: InspectNode) =>
    Array.from(node.childNodes).filter((child): child is InspectElement => child.nodeType === 1);
  const text = (node: InspectNode) => (node.textContent ?? "").replace(/\s+/g, " ").trim();
  const hasClass = (node: InspectElement, name: string) => Array.from(node.classList).includes(name);
  function* descendants(node: InspectNode): Generator<InspectElement> {
    for (const child of children(node)) {
      yield child;
      // Formulare nur gezielt für die Studienauswahl betreten, nie als Quelle für LV-Links.
      if (child.localName !== "form") yield* descendants(child);
    }
  }

  function selection(form: InspectElement) {
    const selects = [...descendants(form)].filter((element) => element.localName === "select");
    const select = selects[0];
    if (selects.length !== 1 || select.hasAttribute("multiple")) return null;
    const options = [...descendants(select)].filter((element) => element.localName === "option");
    // Im Browser zählt die aktuelle Auswahl. Statische Fixtures haben nur die HTML-Vorauswahl.
    const { selectedIndex } = select as { readonly selectedIndex?: number };
    const marked = options.filter((option) => option.hasAttribute("selected"));
    if (selectedIndex === undefined && marked.length > 1) return null;
    const option = selectedIndex === undefined ? marked[0] ?? options[0] : options[selectedIndex];
    if (!option) return null;
    const [study, section = null, extra] = text(option).split("/").map((part) => part.trim());
    if (!study || section === "" || extra !== undefined) return null;
    return { study, section };
  }

  function depthOf(cell: InspectElement): number | null {
    const padding = (cell.getAttribute("style") ?? "").split(";").filter((rule) => /^\s*padding(?:-left)?\s*:/i.test(rule));
    if (padding.length !== 1) return null;
    const match = /^\s*padding-left\s*:\s*(\d+)px\s*$/i.exec(padding[0]);
    const pixels = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(pixels) && pixels % 16 === 0 ? pixels / 16 : null;
  }

  // Wie bei der Lese-Erkundung nur SPP und optional ASPP, je einmal. Ohne Session-Basis ausschließlich
  // relative DLVO-Links zulassen. Rohattribut prüfen, bevor eine URL-Auflösung Pfadteile normalisieren könnte.
  function courseLink(fields: readonly InspectElement[], sppId: string): string | null {
    const links = fields.filter((element) =>
      element.localName === "a" && element.getAttribute("title") === "Lehrveranstaltungsanmeldung");
    const link = links[0];
    if (links.length !== 1 || link.hasAttribute("onclick") || hasClass(link, "action") ||
      link.getAttribute("role") === "button" || link.hasAttribute("download")) return null;
    const href = link.getAttribute("href");
    const prefix = "DLVO?";
    if (!href?.startsWith(prefix)) return null;
    const parameters = href.slice(prefix.length).split(/[;&]/);
    if (!parameters.includes(`SPP=${sppId}`)) return null;
    return parameters.length === 1 || (parameters.length === 2 && parameters.some((p) => /^ASPP=\d{1,12}$/.test(p)))
      ? href : null;
  }

  const elements = [...descendants(root)];
  const forms = elements.filter((element) => element.localName === "form" &&
    (element.getAttribute("name") === "ea_stupl" || element.getAttribute("id") === "ea_stupl"));
  const tables = elements.filter((element) => element.localName === "table" && hasClass(element, "b3k-data"));
  if (forms.length !== 1 || tables.length !== 1) return fail("layout-unknown");
  const selected = selection(forms[0]);
  if (!selected) return fail("layout-unknown");
  const sections = children(tables[0]);
  if (sections.some((element) => element.localName === "tr")) return fail("layout-unknown");
  const rows = sections.filter((element) => element.localName === "tbody").flatMap(children);
  if (!rows.length) return fail("layout-unknown");

  const planPoints: StudyPlanPoint[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const cell = children(row).find((element) => element.localName === "td");
    if (row.localName !== "tr" || !cell || hasClass(row, "action") || hasClass(cell, "action")) return fail("layout-unknown");
    const fields = children(cell);
    const anchors = fields.filter((element) => element.localName === "a" && element.hasAttribute("id"));
    const sppId = /^S(\d{1,12})$/.exec(anchors[0]?.getAttribute("id") ?? "")?.[1];
    if (anchors.length !== 1 || !sppId) return fail("layout-unknown");
    if (seen.has(sppId)) return fail("duplicate-id");
    seen.add(sppId);

    const spans = fields.filter((element) => element.localName === "span").map(text);
    const [type, name] = spans;
    const depth = depthOf(cell);
    if (spans.length !== 2 || !type || !name || depth === null) return fail("layout-unknown");
    const courseHref = courseLink(fields, sppId);
    if (!courseHref) return fail("link-mismatch");
    planPoints.push({ sppId, type, name, depth, courseHref });
  }
  return { ok: true, value: { ...selected, planPoints } };
}
