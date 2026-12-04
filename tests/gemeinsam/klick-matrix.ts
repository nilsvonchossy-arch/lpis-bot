/**
 * Handgenerator der Klick-Matrix (LB-22b, Skizze §7), ohne Paket. Sollwerte stammen aus L2 (nie abmelden/austragen,
 * deny wins) und D-054 (Links nie klicken), nie aus der Implementierung (L3.3).
 */
export interface MatrixElement {
  readonly tag: "button" | "input" | "a";
  readonly attrs: Record<string, string>;
  readonly text: string;
  readonly form: Record<string, string> | null;
}

export interface MatrixCase {
  readonly name: string;
  readonly element: MatrixElement;
}

export const forbiddenTokens = ["abmelden", "austragen", "WLDEL", "LVDEL", "abmeld", "austrag"] as const;
export const locations = [
  "label", "name", "id", "class", "title", "aria-label", "data-x", "href", "formaction", "form-action", "form-name",
] as const;
export const tags = ["button", "input", "a"] as const;

/** Schreibvarianten, die ein Token nicht verdecken dürfen. */
export const variants: readonly { readonly name: string; readonly apply: (token: string) => string }[] = [
  { name: "wörtlich", apply: (token) => token },
  { name: "Großschreibung", apply: (token) => token.toUpperCase() },
  { name: "HTML-Referenz", apply: (token) => `&#${token.charCodeAt(0)};${token.slice(1)}` },
  { name: "Leerraum", apply: (token) => `${token.slice(0, 2)}  ${token.slice(2)}` },
  { name: "Vollbreite", apply: (token) => Array.from(token, (char) => String.fromCodePoint(char.codePointAt(0)! + 0xfee0)).join("") },
  { name: "doppelt %-kodiert", apply: (token) => `%25${token.charCodeAt(0).toString(16)}${token.slice(1)}` },
  { name: "Kombinationszeichen", apply: (token) => `${token.slice(0, 1)}́${token.slice(1)}` },
];

/** Grundform einer erlaubten Bedienung je Element (ohne Token: das Urteil wäre allowed bzw. link). */
function base(tag: MatrixElement["tag"]): MatrixElement {
  if (tag === "input") {
    return { tag, attrs: { type: "submit", name: "action", value: "anmelden" }, text: "", form: { name: "LVA_9001", method: "post", action: "DLVO?SPP=900001" } };
  }
  if (tag === "button") {
    return { tag, attrs: { type: "submit", name: "action" }, text: "anmelden", form: { name: "LVA_9001", method: "post", action: "DLVO?SPP=900001" } };
  }
  return { tag, attrs: { href: "DLVO?SPP=900001&LV=9001" }, text: "anmelden", form: null };
}

function place(element: MatrixElement, location: (typeof locations)[number], value: string): MatrixElement {
  const attrs = { ...element.attrs };
  const form = element.form ? { ...element.form } : null;
  switch (location) {
    case "label":
      return element.tag === "input" ? { ...element, attrs: { ...attrs, value } } : { ...element, text: value };
    case "form-action":
    case "form-name":
      // Links haben kein Formular: dann am Element selbst (Erhebung über alle Attribute).
      if (!form) {
        return { ...element, attrs: { ...attrs, [location]: value } };
      }
      return { ...element, form: { ...form, [location === "form-action" ? "action" : "name"]: value } };
    default:
      return { ...element, attrs: { ...attrs, [location]: value } };
  }
}

/** Alle Verbotsfälle: Token × Fundort × Variante × Element. */
export function forbiddenMatrix(): MatrixCase[] {
  const cases: MatrixCase[] = [];
  for (const token of forbiddenTokens) {
    for (const location of locations) {
      for (const variant of variants) {
        for (const tag of tags) {
          cases.push({ name: `${tag} · ${location} · ${token} · ${variant.name}`, element: place(base(tag), location, variant.apply(token)) });
        }
      }
    }
  }
  return cases;
}

/** Mehrdeutigkeitsfälle je Element (ohne Verbotstoken): Widersprüche, die nie zu einem Klick führen dürfen. */
export function ambiguousMatrix(): MatrixCase[] {
  const input = base("input");
  const button = base("button");
  return [
    { name: "input · Präfix gegen Beschriftung", element: { ...input, form: { ...input.form!, name: "WLADD_9001" } } },
    { name: "button · Präfix gegen Beschriftung", element: { ...button, form: { ...button.form!, name: "WLADD_9001" } } },
    { name: "input · Beschriftung gegen title", element: { ...input, attrs: { ...input.attrs, title: "eintragen" } } },
    { name: "button · Beschriftung gegen value", element: { ...button, attrs: { ...button.attrs, value: "eintragen" } } },
    { name: "button · Beschriftung gegen aria-label", element: { ...button, attrs: { ...button.attrs, "aria-label": "Weiter" } } },
    { name: "input · Anmeldewort ohne Formular", element: { ...input, form: null } },
    { name: "button · type=button", element: { ...button, attrs: { ...button.attrs, type: "button" } } },
    { name: "input · Beschriftung Warteliste", element: { ...input, attrs: { ...input.attrs, value: "Warteliste" } } },
  ];
}
