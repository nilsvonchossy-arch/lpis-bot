import type { ExplorationPage } from "../../shared/exploration.js";

/** Minimale, nur lesende Sicht auf einen DOM-Knoten; der echte DOM erfüllt sie strukturell. */
export interface InspectNode {
  readonly nodeType: number;
  readonly textContent: string | null;
  readonly childNodes: Iterable<InspectNode>;
}

export interface InspectElement extends InspectNode {
  readonly localName: string;
  readonly classList: Iterable<string>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}

export interface Inspection {
  readonly html: string | null;
  readonly studyPlan: boolean;
  readonly links: readonly { readonly page: Exclude<ExplorationPage, "plan">; readonly href: string }[];
}

/**
 * Konservative Projektion fremden LPIS-HTMLs: liest nur, ruft keine Methode auf, die etwas auslöst
 * (kein click, kein submit), und erzeugt die Ausgabe als Zeichenkette.
 *
 * Wird per `toString()` in die Seite gereicht (siehe `exploration-dom.ts`) und darf deshalb nichts
 * außerhalb ihres eigenen Rumpfs verwenden – keine Importe, keine Modulkonstanten.
 */
export function createInspector(): { inspectFragment(fragment: InspectNode): Inspection } {
  const elementNode = 1;
  const textNode = 3;
  const tags = new Set(["table", "thead", "tbody", "tr", "th", "td", "div", "span", "a", "form", "select", "option", "input", "button", "label", "p"]);
  const voidTags = new Set(["input"]);
  const classes = new Set(["b3k-data", "b3k_alert_content", "ver_id", "ver_title", "box", "active", "possible", "capacity", "action", "timestamp"]);
  const labels = new Set([
    "Anmelden", "Anmeldung", "Anmeldung nicht möglich", "Angemeldet", "Warteliste", "Wartelisteneintrag",
    "Anzahl Warteliste", "aktuelle Wartelistenposition / Anzahl Wartelisteneinträge", "Lehrveranstaltungsanmeldung",
    "anmelden", "eintragen", "abmelden", "austragen", "Nummerneingabe", "PI", "VUE", "LVP",
  ]);
  const safePattern = /^(?:\d{1,6}(?:\s*\/\s*\d{1,6})?|(?:WS|SS) \d{4}|(?:ab|bis) \d{1,2}\.\d{1,2}\.\d{4} \d{1,2}:\d{2})$/;
  const hrefPattern = /^(?:DLVO|GP)(?:\?(?:(?:ASPP|SPP|GP)=\d{1,6})(?:[;&](?:ASPP|SPP|GP)=\d{1,6})*)?$/;
  const namePattern = /^(?:ea_stupl|seed|(?:LVA|LVDEL|WLADD|WLDEL)\d*_\d{1,6})$/;
  const typePattern = /^(?:text|number|hidden|submit|button)$/;
  const paddingPattern = /(?:^|;)\s*padding(?:-left)?\s*:\s*(\d{1,3}px)\b/i;
  const maskedCell = "DEMO-ANGABE";
  // Nur bekannte Überschriften mit eng begrenztem Datenformat dürfen Zelltext freigeben.
  // Freitextfelder wie Titel können Personennamen enthalten. Private Spalten bleiben maskiert.
  const planColumns = new Map([
    ["lv-nr.", { label: "LV-Nr.", format: /^\d{4}$/ }],
    ["typ", { label: "Typ", format: /^(?:PI|VUE|LVP)$/ }],
    ["termin", { label: "Termin", format: /^(?:Mo|Di|Mi|Do|Fr|Sa|So) (?:[01]\d|2[0-3]):[0-5]\d$/ }],
    ["plätze", { label: "Plätze", format: /^\d{1,3} \/ \d{1,3}$/ }],
    ["status", { label: "Status", format: /^(?:Anmeldung|Angemeldet|Anmeldung nicht möglich|Warteliste|Wartelisteneintrag)$/ }],
  ]);
  const maskedPlanHeaders = new Set(["titel", "antritte", "antrittsversuche", "ergebnis", "note", "datum", maskedCell.toLowerCase()]);

  const isElement = (node: InspectNode): node is InspectElement => node.nodeType === elementNode;
  const hasClass = (element: InspectElement, name: string) => Array.from(element.classList).includes(name);
  const escape = (value: string) => value.replace(/[&<>" ]/g, (character) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", " ": "&nbsp;" }[character] ?? character
  ));

  function safeText(value: string): string {
    const text = value.trim().replace(/\s+/g, " ");
    if (!text || labels.has(text) || safePattern.test(text)) {
      return text;
    }
    return text.includes("/") ? "DEMO-STUDIUM / DEMO-ABSCHNITT" : "DEMO-TEXT";
  }

  function attributes(element: InspectElement): [string, string][] {
    const tag = element.localName;
    const result: [string, string][] = [];
    const kept = Array.from(element.classList).filter((value) => classes.has(value) || /^capacity_entry\w{0,12}$/.test(value));
    if (kept.length) {
      result.push(["class", kept.join(" ")]);
    }
    const title = element.getAttribute("title");
    if (title) {
      result.push(["title", safeText(title)]);
    }
    const id = element.getAttribute("id") ?? "";
    if (tag === "a" && /^S\d{1,6}$/.test(id)) {
      result.push(["id", id]);
    }
    if (tag === "a") {
      const href = element.getAttribute("href") ?? "";
      const local = href.slice(href.lastIndexOf("/") + 1);
      if (hrefPattern.test(local)) {
        result.push(["href", local]);
      }
    }
    if (tag === "td") {
      const padding = paddingPattern.exec(element.getAttribute("style") ?? "");
      if (padding) {
        result.push(["style", `padding-left: ${padding[1]};`]);
      }
    }
    if (tag === "form" || tag === "select" || tag === "input") {
      const name = element.getAttribute("name");
      if (name) {
        result.push(["name", namePattern.test(name) ? name : "demo_feld"]);
      }
    }
    if (tag === "input") {
      const kind = element.getAttribute("type") ?? "text";
      if (typePattern.test(kind)) {
        result.push(["type", kind]);
      }
      if (kind === "submit" || kind === "button") {
        result.push(["value", safeText(element.getAttribute("value") ?? "")]);
      }
    }
    if (element.hasAttribute("disabled")) {
      result.push(["disabled", ""]);
    }
    return result;
  }

  function hasAmbiguousGrid(node: InspectNode): boolean {
    if (isElement(node) && (node.localName === "table" || node.hasAttribute("rowspan") || node.hasAttribute("colspan"))) {
      return true;
    }
    return Array.from(node.childNodes).some(hasAmbiguousGrid);
  }

  const normalizedText = (node: InspectNode) => (node.textContent ?? "").trim().replace(/\s+/gu, " ");

  function projectPlanTable(table: InspectElement): string {
    const tableStart = hasClass(table, "b3k-data") ? '<table class="b3k-data">' : "<table>";
    const mask = `${tableStart}<tbody><tr><td>${maskedCell}</td></tr></tbody></table>`;
    const children = Array.from(table.childNodes);
    if (children.some(hasAmbiguousGrid)) {
      return mask;
    }
    const sections = children.filter(isElement);
    if (sections.some(({ localName }, index) =>
      localName !== "tr" && localName !== "tbody" && !(localName === "thead" && index === 0))) {
      return mask;
    }
    if (sections[0]?.localName === "thead" && Array.from(sections[0].childNodes).filter(isElement).length !== 1) {
      return mask;
    }
    const rows = sections.flatMap((section) => section.localName === "tr" ? [section] : Array.from(section.childNodes).filter(isElement));
    if (rows.some(({ localName }) => localName !== "tr")) {
      return mask;
    }
    const [header, ...data] = rows.map((row) => Array.from(row.childNodes).filter(isElement));
    if (!header?.length || header.some(({ localName }) => localName !== "th") ||
      data.some((row) => row.length !== header.length || row.some(({ localName }) => localName !== "td"))) {
      return mask;
    }
    const headings = header.map((cell) => normalizedText(cell).toLowerCase());
    const namedHeadings = headings.filter((heading) => heading !== maskedCell.toLowerCase());
    if (new Set(namedHeadings).size !== namedHeadings.length ||
      headings.some((heading) => !planColumns.has(heading) && !maskedPlanHeaders.has(heading))) {
      return mask;
    }

    const rules = headings.map((heading) => planColumns.get(heading));
    const headingHtml = rules.map((rule) => `<th>${rule?.label ?? maskedCell}</th>`).join("");
    const rowHtml = data.map((row) => {
      const cells = row.map((cell, index) => {
        const value = normalizedText(cell);
        const content = rules[index]?.format.test(value) ? escape(value) : maskedCell;
        return `<td>${content}</td>`;
      });
      return `<tr>${cells.join("")}</tr>`;
    }).join("");
    return `${tableStart}<thead><tr>${headingHtml}</tr></thead><tbody>${rowHtml}</tbody></table>`;
  }

  function project(node: InspectNode, studyPlan: boolean): string {
    if (node.nodeType === textNode) {
      // Abstände erhalten, damit benachbarte Beschriftungen getrennt bleiben.
      return escape(safeText(node.textContent ?? "") || " ");
    }
    if (!isElement(node) || !tags.has(node.localName)) {
      return "";
    }
    const tag = node.localName;
    if (studyPlan && tag === "table") {
      return projectPlanTable(node);
    }
    const attributeText = attributes(node)
      .map(([name, value]) => ` ${name}="${escape(value)}"`)
      .join("");
    const children = Array.from(node.childNodes, (child) => project(child, studyPlan)).join("");
    return voidTags.has(tag) ? `<${tag}${attributeText}>` : `<${tag}${attributeText}>${children}</${tag}>`;
  }

  function linkPage(link: InspectElement, href: string): Exclude<ExplorationPage, "plan"> | null {
    const text = link.textContent?.trim() ?? "";
    if (link.getAttribute("title") === "Lehrveranstaltungsanmeldung") {
      return "course";
    }
    if (/(?:^|\/)GP(?:\?|$)/.test(href)) {
      return "exam";
    }
    if (/^nummern?\s*(?:eingabe|eingeben)$/i.test(text)) {
      return "number-entry";
    }
    return null;
  }

  function inspectFragment(fragment: InspectNode): Inspection {
    const links: Inspection["links"][number][] = [];
    const captured: InspectElement[] = [];
    let planForm = false;
    let dataTable = false;

    // Ein Durchlauf in Dokumentreihenfolge; `inAction` entspricht closest("form, td.action").
    function walk(node: InspectNode, inAction: boolean, inCapture: boolean): void {
      if (!isElement(node)) {
        for (const child of node.childNodes) {
          walk(child, inAction, inCapture);
        }
        return;
      }
      const tag = node.localName;
      const form = tag === "form";
      const table = tag === "table" && hasClass(node, "b3k-data");
      planForm ||= form && node.getAttribute("name") === "ea_stupl";
      dataTable ||= table;

      const action = inAction || form || (tag === "td" && hasClass(node, "action"));
      if (tag === "a" && node.hasAttribute("href") && !action) {
        const href = node.getAttribute("href") ?? "";
        const page = linkPage(node, href);
        if (page) {
          links.push({ page, href });
        }
      }

      const capture = form || table || hasClass(node, "b3k_alert_content");
      if (capture && !inCapture) {
        captured.push(node);
      }
      for (const child of node.childNodes) {
        walk(child, action, inCapture || capture);
      }
    }

    walk(fragment, false, false);
    const studyPlan = planForm && dataTable;
    const projected = captured.map((node) => project(node, studyPlan)).join("");
    return {
      studyPlan,
      links,
      html: projected
        ? `<!doctype html><html lang="de"><head><meta charset="utf-8"></head><body>${projected}</body></html>`
        : null,
    };
  }

  return { inspectFragment };
}
