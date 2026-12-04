import type { InspectElement, InspectNode } from "../../src/core/lpis/exploration-projection.js";

/**
 * Minimaler HTML-Parser für Tests gegen den synthetischen Fake-LPIS (kein jsdom, D-024). Erzeugt Knoten mit genau
 * der DOM-Sicht, die `createCourseReader` braucht, plus Elternzeiger und Klickzähler für den Test-Adapter.
 */
export interface TreeElement extends InspectElement {
  readonly parent: TreeElement | null;
  readonly attributes: Readonly<Record<string, string>>;
  clicked: boolean;
  click(): void;
}

const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const rawTextTags = new Set(["script", "style", "textarea", "title"]);
const named: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

function decode(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1]?.toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return named[entity.toLowerCase()] ?? match;
  });
}

function textNode(value: string): InspectNode {
  return { nodeType: 3, textContent: value, childNodes: [] };
}

function element(localName: string, attributes: Record<string, string>, parent: TreeElement | null): TreeElement & { childNodes: InspectNode[] } {
  const childNodes: InspectNode[] = [];
  const node: TreeElement & { childNodes: InspectNode[] } = {
    nodeType: 1,
    localName,
    parent,
    attributes,
    childNodes,
    clicked: false,
    get textContent(): string {
      return childNodes.map((child) => child.textContent ?? "").join("");
    },
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttributeNames: () => Object.keys(attributes),
    getAttribute: (name) => (Object.hasOwn(attributes, name) ? attributes[name] ?? null : null),
    hasAttribute: (name) => Object.hasOwn(attributes, name),
    click() {
      node.clicked = true;
    },
  };
  return node;
}

/** Parst ein Dokument; Wurzel mit `textContent: null` wie `document`. */
export function parseHtml(html: string): InspectNode & { childNodes: InspectNode[] } {
  const root = { nodeType: 9, textContent: null, childNodes: [] as InspectNode[] };
  const stack: (TreeElement & { childNodes: InspectNode[] })[] = [];
  const append = (node: InspectNode) => (stack.at(-1)?.childNodes ?? root.childNodes).push(node);
  const tag = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-z][\w-]*)\s*>|<([a-z][\w-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/gi;
  let position = 0;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    if (match.index > position) {
      append(textNode(decode(html.slice(position, match.index))));
    }
    position = tag.lastIndex;
    const [, closing, opening, rawAttributes = "", selfClosing] = match;
    if (closing) {
      const name = closing.toLowerCase();
      const index = stack.map((entry) => entry.localName).lastIndexOf(name);
      if (index >= 0) {
        stack.length = index;
      }
      continue;
    }
    if (!opening) {
      continue;
    }
    const name = opening.toLowerCase();
    const attributes: Record<string, string> = {};
    for (const attribute of rawAttributes.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      attributes[(attribute[1] ?? "").toLowerCase()] = decode(attribute[2] ?? attribute[3] ?? attribute[4] ?? "");
    }
    const node = element(name, attributes, stack.at(-1) ?? null);
    append(node);
    if (rawTextTags.has(name)) {
      const end = html.toLowerCase().indexOf(`</${name}`, position);
      const stop = end < 0 ? html.length : end;
      node.childNodes.push(textNode(decode(html.slice(position, stop))));
      position = stop;
      tag.lastIndex = stop;
      continue;
    }
    if (!voidTags.has(name) && !selfClosing) {
      stack.push(node);
    }
  }
  if (position < html.length) {
    append(textNode(decode(html.slice(position))));
  }
  return root;
}

/** Alle Elemente in Dokumentreihenfolge. */
export function* elements(node: InspectNode): Generator<TreeElement> {
  for (const child of node.childNodes) {
    if (child.nodeType === 1) {
      yield child as TreeElement;
      yield* elements(child);
    }
  }
}
