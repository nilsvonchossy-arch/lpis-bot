import type { InspectElement, InspectNode } from "../core/lpis/exploration-projection.js";

/** Nur Daten über die Prozessgrenze, keine DOM-Handles, Formularwerte oder ausführbaren Attribute. */
type Part = string | { tag: string; attributes: [string, string][]; children: Part[] };

/** Läuft in der isolierten Welt des leeren Dokuments. Das Template wird nie eingehängt. */
function collect(html: string): Part[] {
  const template = document.createElement("template");
  template.innerHTML = html;
  const fields = ["class", "id", "name", "style", "title", "href", "type", "role", "selected", "multiple", "download", "onclick"];
  function children(parent: InspectNode): Part[] {
    const parts: Part[] = [];
    for (const child of parent.childNodes) {
      if (child.nodeType === 3) parts.push(child.textContent ?? "");
      if (child.nodeType !== 1) continue;
      const element = child as InspectElement;
      const attributes: [string, string][] = [];
      for (const field of fields) {
        const value = element.getAttribute(field);
        if (value === null || (field === "name" && value !== "ea_stupl")) continue;
        attributes.push([field, field === "onclick" ? "" : value]);
      }
      parts.push({ tag: element.localName, attributes, children: children(element) });
    }
    return parts;
  }
  return children(template.content);
}

export const snapshotScript = (html: string) => `(${collect.toString()})(${JSON.stringify(html)})`;

export function planSnapshot(parts: readonly Part[]): InspectNode {
  function node(part: Part): InspectNode {
    if (typeof part === "string") return { nodeType: 3, childNodes: [], textContent: part };
    const attrs = new Map(part.attributes);
    const childNodes = part.children.map(node);
    const element: InspectElement = {
      nodeType: 1, localName: part.tag, childNodes,
      textContent: childNodes.map((child) => child.textContent).join(""),
      classList: (attrs.get("class") ?? "").split(/\s+/).filter(Boolean),
      getAttributeNames: () => [...attrs.keys()],
      getAttribute: (name) => attrs.get(name) ?? null,
      hasAttribute: (name) => attrs.has(name),
    };
    return element;
  }
  return { nodeType: 9, childNodes: parts.map(node), textContent: null };
}
