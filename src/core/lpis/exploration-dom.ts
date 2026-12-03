import type { ExplorationPage } from "../../shared/exploration.js";

export interface Inspection {
  readonly html: string | null;
  readonly studyPlan: boolean;
  readonly links: readonly { readonly page: Exclude<ExplorationPage, "plan">; readonly href: string }[];
}

/** Wird als eigenständige Funktion im isolierten Kontext der lokalen App ausgeführt. */
function inspect(html: string): Inspection {
  const template = document.createElement("template");
  template.innerHTML = html;
  const source = template.content;
  const links: Inspection["links"][number][] = [];
  for (const link of source.querySelectorAll("a[href]")) {
    if (link.closest("form, td.action")) {
      continue;
    }
    const href = link.getAttribute("href") ?? "";
    const text = link.textContent?.trim() ?? "";
    if (link.getAttribute("title") === "Lehrveranstaltungsanmeldung") {
      links.push({ page: "course", href });
    } else if (/(?:^|\/)GP(?:\?|$)/.test(href)) {
      links.push({ page: "exam", href });
    } else if (/^nummern?\s*(?:eingabe|eingeben)$/i.test(text)) {
      links.push({ page: "number-entry", href });
    }
  }

  const tags = new Set(["table", "thead", "tbody", "tr", "th", "td", "div", "span", "a", "form", "select", "option", "input", "button", "label", "p"]);
  const classes = new Set(["b3k-data", "b3k_alert_content", "ver_id", "ver_title", "box", "active", "possible", "capacity", "action", "timestamp"]);
  const labels = new Set([
    "Anmelden", "Anmeldung", "Anmeldung nicht möglich", "Angemeldet", "Warteliste", "Wartelisteneintrag",
    "Anzahl Warteliste", "aktuelle Wartelistenposition / Anzahl Wartelisteneinträge", "Lehrveranstaltungsanmeldung",
    "anmelden", "eintragen", "abmelden", "austragen", "Nummerneingabe", "PI", "VUE", "LVP",
  ]);
  const safeText = (value: string): string => {
    const text = value.trim().replace(/\s+/g, " ");
    if (!text || labels.has(text) ||
      /^(?:\d{1,6}(?:\s*\/\s*\d{1,6})?|(?:WS|SS) \d{4}|(?:ab|bis) \d{1,2}\.\d{1,2}\.\d{4} \d{1,2}:\d{2})$/.test(text)) {
      return text;
    }
    return text.includes("/") ? "DEMO-STUDIUM / DEMO-ABSCHNITT" : "DEMO-TEXT";
  };

  function project(node: Node, target: HTMLElement): void {
    if (node.nodeType === 3) {
      // Abstände erhalten, damit benachbarte Beschriftungen getrennt bleiben.
      target.append(safeText(node.textContent ?? "") || " ");
      return;
    }
    if (!(node instanceof Element) || !tags.has(node.localName)) {
      return;
    }
    const tag = node.localName;
    const copy = document.createElement(tag);
    const keptClasses = Array.from(node.classList).filter((value) => classes.has(value) || /^capacity_entry\w{0,12}$/.test(value));
    if (keptClasses.length) {
      copy.className = keptClasses.join(" ");
    }
    const title = node.getAttribute("title");
    if (title) {
      copy.title = safeText(title);
    }
    const id = node.getAttribute("id") ?? "";
    if (tag === "a" && /^S\d{1,6}$/.test(id)) {
      copy.id = id;
    }
    if (tag === "a") {
      const href = node.getAttribute("href") ?? "";
      const local = href.slice(href.lastIndexOf("/") + 1);
      if (/^(?:DLVO|GP)(?:\?(?:(?:ASPP|SPP|GP)=\d{1,6})(?:[;&](?:ASPP|SPP|GP)=\d{1,6})*)?$/.test(local)) {
        copy.setAttribute("href", local);
      }
    }
    if (tag === "td") {
      const padding = /(?:^|;)\s*padding(?:-left)?\s*:\s*(\d{1,3}px)\b/i.exec(node.getAttribute("style") ?? "");
      if (padding) {
        copy.style.paddingLeft = padding[1];
      }
    }
    if (tag === "form" || tag === "select" || tag === "input") {
      const name = node.getAttribute("name");
      if (name) {
        copy.setAttribute("name", /^(?:ea_stupl|seed|(?:LVA|LVDEL|WLADD|WLDEL)\d*_\d{1,6})$/.test(name) ? name : "demo_feld");
      }
    }
    if (tag === "input") {
      const kind = node.getAttribute("type") ?? "text";
      if (/^(?:text|number|hidden|submit|button)$/.test(kind)) {
        copy.setAttribute("type", kind);
      }
      if (kind === "submit" || kind === "button") {
        copy.setAttribute("value", safeText(node.getAttribute("value") ?? ""));
      }
    }
    if (node.hasAttribute("disabled")) {
      copy.setAttribute("disabled", "");
    }
    for (const child of node.childNodes) {
      project(child, copy);
    }
    target.append(copy);
  }

  const studyPlan = !!source.querySelector('form[name="ea_stupl"]') && !!source.querySelector("table.b3k-data");
  const output = document.createElement("section");
  for (const element of source.querySelectorAll("form, table.b3k-data, .b3k_alert_content")) {
    if (element.parentElement?.closest("form, table.b3k-data, .b3k_alert_content")) {
      continue;
    }
    project(element, output);
  }
  return {
    studyPlan,
    links,
    html: output.childElementCount > 0
      ? `<!doctype html><html lang="de"><head><meta charset="utf-8"></head><body>${output.innerHTML}</body></html>`
      : null,
  };
}

export function inspectionScript(html: string): string {
  return `(${inspect.toString()})(${JSON.stringify(html)})`;
}
