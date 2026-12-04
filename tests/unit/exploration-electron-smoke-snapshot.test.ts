import { describe, expect, test } from "vitest";
import { createInspector, type InspectElement, type InspectNode } from "../../src/core/lpis/exploration-projection.js";

/**
 * LB-CI4 (Schritt 2a): Nachbau des Snapshots aus tests/e2e/electron-smoke.spec.ts:41–52 ohne Electron.
 * Die Knoten entsprechen dem, was `template.innerHTML` in Chromium aus dem Spec-HTML erzeugt (inertes Template,
 * Skript nicht ausgeführt). Prüft die Inhaltsmarker. Die Strukturnamen `onsubmit` und `script` bleiben nach D-065
 * absichtlich erhalten; spec:52 prüft seit D-083 dieselben drei Erwartungen wie dieser Test.
 */
function el(localName: string, attributes: Record<string, string> = {}, children: InspectNode[] = []): InspectElement {
  return {
    nodeType: 1,
    localName,
    childNodes: children,
    get textContent() {
      return children.map((child) => child.textContent ?? "").join("");
    },
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttributeNames: () => Object.keys(attributes),
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => name in attributes,
  };
}
const text = (value: string): InspectNode => ({ nodeType: 3, textContent: value, childNodes: [] });

const smokeFragment = (): InspectNode => ({
  nodeType: 11,
  textContent: null,
  childNodes: [
    text("\n      "),
    el("form", { name: "ea_stupl", onsubmit: "document.title='invalid'" }, [
      text("\n        "), el("input", { type: "hidden", name: "seed", value: "TEST-SECRET" }), text("\n      "),
    ]),
    text("\n      "),
    el("table", { class: "b3k-data" }, [el("tbody", {}, [el("tr", {}, [el("td", {}, [text("Beispiel Person")])])])]),
    text("\n      "),
    el("script", {}, [text("document.title = 'invalid'")]),
  ],
});

describe("Electron-Smoke-Snapshot ohne Electron (LB-CI4)", () => {
  test("Studienplan erkannt, Inhalte aus Feld, Zelle, Handler und Skript maskiert", () => {
    const snapshot = createInspector().inspectFragment(smokeFragment());
    expect(snapshot.studyPlan).toBe(true);
    expect(snapshot.html).toContain('class="b3k-data"');
    // Strukturnamen erlaubt nach D-065 B2, Inhalte nie (D-083).
    expect(snapshot.html).not.toMatch(/TEST-SECRET|Beispiel Person|document\.title|invalid/);
    expect(snapshot.html).toContain('onsubmit="⟨');
    expect(snapshot.html).toContain('<script>⟨');
  });
});
