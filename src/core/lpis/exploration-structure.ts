import type { ExplorationPage } from "../../shared/exploration.js";
import {
  limits, vocabulary,
  type FormStructure, type LabelClass, type Limits, type PageStructure, type PrefixClass, type RowStructure,
  type SubmitStructure, type Vocabulary,
} from "../../shared/exploration-schema.js";
import type { InspectElement, InspectNode } from "./exploration-projection.js";

/** Nur für den Rundgang (A3): verlässt den Rundgang nie, wird nie gespeichert oder an den Renderer gesendet. */
export interface StructureNavigation {
  readonly studyPlan: boolean;
  readonly links: readonly { readonly page: Exclude<ExplorationPage, "plan">; readonly href: string }[];
  readonly alertTexts: readonly string[];
}

/** Ungeprüfte Struktur ohne `page` und `alerts`; main ergänzt beide und prüft mit `parseStructure`. */
export type CollectedStructure = Omit<PageStructure, "page" | "alerts" | "alertsTruncated">;

export interface CollectedPage {
  readonly navigation: StructureNavigation;
  readonly structure: CollectedStructure;
}

/**
 * Erfassung der Seitenstruktur für den Erkundungsexport (D-093, LB-33). Liest nur, ruft keine auslösende Methode auf
 * und kopiert nie Text, Attributwerte, Namen oder Hosts in `structure`, nur Enum-Werte, Ja/Nein und gesättigte
 * Zählungen (A1). Vokabular und Grenzen kommen als Parameter aus `exploration-schema.ts` (A4).
 *
 * Wird per `toString()` in die Seite gereicht (siehe `structureScript`) und darf deshalb nichts außerhalb ihres
 * eigenen Rumpfs verwenden – keine Importe zur Laufzeit, keine Modulkonstanten.
 */
export function createStructureCollector(vocab: Vocabulary, limit: Limits): { collect(fragment: InspectNode): CollectedPage } {
  type Header = Vocabulary["headers"][number];
  type Route = Vocabulary["routes"][number];
  const textNode = 3;
  const isElement = (node: InspectNode): node is InspectElement => node.nodeType === 1;
  const hasClass = (element: InspectElement, name: string) => Array.from(element.classList).includes(name);
  const normalize = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
  const cap = (value: number, max: number) => Math.min(value, max);
  const tag = (element: InspectElement) => element.localName.toLowerCase();
  // Inhalte dieser Elemente sind nie Seitentext (D-083: script wird nicht gelesen).
  const opaqueTags = new Set(["script", "style", "template", "noscript"]);
  // DOM-Regeln (P-004): LPIS-Kopftexte → Kopfklasse aus dem Schema.
  const headerNames: Readonly<Record<string, Header>> = {
    "lv-nr.": "lv-nr", typ: "typ", titel: "titel", termin: "termin", "plätze": "plaetze", "kapazität": "kapazitaet",
    "freie plätze / gesamt": "freie-plaetze-gesamt", status: "status", antritte: "antritte",
    antrittsversuche: "antrittsversuche", ergebnis: "ergebnis", note: "note", datum: "datum", "prüfung": "pruefung",
  };
  const capacityHeaders = new Set(["plätze", "kapazität", "freie plätze / gesamt"]);
  const waitlistCounterTitle = "Anzahl Warteliste";
  const routeNames: Readonly<Record<string, Route>> = { dlvo: "DLVO", gp: "GP", nummerneingabe: "Nummerneingabe" };
  const routePattern = /^(?:(?:https?:\/\/[^/?#\\]+)?\/kdcs\/[^/?#\\]+\/[^/?#\\]+\/|\/)?(DLVO|GP|Nummerneingabe)(?:[?#]|$)/i;
  const anchorPattern = /^#?LV\d{1,12}$/;
  const capacityPattern = /^\d{1,4} \/ \d{1,4}$/;
  const timestampExact = /^(ab|bis) \d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/;
  const timestampSeconds = /^(?:ab|bis) \d{2}\.\d{2}\.\d{4} \d{2}:\d{2}[:.,]\d/;
  const timestampLike = /^(?:ab|bis)\s+\d/i;
  const interactiveTags = new Set(["a", "button", "input", "select", "textarea", "label", "summary"]);
  const interactiveAttributes = ["onclick", "role", "tabindex", "contenteditable"];
  const labelWords = new Set<string>(vocab.labels.filter((label) => label !== "other" && label !== "empty"));
  const signaturePrefixes = new Set<string>(vocab.signaturePrefixes);

  /** Sichtbarer Text ohne script/style/template/noscript; Testknoten dürfen textContent der Elemente leer lassen. */
  function textOf(node: InspectNode): string {
    if (node.nodeType === textNode) return node.textContent ?? "";
    if (isElement(node) && opaqueTags.has(tag(node))) return "";
    return Array.from(node.childNodes, textOf).join("");
  }

  function labelClass(value: string | null): LabelClass {
    const normalized = normalize(value ?? "").toLowerCase();
    if (!normalized) return "empty";
    return labelWords.has(normalized) ? normalized as LabelClass : "other";
  }

  /** N2: Trifft der Rohwert die Allowlist zeichengenau oder erst normalisiert? Exportiert wird nur das Enum. */
  function labelMatch(value: string | null): Vocabulary["labelMatches"][number] {
    if (value === null || labelClass(value) === "other" || labelClass(value) === "empty") return "none";
    return labelWords.has(value) ? "exact" : "normalized";
  }

  function linkPage(link: InspectElement, href: string): Exclude<ExplorationPage, "plan"> | null {
    const text = textOf(link).trim();
    if (link.getAttribute("title") === "Lehrveranstaltungsanmeldung") return "course";
    if (/(?:^|\/)GP(?:\?|$)/.test(href)) return "exam";
    if (/^nummern?\s*(?:eingabe|eingeben)$/i.test(text)) return "number-entry";
    return null;
  }

  const isSubmit = (element: InspectElement) => {
    const type = (element.getAttribute("type") ?? "").toLowerCase();
    return (tag(element) === "button" && (type === "" || type === "submit")) ||
      (tag(element) === "input" && (type === "submit" || type === "image"));
  };

  function collect(fragment: InspectNode): CollectedPage {
    const elements: InspectElement[] = [];
    const formOf = new Map<InspectElement, InspectElement>();
    const links: StructureNavigation["links"][number][] = [];
    const alertTexts: string[] = [];
    const headers = new Set<Header>();
    let otherHeaders = 0;
    let planForm = false;
    let dataTable = false;
    let metaRefresh = false;

    function walk(node: InspectNode, inAction: boolean, form?: InspectElement): void {
      if (!isElement(node)) {
        for (const child of node.childNodes) walk(child, inAction, form);
        return;
      }
      const name = tag(node);
      elements.push(node);
      if (form) formOf.set(node, form);
      const isForm = name === "form";
      planForm ||= isForm && node.getAttribute("name") === "ea_stupl";
      dataTable ||= name === "table" && hasClass(node, "b3k-data");
      metaRefresh ||= name === "meta" && (node.getAttribute("http-equiv") ?? "").trim().toLowerCase() === "refresh";
      if (name === "th") {
        const header = headerNames[normalize(textOf(node)).toLowerCase()];
        if (header) headers.add(header);
        else otherHeaders++;
      }
      if (hasClass(node, "b3k_alert_content")) {
        const alert = textOf(node).trim();
        // Eine Meldung über der Grenze zeigt main als alertsTruncated an (A1).
        if (alert && alertTexts.length <= limit.alerts) alertTexts.push(alert);
      }
      const action = inAction || isForm || (name === "td" && hasClass(node, "action"));
      if (name === "a" && node.hasAttribute("href") && !action) {
        const href = node.getAttribute("href") ?? "";
        const page = linkPage(node, href);
        if (page) links.push({ page, href });
      }
      if (opaqueTags.has(name)) return;
      for (const child of node.childNodes) walk(child, action, isForm ? node : form);
    }
    walk(fragment, false);

    function descendants(node: InspectElement): InspectElement[] {
      return Array.from(node.childNodes).filter(isElement).filter((child) => tag(child) !== "table")
        .flatMap((child) => [child, ...descendants(child)]);
    }
    const cellsOf = (row: InspectElement) => Array.from(row.childNodes).filter(isElement)
      .filter((child) => tag(child) === "td" || tag(child) === "th");
    const cellWith = (row: InspectElement, name: string) => cellsOf(row).find((cell) => tag(cell) === "td" && hasClass(cell, name));

    // ---------- Formulare ----------
    function prefixOf(form: InspectElement): FormStructure["prefix"] {
      const name = form.getAttribute("name") ?? "";
      const id = form.getAttribute("id") ?? "";
      const source = name ? "name" : id ? "id" : "none";
      const value = name || id;
      if (!value) return { source: "none", class: "none" };
      const split = /^([^_\-.:]*)([_\-.:])([\s\S]*)$/u.exec(value);
      const trailing = split ? null : /^([\s\S]*?)(\d+)$/u.exec(value);
      const prefix = split ? split[1] : trailing ? trailing[1] : value;
      const rest = split ? split[3] : trailing ? trailing[2] : "";
      if (!prefix) return { source, class: "none" };
      const known = prefix.toUpperCase();
      if (signaturePrefixes.has(known) && /^[a-z]+$/i.test(prefix) && (!split || split[2] === "_")) {
        return { source, class: known as PrefixClass };
      }
      const characters = Array.from(prefix);
      const classes = vocab.charClasses.filter((kind) => characters.some((character) => {
        if (kind === "upper") return /^[A-Z]$/.test(character);
        if (kind === "lower") return /^[a-z]$/.test(character);
        if (kind === "digit") return /^[0-9]$/.test(character);
        if (kind === "otherAscii") return /^[\x00-\x7f]$/.test(character) && !/^[A-Za-z0-9]$/.test(character);
        return !/^[\x00-\x7f]$/.test(character);
      }));
      const submit = descendants(form).find(isSubmit);
      return {
        source,
        class: "other",
        other: {
          length: cap(characters.length, limit.prefixLength),
          classes,
          separator: split ? (split[2] === "_" ? "underscore" : "other") : "none",
          suffix: !rest ? "none" : /^\d+$/.test(rest) ? "digits" : "other",
          submitLabel: submit ? labelClass(tag(submit) === "input" ? submit.getAttribute("value") : textOf(submit)) : "empty",
        },
      };
    }

    function routeOf(value: string | null): Route {
      if (value === null || value.trim() === "") return "none";
      const match = routePattern.exec(value.trim());
      return match ? routeNames[match[1].toLowerCase()] ?? "other" : "other";
    }

    /** V2: Endziffern von name bzw. id gegen die LV der Zeile, in der Seite verglichen; nur das Enum verlässt sie. */
    function numberMatch(form: InspectElement, rowLv: string | null): Vocabulary["numberMatches"][number] {
      if (rowLv === null) return "no-row-lv";
      const digits = /(\d+)$/.exec(form.getAttribute("name") || form.getAttribute("id") || "")?.[1];
      if (digits === undefined) return "no-digits";
      return digits.replace(/^0+(?=\d)/, "") === rowLv ? "row-lv" : "other-digits";
    }

    function formStructure(form: InspectElement, placement: FormStructure["placement"], rowLv: string | null = null): FormStructure {
      const inside = descendants(form);
      const method = (form.getAttribute("method") ?? "").trim().toLowerCase();
      return {
        placement,
        prefix: prefixOf(form),
        numberMatch: numberMatch(form, rowLv),
        method: method === "" ? "none" : method === "get" || method === "post" ? method : "other",
        actionRoute: routeOf(form.getAttribute("action")),
        submits: cap(inside.filter(isSubmit).length, limit.small),
        hiddenInputs: cap(inside.filter((element) => tag(element) === "input" &&
          (element.getAttribute("type") ?? "").toLowerCase() === "hidden").length, limit.small),
        seedInput: inside.some((element) => tag(element) === "input" && element.getAttribute("name") === "seed"),
      };
    }

    // ---------- Absende-Elemente ----------
    function submitStructure(element: InspectElement): SubmitStructure {
      const name = tag(element);
      const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
      const fromValue = name === "input";
      const raw = fromValue ? element.getAttribute("value") : textOf(element);
      const label = labelClass(raw);
      const form = formOf.get(element);
      return {
        tag: name === "button" || name === "input" || name === "a" ? name : "other",
        type: !element.hasAttribute("type") ? "none" : type === "submit" || type === "button" || type === "image" || type === "reset" ? type : "other",
        label,
        labelSource: label === "empty" ? "none" : fromValue ? "value" : "text",
        labelMatch: labelMatch(raw),
        ariaLabel: element.hasAttribute("aria-label") ? labelClass(element.getAttribute("aria-label")) : "absent",
        ariaLabelMatch: labelMatch(element.getAttribute("aria-label")),
        // V1: nur ob das Attribut vorhanden ist; sein Inhalt wird nie gelesen.
        onclick: element.hasAttribute("onclick"),
        disabled: element.hasAttribute("disabled"),
        inForm: form !== undefined,
        formPrefix: form ? prefixOf(form).class : "none",
      };
    }

    const isActionLink = (element: InspectElement) => tag(element) === "a" && labelWords.has(normalize(textOf(element)).toLowerCase());
    const isSubmitCandidate = (element: InspectElement) => {
      const name = tag(element);
      const type = (element.getAttribute("type") ?? "").toLowerCase();
      return name === "button" || (name === "input" && ["submit", "button", "image", "reset"].includes(type)) || isActionLink(element);
    };

    // ---------- Aktionszelle: Tokens in passivem Text (wie observe() in exploration-dom.ts) ----------
    function actionCellTokens(row: InspectElement): RowStructure["actionCellTokens"][number][] {
      const tokens: RowStructure["actionCellTokens"][number][] = [];
      for (const cell of cellsOf(row).filter((candidate) => tag(candidate) === "td" && hasClass(candidate, "action"))) {
        const texts = new Map<InspectNode, { element: "text" | "span"; text: string }>();
        const visit = (node: InspectNode, interactive: boolean, span: InspectElement | null) => {
          for (const child of node.childNodes) {
            if (child.nodeType === textNode) {
              if (interactive) continue;
              const key = span ?? child;
              const entry = texts.get(key) ?? { element: span ? "span" as const : "text" as const, text: "" };
              entry.text += child.textContent ?? "";
              texts.set(key, entry);
            } else if (isElement(child) && !opaqueTags.has(tag(child)) && tag(child) !== "table") {
              const nowInteractive = interactive || interactiveTags.has(tag(child)) ||
                interactiveAttributes.some((name) => child.hasAttribute(name));
              visit(child, nowInteractive, tag(child) === "span" ? child : span);
            }
          }
        };
        visit(cell, false, null);
        for (const { element, text } of texts.values()) {
          const compact = text.normalize("NFKC").toLowerCase().replace(/\s/gu, "");
          for (const token of vocab.actionTokens) {
            if (compact.includes(token)) tokens.push({ token, element });
          }
        }
      }
      return tokens;
    }

    // ---------- Zeilen ----------
    const rowForms = new Set<InspectElement>();

    function lvReferences(row: InspectElement, cells: readonly InspectElement[], lv: string | null) {
      const places = new Set<Vocabulary["lvPlaces"][number]>();
      let references = 0;
      if (!lv) return { references, places: [] as Vocabulary["lvPlaces"][number][] };
      const number = new RegExp(`(?<!\\d)0*${lv}(?!\\d)`, "u");
      const hit = (place: Vocabulary["lvPlaces"][number], value: string | null) => {
        if (value !== null && number.test(value)) {
          references++;
          places.add(place);
        }
      };
      const idCell = cells.find((cell) => hasClass(cell, "ver_id"));
      if (idCell) hit("ver-id-text", textOf(idCell));
      const scope = [...(formOf.get(row) ? [formOf.get(row) as InspectElement] : []), ...descendants(row)];
      for (const element of scope) {
        const name = tag(element);
        if (name === "a") {
          const href = element.getAttribute("href");
          if (href?.startsWith("#")) hit("anchor", href);
          else hit("href", href);
        } else if (name === "form") {
          hit("form-name", element.getAttribute("name"));
          hit("form-id", element.getAttribute("id"));
          hit("form-action", element.getAttribute("action"));
        } else if (name === "button" || name === "input") {
          hit("control-name", element.getAttribute("name"));
          hit("control-value", element.getAttribute("value"));
          hit("control-id", element.getAttribute("id"));
        }
      }
      return { references: cap(references, limit.small), places: vocab.lvPlaces.filter((place) => places.has(place)) };
    }

    function capacityOf(row: InspectElement): RowStructure["capacity"] {
      const cell = cellWith(row, "capacity");
      if (!cell) return { cell: false, entry: false, entries: 0, counterFormat: false, waitlistCounter: false, cellLabel: "none", extraContent: false };
      const labels = [cell.getAttribute("aria-label"), cell.getAttribute("title")].filter((label): label is string => label !== null);
      let entries = 0;
      let counterFormat = true;
      let waitlistCounter = false;
      let extraContent = false;
      for (const child of cell.childNodes) {
        if (child.nodeType === 8 || (child.nodeType === textNode && !normalize(child.textContent ?? ""))) continue;
        if (!isElement(child) || tag(child) !== "div" || Array.from(child.childNodes).some(isElement)) {
          extraContent = true;
          continue;
        }
        const raw = textOf(child).trim();
        if (hasClass(child, "capacity_entry")) {
          entries++;
          counterFormat &&= capacityPattern.test(raw);
          const entryLabels = [child.getAttribute("title"), child.getAttribute("aria-label")];
          if (entryLabels.some((label) => label !== null && !capacityHeaders.has(normalize(label).toLowerCase()))) extraContent = true;
        } else if (child.getAttribute("title") === waitlistCounterTitle && /^\d{1,4}$/.test(raw)) {
          waitlistCounter = true;
        } else {
          extraContent = true;
        }
      }
      return {
        cell: true,
        entry: entries > 0,
        entries: cap(entries, limit.small),
        counterFormat: entries > 0 && counterFormat,
        waitlistCounter,
        cellLabel: labels.length === 0 ? "none" : labels.every((label) => capacityHeaders.has(normalize(label).toLowerCase())) ? "capacity" : "other",
        extraContent,
      };
    }

    function timestampOf(row: InspectElement): RowStructure["timestamp"] {
      const inside = descendants(row).filter((element) => !opaqueTags.has(tag(element)));
      const stamp = inside.find((element) => hasClass(element, "timestamp")) ??
        inside.find((element) => timestampLike.test(normalize(textOf(element))) &&
          Array.from(element.childNodes).every((child) => !isElement(child)));
      if (!stamp) return { present: false, format: "absent" };
      const value = normalize(textOf(stamp));
      const exact = timestampExact.exec(value);
      return {
        present: true,
        format: exact ? (exact[1] === "ab" ? "ab-exact" : "bis-exact") : timestampSeconds.test(value) ? "with-seconds" : "other",
      };
    }

    function rowStructure(row: InspectElement, index: number, kind: RowStructure["kind"]): RowStructure {
      const cells = kind === "course-row" ? cellsOf(row) : [];
      const inside = kind === "course-row" ? descendants(row) : [row, ...descendants(row)];
      const idCell = cells.find((cell) => tag(cell) === "td" && hasClass(cell, "ver_id"));
      const idText = idCell ? normalize(textOf(idCell)) : "";
      const fourDigits = /(?<!\d)(\d{4})(?!\d)/.exec(idText)?.[1] ?? null;
      const anyDigits = /\d+/.exec(idText)?.[0] ?? null;
      const anchor = idCell ? descendants(idCell).some((element) => tag(element) === "a" && anchorPattern.test(element.getAttribute("href") ?? "")) : false;
      const anchorNumber = idCell ? descendants(idCell).map((element) => /^#LV(\d{1,12})$/.exec(element.getAttribute("href") ?? "")?.[1])
        .find((value) => value !== undefined) ?? null : null;
      const lv = (fourDigits ?? anyDigits ?? anchorNumber)?.replace(/^0+(?=\d)/, "") ?? null;

      const forms: FormStructure[] = [];
      const wrapping = kind === "course-row" ? formOf.get(row) : row;
      const rowLv = kind === "course-row" ? lv : null;
      if (wrapping) forms.push(formStructure(wrapping, kind === "course-row" ? "wraps-row" : "inside-row", rowLv));
      for (const element of inside) {
        if (tag(element) === "form" && element !== wrapping) forms.push(formStructure(element, "inside-row", rowLv));
      }
      for (const element of [wrapping, ...inside]) if (element && tag(element) === "form") rowForms.add(element);
      const submitElements = inside.filter(isSubmitCandidate);
      const captured = new Set(submitElements.slice(0, limit.submitsPerRow));
      const scripted = (kind === "course-row" ? [row, ...inside] : inside).filter((element) => !captured.has(element) && !opaqueTags.has(tag(element)));
      const withOnclick = scripted.filter((element) => element.hasAttribute("onclick"));
      const roleButtons = scripted.filter((element) => (element.getAttribute("role") ?? "").trim().toLowerCase() === "button");
      const scriptedLabels = new Set([...withOnclick, ...roleButtons].map((element) =>
        labelClass(tag(element) === "input" ? element.getAttribute("value") : textOf(element))));
      const tokens = kind === "course-row" ? actionCellTokens(row) : [];
      const references = kind === "course-row" ? lvReferences(row, cells, lv) : { references: 0, places: [] };
      return {
        index: cap(index, limit.count),
        kind,
        lvId: {
          anchor,
          shape: fourDigits ? "4d" : anyDigits ? "other-digits" : "missing",
          references: references.references,
          places: references.places,
        },
        capacity: capacityOf(row),
        timestamp: timestampOf(row),
        forms: forms.slice(0, limit.formsPerRow),
        formsTruncated: forms.length > limit.formsPerRow,
        submits: submitElements.slice(0, limit.submitsPerRow).map(submitStructure),
        submitsTruncated: submitElements.length > limit.submitsPerRow,
        linkAction: inside.some(isActionLink) && !inside.some(isSubmit),
        scriptedControls: {
          onclick: cap(withOnclick.length, limit.small),
          roleButton: cap(roleButtons.length, limit.small),
          labels: vocab.labels.filter((label) => scriptedLabels.has(label)).slice(0, limit.scriptedLabels),
        },
        actionCellTokens: tokens.slice(0, limit.actionCellTokens),
        actionCellTokensTruncated: tokens.length > limit.actionCellTokens,
      };
    }

    const rows: RowStructure[] = [];
    let candidateRows = 0;
    let courseRows = 0;
    for (const table of elements.filter((element) => tag(element) === "table" && hasClass(element, "b3k-data"))) {
      const tableRows = [table, ...descendants(table)].filter((element) => tag(element) === "tr");
      for (const [position, row] of tableRows.entries()) {
        const cells = cellsOf(row);
        if (cells.some((cell) => tag(cell) === "th")) continue;
        const id = cellWith(row, "ver_id");
        if (!id) continue;
        candidateRows++;
        const capacity = cellWith(row, "capacity");
        const action = cellWith(row, "action");
        const anchor = descendants(id).some((element) => tag(element) === "a" && anchorPattern.test(element.getAttribute("href") ?? ""));
        const confirmed = capacity && action && anchor &&
          descendants(action).some((element) => isSubmit(element) && formOf.has(element));
        if (confirmed) courseRows++;
        if (rows.length < limit.rows) rows.push(rowStructure(row, position + 1, "course-row"));
      }
    }
    const examForms = elements.filter((element) => tag(element) === "form" && routeOf(element.getAttribute("action")) === "GP");
    for (const [position, form] of examForms.entries()) {
      candidateRows++;
      if (rows.length < limit.rows) rows.push(rowStructure(form, position + 1, "exam-form"));
    }
    const outside = elements.filter((element) => tag(element) === "form" && !rowForms.has(element));
    const studyPlan = planForm && dataTable;
    const detected = studyPlan ? "plan" : examForms.length ? "exam" : courseRows > 0 ? "course" : "unknown";
    const countOf = (match: (element: InspectElement) => boolean) => cap(elements.filter(match).length, limit.count);

    return {
      navigation: { studyPlan, links, alertTexts },
      structure: {
        detected,
        counts: {
          tables: countOf((element) => tag(element) === "table"),
          dataTables: countOf((element) => tag(element) === "table" && hasClass(element, "b3k-data")),
          rows: countOf((element) => tag(element) === "tr"),
          courseRows: cap(courseRows, limit.count),
          forms: countOf((element) => tag(element) === "form"),
          submitElements: countOf(isSubmit),
          links: countOf((element) => tag(element) === "a" && element.hasAttribute("href")),
          scripts: countOf((element) => tag(element) === "script"),
          iframes: countOf((element) => tag(element) === "iframe"),
        },
        linksTo: {
          course: cap(links.filter((link) => link.page === "course").length, limit.count),
          exam: cap(links.filter((link) => link.page === "exam").length, limit.count),
          numberEntry: cap(links.filter((link) => link.page === "number-entry").length, limit.count),
        },
        headers: vocab.headers.filter((header) => headers.has(header)),
        otherHeaders: cap(otherHeaders, limit.count),
        metaRefresh,
        busyIndicator: /bitte warten/i.test(textOf(fragment)),
        rows,
        rowsTruncated: candidateRows > rows.length,
        outsideForms: outside.slice(0, limit.outsideForms).map((form) => formStructure(form, "outside")),
        outsideFormsTruncated: outside.length > limit.outsideForms,
      },
    };
  }

  return { collect };
}

function collectHtml(html: string, collector: typeof createStructureCollector, vocab: Vocabulary, limit: Limits): CollectedPage {
  // Inertes Template des lokalen App-Fensters (D-024): kein Skript läuft, nichts wird geladen.
  const template = document.createElement("template");
  template.innerHTML = html;
  return collector(vocab, limit).collect(template.content);
}

/** In-Page-Skript für `executeJavaScriptInIsolatedWorld`: liefert `CollectedPage`. */
export function structureScript(html: string): string {
  return `(${collectHtml.toString()})(${JSON.stringify(html)}, ${createStructureCollector.toString()}, ` +
    `${JSON.stringify(vocabulary)}, ${JSON.stringify(limits)})`;
}
