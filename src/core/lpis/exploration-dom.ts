import { createInspector, type Inspection } from "./exploration-projection.js";
import type { ActionCellToken } from "../../shared/exploration.js";

export type { Inspection } from "./exploration-projection.js";

/**
 * Dünne In-Page-Hülle (D-024): parst fremdes HTML in ein inertes `<template>` des lokalen App-Fensters
 * und übergibt den Inhalt der reinen Projektion. Läuft per `toString()` im isolierten Kontext.
 */
export interface InspectionWithObservations extends Inspection {
  readonly alerts: readonly string[];
  readonly actionCells: readonly (readonly ActionCellToken[])[];
}

function observe(fragment: DocumentFragment): Pick<InspectionWithObservations, "alerts" | "actionCells"> {
  const alerts = Array.from(fragment.querySelectorAll(".b3k_alert_content"), (element) => element.textContent?.trim() ?? "").filter(Boolean);
  const interactive = "a, button, input, select, textarea, label, summary, [onclick], [role], [tabindex], [contenteditable]";
  const actionCells = Array.from(fragment.querySelectorAll("td.action"), (cell) => {
    const matches: ActionCellToken[] = [];
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    const textByElement = new Map<Node, string>();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest("td.action") !== cell || parent.closest(interactive)) continue;
      const span = parent.closest("span");
      const element = span && cell.contains(span) ? span : node;
      textByElement.set(element, (textByElement.get(element) ?? "") + (node.textContent ?? ""));
    }
    for (const [node, raw] of textByElement) {
      const text = raw.normalize("NFKC").toLowerCase().replace(/\s/gu, "");
      for (const token of ["abmeld", "austrag", "wldel"] as const) {
        if (text.includes(token)) {
          const element = node.nodeType === 1 ? "span" : "text";
          matches.push({ element, token });
        }
      }
    }
    return matches;
  });
  return { alerts, actionCells };
}

function inspect(html: string, inspector: typeof createInspector, observations?: typeof observe): Inspection {
  const template = document.createElement("template");
  template.innerHTML = html;
  const projection = inspector().inspectFragment(template.content);
  return observations ? { ...projection, ...observations(template.content) } as InspectionWithObservations : projection;
}

export function inspectionScript(html: string): string {
  return `(${inspect.toString()})(${JSON.stringify(html)}, ${createInspector.toString()})`;
}

export function inspectionWithObservationsScript(html: string): string {
  return `(${inspect.toString()})(${JSON.stringify(html)}, ${createInspector.toString()}, ${observe.toString()})`;
}
