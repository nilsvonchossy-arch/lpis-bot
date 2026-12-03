import { createInspector, type Inspection } from "./exploration-projection.js";

export type { Inspection } from "./exploration-projection.js";

/**
 * Dünne In-Page-Hülle (D-024): parst fremdes HTML in ein inertes `<template>` des lokalen App-Fensters
 * und übergibt den Inhalt der reinen Projektion. Läuft per `toString()` im isolierten Kontext.
 */
function inspect(html: string, inspector: typeof createInspector): Inspection {
  const template = document.createElement("template");
  template.innerHTML = html;
  return inspector().inspectFragment(template.content);
}

export function inspectionScript(html: string): string {
  return `(${inspect.toString()})(${JSON.stringify(html)}, ${createInspector.toString()})`;
}
