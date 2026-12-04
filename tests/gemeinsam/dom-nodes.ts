import type { InspectElement, InspectNode } from "../../src/core/lpis/exploration-projection.js";

/** Handgeschriebene Knoten mit der minimalen DOM-Sicht des Kerns (kein jsdom, D-024). */
export interface FakeElement extends InspectElement {
  /** Wie `NamedNodeMap` im echten DOM: alle Attribute als `{name, value}` (Erhebung über alle Attribute, K1.1). */
  readonly attributes: readonly { readonly name: string; readonly value: string }[];
  readonly clicks: number;
  click(): void;
}

export function el(localName: string, attributes: Record<string, string> = {}, children: InspectNode[] = []): FakeElement {
  let clicks = 0;
  return {
    nodeType: 1,
    localName,
    childNodes: children,
    get textContent() {
      return children.map((child) => child.textContent ?? "").join("");
    },
    get clicks() {
      return clicks;
    },
    click() {
      clicks += 1;
    },
    attributes: Object.entries(attributes).map(([name, value]) => ({ name, value })),
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttributeNames: () => Object.keys(attributes),
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => name in attributes,
  };
}

export const text = (value: string): InspectNode => ({ nodeType: 3, textContent: value, childNodes: [] });
export const root = (...children: InspectNode[]): InspectNode => ({ nodeType: 9, textContent: null, childNodes: children });
