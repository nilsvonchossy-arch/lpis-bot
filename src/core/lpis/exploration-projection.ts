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
  readonly content?: Pick<InspectNode, "childNodes">;
  getAttributeNames(): string[];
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
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const classes = new Set([
    "b3k-data", "b3k_alert_content", "ver_id", "ver_title", "box", "active", "possible",
    "capacity", "capacity_entry", "action", "timestamp",
  ]);
  const actionValues = new Set(["anmelden", "abmelden", "eintragen", "austragen", "warteliste", "anmeldung"]);
  const headers = new Set(["lv-nr.", "typ", "titel", "termin", "plätze", "status", "antritte", "antrittsversuche", "ergebnis", "note", "datum", "prüfung"]);
  const titles = new Set(["Lehrveranstaltungsanmeldung", "Anzahl Warteliste", "aktuelle Wartelistenposition / Anzahl Wartelisteneinträge"]);
  const inputTypes = new Set(["text", "number", "hidden", "submit", "button", "password", "reset", "checkbox", "radio"]);
  const formName = /^(?:ea_stupl|seed|(?:LVA|LVDEL|WLADD|WLDEL)\d{0,6}_\d{1,6})$/;
  const routePattern = /^((?:https?:\/\/[^/?#\\]+)?\/kdcs\/[^/?#\\]+\/[^/?#\\]+\/|\/)?(DLVO|GP|Nummerneingabe)(?:\?([^#]*))?(?:#(.*))?$/i;
  const parameterNames = new Set(["SPP", "ASPP", "LV", "GP"]);
  const paddingPattern = /(?:^|;)\s*padding-left\s*:\s*(\d{1,3}px)\s*(?=;|$)/i;
  const timestampPattern = /^(?:ab|bis) \d{2}\.\d{2}\.\d{4} (?:[01]\d|2[0-3]):[0-5]\d$/;
  const capacityPattern = /^\d{1,3}\s*\/\s*\d{1,3}$/;
  const nameSyntax = /^[a-z][a-z0-9._:-]*$/i;
  const tokenSyntax = /^⟨[NT]:(?:0|1-2|3-4|5-9|10-20|21-40|41\+)(?:,A?a?L?9?S?x?)?⟩$/u;
  const projectionHeader = "data-lpis-projection";
  const csp = "default-src 'none'; form-action 'none'; base-uri 'none'";

  const isElement = (node: InspectNode): node is InspectElement => node.nodeType === elementNode;
  const hasClass = (element: InspectElement, name: string) => Array.from(element.classList).includes(name);
  const normalize = (value: string) => value.normalize("NFC").trim().replace(/\s+/gu, " ");
  const escape = (value: string) => value.replace(/[&<>"]/g, (character) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[character] ?? character
  ));

  function formToken(value: string): string {
    if (tokenSyntax.test(value)) {
      return value;
    }
    const length = Array.from(value).length;
    const size = length === 0 ? "0" : length <= 2 ? "1-2" : length <= 4 ? "3-4" : length <= 9 ? "5-9" :
      length <= 20 ? "10-20" : length <= 40 ? "21-40" : "41+";
    if (/^\p{Nd}+$/u.test(value)) {
      return `⟨N:${size}⟩`;
    }
    const features = [
      [/\p{Lu}/u, "A"], [/\p{Ll}/u, "a"], [/[\p{Lo}\p{Lt}\p{Lm}]/u, "L"],
      [/\p{Nd}/u, "9"], [/\s/u, "S"], [/[^\p{L}\p{Nd}\s]/u, "x"],
    ] as const;
    const letters = features.filter(([pattern]) => pattern.test(value)).map(([, feature]) => feature).join("");
    return `⟨T:${size}${letters ? `,${letters}` : ""}⟩`;
  }

  function projectReference(value: string): string | undefined {
    const match = routePattern.exec(value);
    if (!match) {
      return undefined;
    }
    const [, prefix, endpoint, query, hash] = match;
    const path = prefix && prefix !== "/" ? "/kdcs/INSTANZ/SESSION/" + endpoint : (prefix ?? "") + endpoint;
    const parameters = query?.split(/([&;])/u).map((part, index) => {
      if (index % 2 === 1) {
        return part;
      }
      const equals = part.indexOf("=");
      const key = equals < 0 ? part : part.slice(0, equals);
      const rawValue = equals < 0 ? "" : part.slice(equals + 1);
      const knownKey = parameterNames.has(key);
      const number = key === "LV" ? /^\d{1,4}$/ : /^\d{1,6}$/;
      const safe = knownKey && number.test(rawValue) ? rawValue : formToken(rawValue);
      return (knownKey ? key : formToken(key)) + (equals < 0 ? "" : `=${safe}`);
    }).join("");
    return path + (parameters ? `?${parameters}` : "") + (hash === undefined ? "" : `#${formToken(hash)}`);
  }

  type Page = "plan" | "course" | "exam" | "unknown";
  interface Projection {
    readonly page: Page;
    readonly courseRows: ReadonlySet<InspectElement>;
  }
  interface CourseContext {
    readonly row: boolean;
    readonly capacity: boolean;
    readonly entry: boolean;
    readonly timestamp: boolean;
  }
  const noCourse = { row: false, capacity: false, entry: false, timestamp: false };

  function attributeValue(element: InspectElement, name: string, value: string, page: Page): string {
    const tag = element.localName;
    if (name === "class") {
      return Array.from(element.classList, (item) => classes.has(item) ? item : formToken(item)).join(" ");
    }
    if (name === "method" && tag === "form" && /^(?:get|post)$/i.test(value)) {
      return value.toLowerCase();
    }
    if ((name === "rowspan" || name === "colspan") && (tag === "th" || tag === "td") && /^\d{1,3}$/.test(value)) {
      return value;
    }
    if (name === "style" && page === "plan" && tag === "td") {
      const padding = paddingPattern.exec(value);
      if (padding) {
        return `padding-left: ${padding[1]};`;
      }
    }
    if (name === "id" && page === "plan" && tag === "a" && /^S\d+$/.test(value)) {
      return value;
    }
    if (name === "title" && page !== "unknown" && titles.has(normalize(value))) {
      return normalize(value);
    }
    if (page !== "unknown" && ((name === "href" && tag === "a") || (name === "action" && tag === "form"))) {
      if (name === "href" && page === "course" && /^#LV\d{1,4}$/.test(value)) {
        return value;
      }
      return projectReference(value) ?? formToken(value);
    }
    if (name === "name" && (tag === "form" || tag === "input" || tag === "button") && formName.test(value)) {
      return value;
    }
    if (name === "type" && (tag === "input" || tag === "button") && inputTypes.has(value.toLowerCase())) {
      return value.toLowerCase();
    }
    if (name === "disabled" && (tag === "input" || tag === "button" || tag === "select" || tag === "textarea" || tag === "option")) {
      return "";
    }
    if (name === "value" && (tag === "button" || (tag === "input" && /^(?:submit|button)$/i.test(element.getAttribute("type") ?? ""))) &&
      actionValues.has(normalize(value).toLowerCase())) {
      return normalize(value);
    }
    return formToken(value);
  }

  function project(node: InspectNode, projection: Projection, parent = noCourse, allowText = false): string {
    if (node.nodeType === textNode) {
      const value = normalize(node.textContent ?? "");
      return value ? (allowText ? escape(value) : formToken(value)) : " ";
    }
    if (!isElement(node)) {
      return Array.from(node.childNodes, (child) => project(child, projection, parent)).join("");
    }
    const originalTag = node.localName;
    if (originalTag === "meta" && node.hasAttribute(projectionHeader)) {
      return "";
    }
    // plaintext hat keinen HTML-Endtag. Den Namen in diesem Sonderfall als Strukturmerkmal ausgeben.
    const tag = nameSyntax.test(originalTag) && originalTag !== "plaintext" ? originalTag : "lpis-element";
    const tagName = tag === originalTag ? "" : ` data-lpis-tag="${escape(originalTag)}"`;
    const names = node.getAttributeNames();
    const attributes = names.map((name, index) => {
      const attribute = nameSyntax.test(name) ? name : `data-lpis-attribute-${index}`;
      const value = attributeValue(node, name, node.getAttribute(name) ?? "", projection.page);
      return ` ${attribute}="${escape(value)}"`;
    }).join("");
    const start = `<${tag}${tagName}${attributes}>`;
    if (voidTags.has(tag)) {
      return start;
    }
    const row = projection.page === "course" && (tag === "tr" ? projection.courseRows.has(node) : tag !== "table" && parent.row);
    const capacity = row && (tag === "td" ? hasClass(node, "capacity") : parent.capacity);
    const context: CourseContext = {
      row,
      capacity,
      entry: capacity && (parent.entry || hasClass(node, "capacity_entry")),
      timestamp: row && (parent.timestamp || hasClass(node, "timestamp")),
    };
    const wholeText = normalize(node.textContent ?? "");
    // Zahlenpaare bedeuten nur in der Kapazitätsbox einer LV-Zeile Plätze. Plan und GP können Antritte enthalten.
    const visible = allowText || (context.entry && capacityPattern.test(wholeText)) ||
      (context.timestamp && timestampPattern.test(wholeText)) ||
      (tag === "th" && projection.page !== "unknown" && headers.has(wholeText.toLowerCase()));
    const children = Array.from(node.content?.childNodes ?? node.childNodes, (child) =>
      project(child, projection, context, visible && normalize(child.textContent ?? "") === wholeText)).join("");
    return `${start}${children}</${tag}>`;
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
    const courseRows = new Set<InspectElement>();
    let planForm = false;
    let dataTable = false;
    let examForm = false;

    function walk(node: InspectNode, inAction: boolean, inDataTable = false): void {
      if (!isElement(node)) {
        for (const child of node.childNodes) {
          walk(child, inAction, inDataTable);
        }
        return;
      }
      const tag = node.localName;
      const form = tag === "form";
      const table = tag === "table" && hasClass(node, "b3k-data");
      planForm ||= form && node.getAttribute("name") === "ea_stupl";
      dataTable ||= table;
      examForm ||= form && routePattern.exec(node.getAttribute("action") ?? "")?.[2].toUpperCase() === "GP";
      const inTable = tag === "table" ? table : inDataTable;
      if (inTable && tag === "tr") {
        const cells = Array.from(node.childNodes).filter(isElement).filter((child) => child.localName === "td");
        const fields = ["ver_id", "capacity", "action"].map((name) => cells.find((cell) => hasClass(cell, name)));
        if (fields.every(Boolean) && new Set(fields).size === fields.length) {
          courseRows.add(node);
        }
      }

      const action = inAction || form || (tag === "td" && hasClass(node, "action"));
      if (tag === "a" && node.hasAttribute("href") && !action) {
        const href = node.getAttribute("href") ?? "";
        const page = linkPage(node, href);
        if (page) {
          links.push({ page, href });
        }
      }

      for (const child of node.childNodes) {
        walk(child, action, inTable);
      }
    }

    walk(fragment, false);
    const studyPlan = planForm && dataTable;
    const page = studyPlan ? "plan" : examForm ? "exam" : courseRows.size > 0 ? "course" : "unknown";
    const projection = { page, courseRows } satisfies Projection;
    const projected = Array.from(fragment.childNodes, (node) => project(node, projection)).join("");
    return {
      studyPlan,
      links,
      html: projected.trim()
        ? `<!doctype html><html lang="de"><head><meta charset="utf-8" ${projectionHeader}=""><meta http-equiv="Content-Security-Policy" content="${csp}" ${projectionHeader}=""></head><body>${projected}</body></html>`
        : null,
    };
  }

  return { inspectFragment };
}
