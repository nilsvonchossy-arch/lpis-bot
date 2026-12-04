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
export const beginProjectionExport = `globalThis.__lpisProjectionIds = {
  tokens: new Map(), kinds: new Map(), counts: { lv: 0, spp: 0, id: 0 }, tags: new Map(), attributes: new Map()
}; void 0`;
export const endProjectionExport = `(() => {
  const numbers = Array.from(globalThis.__lpisProjectionIds?.tokens ?? []).filter(([key]) => /^(?:lv|spp|id):\\d+(?:[./_-]\\d+)*$/.test(key));
  delete globalThis.__lpisProjectionIds;
  return numbers;
})()`;

/**
 * Konservative Projektion fremden LPIS-HTMLs: liest nur, ruft keine Methode auf, die etwas auslöst
 * (kein click, kein submit), und erzeugt die Ausgabe als Zeichenkette.
 *
 * Wird per `toString()` in die Seite gereicht (siehe `exploration-dom.ts`) und darf deshalb nichts
 * außerhalb ihres eigenen Rumpfs verwenden – keine Importe, keine Modulkonstanten.
 */
export function createInspector(): { inspectFragment(fragment: InspectNode): Inspection } {
  type IdKind = "lv" | "spp" | "id";
  interface ProjectionScope {
    readonly tokens: Map<string, string>;
    readonly kinds: Map<string, IdKind | null>;
    readonly counts: Record<IdKind, number>;
    readonly tags: Map<string, number>;
    readonly attributes: Map<string, number>;
  }
  const identifiers: ProjectionScope = (globalThis as { __lpisProjectionIds?: ProjectionScope }).__lpisProjectionIds ??
    { tokens: new Map(), kinds: new Map(), counts: { lv: 0, spp: 0, id: 0 }, tags: new Map(), attributes: new Map() };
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
  const rawId = String.raw`\d{1,12}(?:[./_-]\d{1,12}){0,3}`;
  const savedId = String.raw`<(lv|spp|id)([1-9]\d*)(?::((?:[1-9]|1[0-2])d(?:[./_-](?:[1-9]|1[0-2])d){0,3}))?>`;
  const numberPattern = new RegExp(`^${rawId}$`);
  const tokenPattern = new RegExp(`^${savedId}$`);
  const idValue = `(?:${rawId}|${savedId})`;
  const signaturePattern = new RegExp(`^(?:([a-z]+)\\d{0,6}_)?(${idValue})$`, "i");
  const anchorPattern = new RegExp(`^(LV|S)(${idValue})$`);
  const objectNamePattern = new RegExp(`^(?:[a-z][a-z\\d_-]*?[-_:]?)?(${idValue})$`, "i");
  const planCourseCaption = /^(?:PI|VUE|LVP|VO|UE|SE|AG|KU|PS|PR|FP)\s+(\d{4})(?!\d)\b/u;
  const textIdPattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:(LV|ASPP|SPP|GP|ID|S)([ :_-]*))?(${idValue})(?![\\p{L}\\p{N}])`, "gu");
  const routePattern = /^((?:https?:\/\/[^/?#\\]+)?\/kdcs\/[^/?#\\]+\/[^/?#\\]+\/|\/)?(DLVO|GP|Nummerneingabe)(?:\?([^#]*))?(?:#(.*))?$/i;
  const idKeys: ReadonlyMap<string, IdKind> = new Map([["SPP", "spp"], ["ASPP", "spp"], ["LV", "lv"], ["GP", "id"], ["ID", "id"]]);
  const paddingPattern = /(?:^|;)\s*padding-left\s*:\s*(\d{1,3}px)\s*(?=;|$)/i;
  const timestampPattern = /^(?:ab|bis) \d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/;
  const capacityPattern = /^\d{1,4} \/ \d{1,4}$/;
  const waitlistCounterTitle = "Anzahl Warteliste";
  const tokenSyntax = /^⟨[NT]:(?:0|1-2|3-4|5-9|10-20|21-40|41\+)(?:,A?a?L?9?S?x?)?⟩$/u;
  const projectionHeader = "data-lpis-projection";
  const csp = "default-src 'none'; form-action 'none'; base-uri 'none'";

  const isElement = (node: InspectNode): node is InspectElement => node.nodeType === elementNode;
  const hasClass = (element: InspectElement, name: string) => Array.from(element.classList).includes(name);
  const normalize = (value: string) => value.normalize("NFC").trim().replace(/\s+/gu, " ");
  const numberKey = (value: string) => /^\d+$/.test(value) ? value.replace(/^0+(?=\d)/, "") : value;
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

  function identifier(value: string, knownKind?: IdKind): string | undefined {
    const saved = tokenPattern.exec(value);
    if (!saved && !numberPattern.test(value)) return undefined;
    const number = numberKey(value);
    const kind = knownKind ?? (saved ? saved[1] as IdKind : identifiers.kinds.get(number));
    if (!kind) return undefined;
    const key = saved ? `${kind}:saved:${saved[1]}${saved[2]}` : `${kind}:${number}`;
    let token = identifiers.tokens.get(key);
    if (!token) {
      token = `${kind}${++identifiers.counts[kind]}`;
      identifiers.tokens.set(key, token);
      if (!saved && !identifiers.kinds.has(number)) identifiers.kinds.set(number, kind);
    }
    const format = saved ? saved[3] : value.replace(/\d+/g, (digits) => `${digits.length}d`);
    return `<${token}${format ? `:${format}` : ""}>`;
  }

  function opaqueId(value: string): string {
    const key = `id:${value}`;
    const previous = identifiers.tokens.get(key);
    if (previous) return previous;
    const token = `<id${++identifiers.counts.id}>`;
    identifiers.tokens.set(key, token);
    return token;
  }

  function queryFields(query: string) {
    return query.split(/([&;])/u).map((part, index) => {
      if (index % 2 === 1) return { separator: part };
      const equals = part.indexOf("=");
      return { key: equals < 0 ? part : part.slice(0, equals), value: equals < 0 ? undefined : part.slice(equals + 1) };
    });
  }

  function projectReference(value: string): string | undefined {
    const match = routePattern.exec(value);
    if (!match) {
      return undefined;
    }
    const [, prefix, endpoint, query, hash] = match;
    const path = prefix && prefix !== "/" ? "/kdcs/INSTANZ/SESSION/" + endpoint : (prefix ?? "") + endpoint;
    const unknownKeys = new Map<string, number>();
    const parameters = query && queryFields(query).map(({ separator, key, value: rawValue }) => {
      if (key === undefined) return separator;
      const kind = idKeys.get(key);
      const label = kind ? key : key ? `k${numberName(unknownKeys, key)}` : "";
      if (rawValue === undefined) return label;
      const safe = (kind && identifier(rawValue, kind)) || formToken(rawValue);
      return `${label}=${safe}`;
    }).join("");
    return path + (parameters ? `?${parameters}` : "") + (hash === undefined ? "" : `#${projectAnchor(hash) ?? formToken(hash)}`);
  }

  type Page = "plan" | "course" | "exam" | "unknown";
  interface Projection {
    readonly page: Page;
    readonly courseRows: ReadonlySet<InspectElement>;
    readonly capacityEntries: ReadonlySet<InspectElement>;
    readonly capacityCells: ReadonlySet<InspectElement>;
    readonly registrationElements: ReadonlySet<InspectElement>;
  }
  interface CourseContext {
    readonly row: boolean;
    readonly blockedCapacity: boolean;
    readonly blockedTimestamp: boolean;
    readonly reference?: IdKind;
  }
  const noCourse: CourseContext = { row: false, blockedCapacity: false, blockedTimestamp: false };

  function numberName(names: Map<string, number>, key: string): number {
    const previous = names.get(key);
    if (previous !== undefined) return previous;
    const next = names.size + 1;
    names.set(key, next);
    return next;
  }

  function signature(value: string, registration: boolean): string | undefined {
    if (value.endsWith("_") && signatureClasses.has(value.slice(0, -1).toUpperCase())) return value.toUpperCase();
    const match = signaturePattern.exec(value);
    if (!match) {
      const opaque = /^([a-z]+)\d{0,6}_([^\s]+)$/i.exec(value);
      const prefix = opaque?.[1].toUpperCase();
      return opaque && prefix && signatureClasses.has(prefix) ? `${prefix}_${opaqueId(opaque[2])}` : undefined;
    }
    const [, prefix = "", number] = match;
    const saved = tokenPattern.exec(number);
    if (!prefix && saved && saved[1] !== "lv") return undefined;
    const label = signatureClasses.has(prefix.toUpperCase()) ? prefix.toUpperCase() : "other";
    if (label === "other" && !registration) return undefined;
    return `${label}_${identifier(number, saved?.[1] === "id" && !saved[3] ? "id" : "lv")}`;
  }

  const anchorKind = (prefix: string): IdKind => prefix === "LV" ? "lv" : "spp";

  function projectAnchor(value: string): string | undefined {
    const match = anchorPattern.exec(value);
    return match ? match[1] + identifier(match[2], anchorKind(match[1])) : undefined;
  }

  const isControl = (tag: string) => tag === "form" || tag === "button" || tag === "input";

  function discoverIdentifiers(elements: readonly InspectElement[], page: Page, registrationElements: ReadonlySet<InspectElement>): void {
    if (page === "unknown") return;
    const declare = (value: string | undefined, kind: IdKind) => {
      if (!value || !numberPattern.test(value)) return;
      const key = numberKey(value);
      const previous = identifiers.kinds.get(key);
      identifiers.kinds.set(key, previous === undefined || previous === kind ? kind : null);
    };
    for (const element of elements) {
      const { localName: tag } = element;
      const id = element.getAttribute("id") ?? "";
      const address = tag === "a" ? element.getAttribute("href") : tag === "form" ? element.getAttribute("action") : null;
      for (const value of [id, address?.startsWith("#") ? address.slice(1) : ""]) {
        const anchor = anchorPattern.exec(value);
        if (anchor) declare(anchor[2], anchorKind(anchor[1]));
      }
      const route = routePattern.exec(address ?? "");
      for (const { key, value } of route?.[3] ? queryFields(route[3]) : []) {
        const kind = key === undefined ? undefined : idKeys.get(key);
        if (kind) declare(value, kind);
      }
      if (page === "plan" && route?.[2].toUpperCase() === "DLVO" && tag === "a" &&
        element.getAttribute("title") === "Lehrveranstaltungsanmeldung") {
        declare(planCourseCaption.exec(normalize(element.textContent ?? ""))?.[1], "lv");
      }
      if (page === "course" && tag === "td" && hasClass(element, "ver_id")) {
        declare(normalize(element.textContent ?? ""), "lv");
      }
      if (!isControl(tag) || !registrationElements.has(element)) continue;
      for (const name of ["name", "id", "value"]) {
        const value = element.getAttribute(name) ?? "";
        const parsed = signaturePattern.exec(value);
        const fieldKind = tag === "input" && name === "value" ? idKeys.get(element.getAttribute("name") ?? "") : undefined;
        if (fieldKind) declare(value, fieldKind);
        else if (parsed?.[1] && (name !== "value" || tag !== "input" || /^(?:submit|button)$/i.test(element.getAttribute("type") ?? ""))) {
          declare(parsed[2], "lv");
        }
      }
    }
    for (const element of elements) {
      if (isControl(element.localName) && !registrationElements.has(element)) continue;
      const objectId = objectNamePattern.exec(element.getAttribute("id") ?? "")?.[1];
      if (objectId && !identifiers.kinds.has(numberKey(objectId))) declare(objectId, "id");
    }
  }

  function attributeValue(element: InspectElement, name: string, value: string, page: Page, registration: boolean): string {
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
    if (page !== "unknown" && name === "id") {
      const anchor = projectAnchor(value);
      if (anchor) return anchor;
    }
    if (name === "title" && page !== "unknown" && titles.has(normalize(value))) {
      return normalize(value);
    }
    if (page === "course" && (name === "title" || name === "aria-label") &&
      hasClass(element, "capacity_entry") && capacityHeaders.has(normalize(value).toLowerCase())) {
      return normalize(value);
    }
    if (page !== "unknown" && ((name === "href" && tag === "a") || (name === "action" && tag === "form"))) {
      if (name === "href" && value.startsWith("#")) {
        const fragment = value.slice(1);
        const anchor = projectAnchor(fragment) ?? identifier(fragment);
        if (anchor) return `#${anchor}`;
      }
      return projectReference(value) ?? formToken(value);
    }
    if (name === "name" && ((page === "plan" && tag === "form" && value === "ea_stupl") ||
      (registration && tag === "input" && (idKeys.has(value) || value === "seed")))) {
      return value;
    }
    if (page !== "unknown" && name === "value" && tag === "input") {
      const kind = registration ? idKeys.get(element.getAttribute("name") ?? "") : undefined;
      if (kind) return identifier(value, kind) ?? formToken(value);
      if (!/^(?:submit|button)$/i.test(element.getAttribute("type") ?? "")) return formToken(value);
    }
    if (name === "type" && (tag === "input" || tag === "button") && inputTypes.has(value.toLowerCase())) {
      return value.toLowerCase();
    }
    if (name === "disabled" && (tag === "input" || tag === "button" || tag === "select" || tag === "textarea" || tag === "option")) {
      return "";
    }
    const actionElement = tag === "button" || (tag === "input" && /^(?:submit|button)$/i.test(element.getAttribute("type") ?? ""));
    if (name === "value" && actionElement && actionValues.has(normalize(value).toLowerCase())) {
      return normalize(value);
    }
    if (isControl(tag) &&
      (name === "name" || name === "id" || (name === "value" && (actionElement || tag === "form")))) {
      const signed = signature(value, registration);
      if (signed) return signed;
      if (registration && (name === "id" || name === "name") && value && !tokenSyntax.test(value)) {
        return `other_${identifier(value) ?? opaqueId(value)}`;
      }
    }
    if (page !== "unknown" && (!isControl(tag) || registration) && (name === "id" || name === "name" || name === "value")) {
      const objectId = objectNamePattern.exec(value)?.[1];
      if (objectId && (name === "id" || identifiers.kinds.has(numberKey(objectId)))) {
        return identifier(objectId, name === "id" ? "id" : undefined) ?? formToken(value);
      }
      if (name === "id" && value && !tokenSyntax.test(value)) return opaqueId(value);
    }
    return formToken(value);
  }

  function projectText(value: string, page: Page, reference?: IdKind): string {
    if (!value) return " ";
    if (page === "unknown") return formToken(value);
    const parts: string[] = [];
    let offset = 0;
    for (const match of value.matchAll(textIdPattern)) {
      const [raw, prefix, separator, number] = match;
      const kind = prefix ? (prefix === "S" ? "spp" : idKeys.get(prefix)) : value === raw ? reference : undefined;
      const token = identifier(number, kind);
      if (!token) continue;
      const before = value.slice(offset, match.index);
      if (before) parts.push(before.trim() ? formToken(before) : " ");
      parts.push(escape(prefix ? `${prefix}${separator}${token}` : token));
      offset = match.index + raw.length;
    }
    if (offset === 0) return formToken(value);
    const rest = value.slice(offset);
    if (rest) parts.push(rest.trim() ? formToken(rest) : " ");
    return parts.join("");
  }

  function inlineTextOnly(node: InspectNode): boolean {
    return !isElement(node) || (inlineTextTags.has(node.localName) && Array.from(node.childNodes).every(inlineTextOnly));
  }

  function project(node: InspectNode, projection: Projection, parent = noCourse, allowText = false): string {
    if (node.nodeType === textNode) {
      const raw = node.textContent ?? "";
      const value = normalize(raw);
      if (parent.blockedCapacity) return value ? formToken(value) : " ";
      if (allowText) return escape(raw.normalize("NFC").replace(/\s+/gu, " "));
      return projectText(value, projection.page, parent.reference);
    }
    if (!isElement(node)) {
      return Array.from(node.childNodes, (child) => project(child, projection, parent)).join("");
    }
    const originalTag = node.localName.toLowerCase();
    if (originalTag === "meta" && node.hasAttribute(projectionHeader)) {
      return "";
    }
    const tag = htmlNames.tags.has(originalTag) ? originalTag : `x-el${numberName(identifiers.tags, originalTag)}`;
    const names = node.getAttributeNames();
    const attributes = names.map((name) => {
      const key = name.toLowerCase();
      const standard = htmlNames.attributes.has(key);
      const attribute = standard ? key : `${key.startsWith("data-") ? "data-" : ""}attr${numberName(identifiers.attributes, key)}`;
      const raw = node.getAttribute(name) ?? "";
      const value = standard ? attributeValue(node, key, raw, projection.page, projection.registrationElements.has(node)) : formToken(raw);
      return ` ${attribute}="${escape(value)}"`;
    }).join("");
    const start = `<${tag}${attributes}>`;
    if (voidTags.has(tag)) {
      return start;
    }
    const row = projection.page === "course" && (tag === "tr" ? projection.courseRows.has(node) : tag !== "table" && parent.row);
    const blockedCapacity = parent.blockedCapacity || (tag === "td" && hasClass(node, "capacity") &&
      (projection.page === "plan" || projection.page === "exam" || !projection.capacityCells.has(node)));
    const label = anchorPattern.exec(node.getAttribute("id") ?? "") ?? anchorPattern.exec((node.getAttribute("href") ?? "").replace(/^#/, ""));
    const reference = label ? anchorKind(label[1]) : row && tag === "td" && hasClass(node, "ver_id") ? "lv" : parent.reference;
    const children = Array.from(node.content?.childNodes ?? node.childNodes);
    const wholeText = normalize(node.textContent ?? "");
    const onlyInline = !node.content && children.every(inlineTextOnly);
    // Die Engine braucht das Zeitstempelformat für S23/S24, auch auf LV-Zeilen ohne Submit.
    const completeTimestamp = onlyInline && timestampPattern.test(wholeText);
    const textParts = children.filter((child) => (isElement(child) || child.nodeType === textNode) && normalize(child.textContent ?? ""));
    const mixedText = textParts.length > 1 && (onlyInline || textParts.some((child) => child.nodeType === textNode));
    const blockedTimestamp = parent.blockedTimestamp || (!completeTimestamp && (hasClass(node, "timestamp") || mixedText));
    const context: CourseContext = { row, blockedCapacity, blockedTimestamp, reference };
    // Zahlenpaare bedeuten nur in der Kapazitätsbox einer LV-Zeile Plätze. Plan und GP können Antritte enthalten.
    const visibleValue = projection.capacityEntries.has(node) ||
      (!blockedTimestamp && completeTimestamp) ||
      ((tag === "button" || tag === "a") && actionValues.has(wholeText.toLowerCase())) ||
      (tag === "th" && projection.page !== "unknown" && (headers.has(wholeText.toLowerCase()) ||
        (projection.page === "course" && capacityHeaders.has(wholeText.toLowerCase()))));
    // Nur den geprüften Textbaum freigeben. Template-Inhalte gehören nicht zum textContent des Elements.
    const visible = !blockedCapacity && (allowText || (visibleValue && onlyInline));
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
    const elements: InspectElement[] = [];
    const courseRows = new Set<InspectElement>();
    const capacityEntries = new Set<InspectElement>();
    const capacityCells = new Set<InspectElement>();
    const registrationElements = new Set<InspectElement>();
    const formOf = new Map<InspectElement, InspectElement>();
    const examForms: InspectElement[] = [];
    interface TableRow { readonly cells: readonly InspectElement[]; readonly header: boolean; readonly row: InspectElement }
    const tableRows = new Map<InspectElement, TableRow[]>();
    let planForm = false;
    let dataTable = false;

    function walk(node: InspectNode, inAction: boolean, currentTable?: InspectElement, inHead = false, currentForm?: InspectElement): void {
      if (!isElement(node)) {
        for (const child of node.childNodes) {
          walk(child, inAction, currentTable, inHead, currentForm);
        }
        return;
      }
      elements.push(node);
      const tag = node.localName;
      const form = tag === "form";
      const table = tag === "table" && hasClass(node, "b3k-data");
      planForm ||= form && node.getAttribute("name") === "ea_stupl";
      dataTable ||= table;
      const ownerForm = form ? node : currentForm;
      if (ownerForm) formOf.set(node, ownerForm);
      if (form && routePattern.exec(node.getAttribute("action") ?? "")?.[2].toUpperCase() === "GP") examForms.push(node);
      const owner = tag === "table" ? node : currentTable;
      const heading = tag === "table" ? false : inHead || tag === "thead";
      if (tag === "table") tableRows.set(node, []);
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
        walk(child, action, owner, heading, ownerForm);
      }
    }

    walk(fragment, false);

    function descendants(node: InspectElement): InspectElement[] {
      return Array.from(node.childNodes).filter(isElement).filter((child) => child.localName !== "table")
        .flatMap((child) => [child, ...descendants(child)]);
    }

    function registerControls(container: InspectElement): boolean {
      const controls = descendants(container).filter((element) => isControl(element.localName));
      const confirmedForms = new Set<InspectElement>();
      for (const element of controls) {
        const type = (element.getAttribute("type") ?? "").toLowerCase();
        const form = formOf.get(element);
        if (form && (element.localName === "button" && (type === "" || type === "submit") ||
          element.localName === "input" && (type === "submit" || type === "image"))) confirmedForms.add(form);
      }
      for (const form of confirmedForms) registrationElements.add(form);
      for (const element of controls) {
        const form = formOf.get(element);
        if (form && confirmedForms.has(form)) registrationElements.add(element);
      }
      return confirmedForms.size > 0;
    }

    for (const form of examForms) registerControls(form);
    function findCapacityEntries(cell: InspectElement): InspectElement[] {
      const entries: InspectElement[] = [];
      for (const child of cell.childNodes) {
        if (child.nodeType === 8 || (child.nodeType === textNode && !normalize(child.textContent ?? ""))) continue;
        if (!isElement(child) || child.localName !== "div" || Array.from(child.childNodes).some(isElement)) return [];
        const value = normalize(child.textContent ?? "");
        if (hasClass(child, "capacity_entry")) {
          const labels = [child.getAttribute("title"), child.getAttribute("aria-label")];
          if (!capacityPattern.test(value) || labels.some((label) => label !== null && !capacityHeaders.has(normalize(label).toLowerCase()))) return [];
          entries.push(child);
        } else if (child.getAttribute("title") !== waitlistCounterTitle || !/^\d{1,4}$/.test(value)) {
          return [];
        }
      }
      return entries;
    }
    for (const [table, rows] of tableRows) {
      const headingRows = rows.filter(({ header }) => header);
      const ambiguous = rows.some(({ cells }) => cells.some((cell) =>
        ["colspan", "rowspan"].some((attribute) => cell.hasAttribute(attribute) && cell.getAttribute(attribute) !== "1")));
      for (const { cells, row, header } of rows) {
        if (header) continue;
        if (!ambiguous) {
          for (const [column, cell] of cells.entries()) {
            if (cell.localName !== "td" || !hasClass(cell, "capacity")) continue;
            if (!headingRows.every((heading) => heading.cells.length === cells.length &&
              capacityHeaders.has(normalize(heading.cells[column]?.textContent ?? "").toLowerCase()))) continue;
            const entries = findCapacityEntries(cell);
            if (!entries.length) continue;
            capacityCells.add(cell);
            for (const entry of entries) capacityEntries.add(entry);
          }
        }
        if (!hasClass(table, "b3k-data")) continue;
        const [id, capacity, action] = ["ver_id", "capacity", "action"].map((name) => cells.find((cell) => hasClass(cell, name)));
        if (!id || !capacity || !action || new Set([id, capacity, action]).size !== 3) continue;
        const anchor = descendants(id).some((element) => {
          const href = element.getAttribute("href") ?? "";
          return element.localName === "a" && href.startsWith("#LV") && anchorPattern.test(href.slice(1));
        });
        if (!anchor || !registerControls(action)) continue;
        courseRows.add(row);
      }
    }
    const studyPlan = planForm && dataTable;
    const page = studyPlan ? "plan" : examForms.length ? "exam" : courseRows.size > 0 ? "course" : "unknown";
    discoverIdentifiers(elements, page, registrationElements);
    const projection = { page, courseRows, registrationElements, capacityEntries, capacityCells } satisfies Projection;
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
