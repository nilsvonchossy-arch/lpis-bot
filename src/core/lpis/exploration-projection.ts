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

/** Die Zuordnung lebt nur während eines Rundgangs oder beim erneuten Projizieren eines Zwischenstands. */
export const beginProjectionExport = "globalThis.__lpisProjectionIds = new Map(); void 0";
export const endProjectionExport = "delete globalThis.__lpisProjectionIds; void 0";

/**
 * Konservative Projektion fremden LPIS-HTMLs: liest nur, ruft keine Methode auf, die etwas auslöst
 * (kein click, kein submit), und erzeugt die Ausgabe als Zeichenkette.
 *
 * Wird per `toString()` in die Seite gereicht (siehe `exploration-dom.ts`) und darf deshalb nichts
 * außerhalb ihres eigenen Rumpfs verwenden – keine Importe, keine Modulkonstanten.
 */
export function createInspector(): { inspectFragment(fragment: InspectNode): Inspection } {
  const identifierNames = (globalThis as { __lpisProjectionIds?: Map<string, number> }).__lpisProjectionIds ?? new Map<string, number>();
  const elementNode = 1;
  const textNode = 3;
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const htmlNames = {
    tags: new Set([
      ...voidTags, "html", "head", "body", "div", "span", "table", "caption", "colgroup", "thead", "tbody", "tfoot", "tr", "td", "th",
      "form", "button", "select", "option", "optgroup", "textarea", "fieldset", "legend", "label", "a", "p", "h1", "h2", "h3", "h4", "h5", "h6",
      "ul", "ol", "li", "dl", "dt", "dd", "b", "strong", "i", "em", "u", "s", "small", "sub", "sup", "code", "pre", "mark", "abbr", "time",
      "header", "footer", "main", "nav", "aside", "section", "article", "address", "details", "summary", "figure", "figcaption",
      "script", "style", "title", "noscript", "iframe", "template", "audio", "video", "object", "canvas",
    ]),
    attributes: new Set([
      "id", "class", "name", "type", "value", "href", "action", "method", "disabled", "readonly", "required", "multiple", "checked", "selected",
      "title", "style", "src", "srcset", "alt", "for", "colspan", "rowspan", "scope", "headers", "target", "rel", "lang", "dir", "hidden", "tabindex",
      "form", "formaction", "formmethod", "enctype", "accept-charset", "autocomplete", "autofocus", "placeholder", "maxlength", "minlength", "pattern",
      "min", "max", "step", "size", "rows", "cols", "width", "height", "loading", "charset", "content", "http-equiv", "media", "sandbox",
      "onclick", "onsubmit", "onchange", "oninput", "onload", "onerror", "onfocus", "onblur", "role", "aria-label", "aria-labelledby",
      "aria-describedby", "aria-description", "aria-controls", "aria-expanded", "aria-hidden", "aria-selected", "aria-checked", "aria-disabled",
      "aria-current", "aria-live", "aria-haspopup", "aria-pressed", "aria-required", "aria-invalid", "aria-sort", "aria-rowindex", "aria-colindex",
    ]),
  };
  const classes = new Set([
    "b3k-data", "b3k_alert_content", "ver_id", "ver_title", "box", "active", "possible",
    "capacity", "capacity_entry", "action", "timestamp",
  ]);
  const actionValues = new Set(["anmelden", "abmelden", "eintragen", "austragen", "warteliste", "anmeldung"]);
  const headers = new Set(["lv-nr.", "typ", "titel", "termin", "plätze", "status", "antritte", "antrittsversuche", "ergebnis", "note", "datum", "prüfung"]);
  const capacityHeaders = new Set(["plätze", "kapazität", "freie plätze / gesamt"]);
  const inlineTextTags = new Set(["span", "b", "strong", "i", "em", "u", "small", "sub", "sup", "mark", "abbr", "time", "br"]);
  const titles = new Set(["Lehrveranstaltungsanmeldung", "Anzahl Warteliste", "aktuelle Wartelistenposition / Anzahl Wartelisteneinträge"]);
  const inputTypes = new Set(["text", "number", "hidden", "submit", "button", "password", "reset", "checkbox", "radio"]);
  const signatureClasses = new Set(["LVA", "WLDEL", "LVDEL"]);
  const signaturePattern = /^(?:([a-z]+)\d{0,6}_)?(\d{1,6}|<lv[1-9]\d*>)$/i;
  const routePattern = /^((?:https?:\/\/[^/?#\\]+)?\/kdcs\/[^/?#\\]+\/[^/?#\\]+\/|\/)?(DLVO|GP|Nummerneingabe)(?:\?([^#]*))?(?:#(.*))?$/i;
  const parameterNames = new Set(["SPP", "ASPP", "LV", "GP"]);
  const paddingPattern = /(?:^|;)\s*padding-left\s*:\s*(\d{1,3}px)\s*(?=;|$)/i;
  const timestampPattern = /^(?:ab|bis) \d{2}\.\d{2}\.\d{4} (?:[01]\d|2[0-3]):[0-5]\d$/;
  const capacityPattern = /^\d{1,3}\s*\/\s*\d{1,3}$/;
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
    readonly capacityCells: ReadonlySet<InspectElement>;
    readonly tagNames: Map<string, number>;
    readonly attributeNames: Map<string, number>;
  }
  interface CourseContext {
    readonly row: boolean;
    readonly capacity: boolean;
  }
  const noCourse = { row: false, capacity: false };

  function numberName(names: Map<string, number>, key: string): number {
    const previous = names.get(key);
    if (previous !== undefined) return previous;
    const next = names.size + 1;
    names.set(key, next);
    return next;
  }

  function signature(value: string): string | undefined {
    const match = signaturePattern.exec(value);
    if (!match) return undefined;
    const [, prefix = "", number] = match;
    const kind = signatureClasses.has(prefix.toUpperCase()) ? prefix.toUpperCase() : "other";
    return `${kind}_<lv${numberName(identifierNames, number)}>`;
  }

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
    const registration = page === "course" || page === "exam";
    if (name === "name" && ((page === "plan" && tag === "form" && value === "ea_stupl") ||
      (registration && tag === "input" && value === "seed"))) {
      return value;
    }
    if (name === "type" && (tag === "input" || tag === "button") && inputTypes.has(value.toLowerCase())) {
      return value.toLowerCase();
    }
    if (name === "disabled" && (tag === "input" || tag === "button" || tag === "select" || tag === "textarea" || tag === "option")) {
      return "";
    }
    const actionElement = tag === "button" || (tag === "input" && /^(?:submit|button)$/i.test(element.getAttribute("type") ?? ""));
    if (registration && name === "value" && actionElement &&
      actionValues.has(normalize(value).toLowerCase())) {
      return normalize(value);
    }
    if (registration && (tag === "form" || tag === "button" || tag === "input") &&
      (name === "name" || name === "id" || (name === "value" && actionElement))) {
      return signature(value) ?? formToken(value);
    }
    return formToken(value);
  }

  function inlineTextOnly(node: InspectNode): boolean {
    return !isElement(node) || (inlineTextTags.has(node.localName) && Array.from(node.childNodes).every(inlineTextOnly));
  }

  function project(node: InspectNode, projection: Projection, parent = noCourse, allowText = false): string {
    if (node.nodeType === textNode) {
      const raw = node.textContent ?? "";
      const value = normalize(raw);
      if (allowText) return escape(raw.normalize("NFC").replace(/\s+/gu, " "));
      return value ? formToken(value) : " ";
    }
    if (!isElement(node)) {
      return Array.from(node.childNodes, (child) => project(child, projection, parent)).join("");
    }
    const originalTag = node.localName.toLowerCase();
    if (originalTag === "meta" && node.hasAttribute(projectionHeader)) {
      return "";
    }
    const tag = htmlNames.tags.has(originalTag) ? originalTag : `x-el${numberName(projection.tagNames, originalTag)}`;
    const names = node.getAttributeNames();
    const attributes = names.map((name) => {
      const key = name.toLowerCase();
      const standard = htmlNames.attributes.has(key);
      const attribute = standard ? key : `${key.startsWith("data-") ? "data-" : ""}attr${numberName(projection.attributeNames, key)}`;
      const raw = node.getAttribute(name) ?? "";
      const value = standard ? attributeValue(node, key, raw, projection.page) : formToken(raw);
      return ` ${attribute}="${escape(value)}"`;
    }).join("");
    const start = `<${tag}${attributes}>`;
    if (voidTags.has(tag)) {
      return start;
    }
    const row = projection.page === "course" && (tag === "tr" ? projection.courseRows.has(node) : tag !== "table" && parent.row);
    const capacity = row && (tag === "td" ? projection.capacityCells.has(node) : parent.capacity);
    const context: CourseContext = { row, capacity };
    const wholeText = normalize(node.textContent ?? "");
    // Zahlenpaare bedeuten nur in der Kapazitätsbox einer LV-Zeile Plätze. Plan und GP können Antritte enthalten.
    const visibleValue = (capacity && hasClass(node, "capacity_entry") && capacityPattern.test(wholeText)) ||
      (row && hasClass(node, "timestamp") && timestampPattern.test(wholeText)) ||
      ((projection.page === "course" || projection.page === "exam") &&
        (tag === "button" || (tag === "a" && row)) && actionValues.has(wholeText.toLowerCase())) ||
      (tag === "th" && projection.page !== "unknown" && (headers.has(wholeText.toLowerCase()) ||
        (projection.page === "course" && capacityHeaders.has(wholeText.toLowerCase()))));
    const children = Array.from(node.content?.childNodes ?? node.childNodes);
    // Nur den geprüften Textbaum freigeben. Template-Inhalte gehören nicht zum textContent des Elements.
    const visible = allowText || (visibleValue && !node.content && children.every(inlineTextOnly));
    return `${start}${children.map((child) => project(child, projection, context, visible)).join("")}</${tag}>`;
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
    const capacityCells = new Set<InspectElement>();
    interface TableRow { readonly cells: readonly InspectElement[]; readonly header: boolean; readonly row: InspectElement }
    const tableRows = new Map<InspectElement, TableRow[]>();
    let planForm = false;
    let dataTable = false;
    let examForm = false;

    function walk(node: InspectNode, inAction: boolean, currentTable?: InspectElement, inHead = false): void {
      if (!isElement(node)) {
        for (const child of node.childNodes) {
          walk(child, inAction, currentTable, inHead);
        }
        return;
      }
      const tag = node.localName;
      const form = tag === "form";
      const table = tag === "table" && hasClass(node, "b3k-data");
      planForm ||= form && node.getAttribute("name") === "ea_stupl";
      dataTable ||= table;
      examForm ||= form && routePattern.exec(node.getAttribute("action") ?? "")?.[2].toUpperCase() === "GP";
      const owner = tag === "table" ? (table ? node : undefined) : currentTable;
      const heading = tag === "table" ? false : inHead || tag === "thead";
      if (table) tableRows.set(node, []);
      if (owner && tag === "tr") {
        const cells = Array.from(node.childNodes).filter(isElement).filter((child) => child.localName === "td" || child.localName === "th");
        tableRows.get(owner)?.push({ cells, header: heading || cells.some((cell) => cell.localName === "th"), row: node });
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
        walk(child, action, owner, heading);
      }
    }

    walk(fragment, false);
    function contains(node: InspectElement, match: (child: InspectElement) => boolean): boolean {
      return Array.from(node.childNodes).filter(isElement).some((child) =>
        child.localName !== "table" && (match(child) || contains(child, match)));
    }
    for (const rows of tableRows.values()) {
      const headingRows = rows.filter(({ header }) => header);
      const ambiguous = rows.some(({ cells }) => cells.some((cell) =>
        ["colspan", "rowspan"].some((attribute) => cell.hasAttribute(attribute) && cell.getAttribute(attribute) !== "1")));
      for (const { cells, row, header } of rows) {
        if (header) continue;
        const [id, capacity, action] = ["ver_id", "capacity", "action"].map((name) => cells.find((cell) => hasClass(cell, name)));
        if (!id || !capacity || !action || new Set([id, capacity, action]).size !== 3) continue;
        courseRows.add(row);
        const column = cells.indexOf(capacity);
        // Kopflose LPIS-Ansichten verwenden capacity_entry als Maschinenlabel. Hier zusätzlich LV-Anker und DLVO-Aktion verlangen.
        const headerlessCourse = headingRows.length === 0 &&
          contains(id, (child) => child.localName === "a" && /^#LV\d{1,4}$/.test(child.getAttribute("href") ?? "")) &&
          contains(action, (child) => {
            const reference = child.localName === "a" ? child.getAttribute("href") : child.localName === "form" ? child.getAttribute("action") : null;
            return routePattern.exec(reference ?? "")?.[2].toUpperCase() === "DLVO";
          });
        const knownHeading = headingRows.length > 0 && headingRows.every((heading) =>
          heading.cells.length === cells.length && capacityHeaders.has(normalize(heading.cells[column]?.textContent ?? "").toLowerCase()));
        if (!ambiguous && (knownHeading || headerlessCourse)) capacityCells.add(capacity);
      }
    }
    const studyPlan = planForm && dataTable;
    const page = studyPlan ? "plan" : examForm ? "exam" : courseRows.size > 0 ? "course" : "unknown";
    const projection = { page, courseRows, capacityCells, tagNames: new Map(), attributeNames: new Map() } satisfies Projection;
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
