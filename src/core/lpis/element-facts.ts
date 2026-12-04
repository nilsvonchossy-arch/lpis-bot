import { clickSignatures, type ClickSignature } from "./click-signatures.js";
import type { InspectElement } from "./exploration-projection.js";
import type { ButtonAction, ClickAction, ElementFacts, RowControl } from "./model.js";

/**
 * Element, wie es der echte DOM liefert: `attributes` ist dort eine `NamedNodeMap` (iterierbar über `{name, value}`),
 * `form` das zugeordnete Formular eines Formularfelds. Testknoten dürfen `attributes` als Objekt liefern.
 */
export interface FactElement extends InspectElement {
  readonly attributes?: Iterable<{ readonly name: string; readonly value: string }> | Readonly<Record<string, string>>;
  readonly form?: unknown;
}

/** Ein Kandidat der Zeile mit seinem zugeordneten Formular (oder null). */
export interface Candidate {
  readonly element: InspectElement;
  readonly form: InspectElement | null;
  readonly ancestorForms: readonly InspectElement[];
}

export type ElementVerdict =
  /** Verbotstoken irgendwo am Element oder seinem Formular (L2, deny wins). `strong`: eindeutig eine Abmelde- bzw. Austrage-Bedienung. */
  | { readonly kind: "forbidden"; readonly action: "unregister" | "leave-waitlist" | null; readonly strong: boolean }
  | { readonly kind: "allowed"; readonly action: ClickAction; readonly enabled: boolean; readonly quelle: ClickSignature["quelle"] }
  /** Links werden nie geklickt (D-054); `action` nur zur Erkennung. */
  | { readonly kind: "link"; readonly action: ButtonAction | null }
  | { readonly kind: "ambiguous"; readonly reason: string }
  | { readonly kind: "refused" }
  | { readonly kind: "none" };

/**
 * Erhebung und Urteil des Klickpfads (LB-22b, Skizze 4f2f78b): ein Erhebungspunkt (`collect`), ein Element-Urteil
 * (`judge`) und eine Zeilen-Aggregation (`rowControl`). Selbstenthalten (keine Importe zur Laufzeit, keine
 * Modulkonstanten), weil die Funktion per `toString()` in die Seite übertragen wird und das Klickskript dort auf
 * frischen Fakten erneut urteilt.
 */
export function createElementJudge(signatures: readonly ClickSignature[] = clickSignatures) {
  const clickWords: Readonly<Record<string, ClickAction>> = { anmelden: "register", eintragen: "waitlist" };
  const signupVocabulary = /anmeld|eintrag|warteliste/u;
  const strongWords: Readonly<Record<string, "unregister" | "leave-waitlist">> = { abmelden: "unregister", austragen: "leave-waitlist" };
  const prefixes: Readonly<Record<string, ButtonAction>> = { LVA: "register", WLADD: "waitlist", LVDEL: "unregister", WLDEL: "leave-waitlist" };
  const namedSpace = /&(?:amp;)*(?:nbsp(?:;|(?![\da-z=]))|(?:nonbreakingspace|tab|newline|ensp|emsp(?:1[34])?|numsp|puncsp|thinsp|thinspace|hairsp|verythinspace|mediumspace|thickspace|negative(?:verythin|thin|medium|thick)space|zerowidthspace|shy|zwnj|zwj|lrm|rlm);)/giu;

  /** Kleinschreibung ohne Leerraum, Kombinationszeichen und HTML-Referenzen; %-Dekodierung bis zum Fixpunkt (K1-4). */
  function normalize(value: string | null | undefined): string {
    let decoded = value ?? "";
    for (let round = 0; round < 8; round++) {
      const next = decoded.replace(/%([0-7][\da-f])/giu, (_encoded, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
      if (next === decoded) {
        break;
      }
      decoded = next;
    }
    return decoded
      .replace(/&(?:amp;)*#(x[\da-f]+|\d+);?/giu, (_reference, code: string) => {
        const hex = code[0]?.toLowerCase() === "x";
        const point = Number.parseInt(hex ? code.slice(1) : code, hex ? 16 : 10);
        return point > 0x10ffff ? "�" : String.fromCodePoint(point);
      })
      .replace(namedSpace, "")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu, "");
  }
  /** Nur Buchstaben: „ab-meld“ und „a.b.m.e.l.d“ verdecken das Token nicht. */
  const letters = (value: string) => normalize(value).replace(/[^\p{L}]/gu, "");

  /** Alle Attribute generisch, ohne Liste von Hand (K1.1). `null`, wenn das Element sie nicht aufzählen lässt. */
  function pairs(element: InspectElement): (readonly [string, string])[] | null {
    const source = (element as FactElement).attributes;
    if (source === undefined || source === null) {
      return null;
    }
    if (typeof (source as Iterable<unknown>)[Symbol.iterator] === "function") {
      return Array.from(source as Iterable<{ readonly name: string; readonly value: string }>, (entry) => [String(entry.name), String(entry.value)] as const);
    }
    return Object.entries(source as Readonly<Record<string, string>>).map(([name, value]) => [name, String(value)] as const);
  }

  const attr = (facts: ElementFacts, name: string) => facts.attrs?.find(([key]) => key.toLowerCase() === name)?.[1] ?? null;
  const formAttr = (facts: ElementFacts, name: string) => facts.form?.find(([key]) => key.toLowerCase() === name)?.[1] ?? null;

  /** Der einzige Erhebungspunkt: Tag, alle Attribute, Text, alle Attribute des zugeordneten Formulars. */
  function collect({ element, form, ancestorForms }: Candidate): ElementFacts {
    const formAttributes = form ? pairs(form) : null;
    const ancestors = ancestorForms.filter((ancestor) => ancestor !== form).map(pairs);
    return {
      tag: element.localName.toLowerCase(),
      attrs: pairs(element),
      text: element.textContent ?? "",
      form: form ? formAttributes ?? [] : null,
      ...(ancestors.length > 0 ? { ancestorFormAttrs: ancestors.flatMap((attributes) => attributes ?? []) } : {}),
      ...((form && formAttributes === null) || ancestors.includes(null) ? { formUnreadable: true } : {}),
    };
  }

  const isInteractive = (element: InspectElement) => {
    const tag = element.localName.toLowerCase();
    return tag === "button" || tag === "a" || (tag === "input" && (element.getAttribute("type") ?? "").toLowerCase() !== "hidden") ||
      element.hasAttribute("onclick") || (element.getAttribute("role") ?? "").toLowerCase() === "button";
  };

  function forbiddenKinds(values: readonly string[]): Set<"unregister" | "leave-waitlist"> {
    const kinds = new Set<"unregister" | "leave-waitlist">();
    for (const value of values) {
      for (const plain of [normalize(value), letters(value)]) {
        if (/wldel|austrag/u.test(plain)) {
          kinds.add("leave-waitlist");
        }
        if (/lvdel|abmeld/u.test(plain)) {
          kinds.add("unregister");
        }
      }
    }
    return kinds;
  }

  const ownLabel = (facts: ElementFacts) => (facts.tag === "input" ? attr(facts, "value") ?? "" : facts.text);

  /** Element-Urteil, Reihenfolge fest: Verbot → Link → erlaubt nur wenn alles passt → sonst mehrdeutig oder nichts. */
  function judge(facts: ElementFacts): ElementVerdict {
    if (facts.attrs === null || facts.formUnreadable) {
      return { kind: "ambiguous", reason: "attributes-unreadable" };
    }
    const formAttributes = [...(facts.form ?? []), ...(facts.ancestorFormAttrs ?? [])];
    const everything = [
      facts.text,
      ...facts.attrs.flatMap(([name, value]) => [name, value]),
      ...formAttributes.flatMap(([name, value]) => [name, value]),
    ];
    const labelSources = [ownLabel(facts), attr(facts, "value"), attr(facts, "title"), attr(facts, "aria-label")]
      .map((value) => normalize(value)).filter(Boolean);
    const formPrefix = /^([a-z]+)_/iu.exec(formAttr(facts, "name") ?? "")?.[1]?.toUpperCase() ?? "";
    const forbidden = forbiddenKinds(everything);
    if (forbidden.size > 0) {
      const action = forbidden.size === 1 ? [...forbidden][0] ?? null : null;
      // Stark nur, wenn jede Beschriftung genau dasselbe Abmelde-/Austragewort trägt, das Formularpräfix nicht
      // widerspricht und nirgends eine Anmelde-Vokabel steht: nur dann darf daraus „angemeldet/auf der Warteliste“ folgen.
      const labelsAgree = labelSources.length > 0 && labelSources.every((value) => strongWords[value] === action);
      const prefixAction = prefixes[formPrefix];
      const signup = labelSources.some((value) => signupVocabulary.test(value));
      return { kind: "forbidden", action, strong: action !== null && labelsAgree && !signup && (prefixAction === undefined || prefixAction === action) };
    }
    const label = normalize(ownLabel(facts));
    if (facts.tag === "a") {
      const word = clickWords[label] ?? (label === "warteliste" ? "waitlist" : undefined);
      return { kind: "link", action: word ?? null };
    }
    const vocabulary = everything.some((value) => signupVocabulary.test(normalize(value))) ||
      prefixes[formPrefix] === "register" || prefixes[formPrefix] === "waitlist";
    const type = (attr(facts, "type") ?? "").toLowerCase();
    const submit = (facts.tag === "input" && type === "submit") || (facts.tag === "button" && (type === "" || type === "submit"));
    if (!submit || facts.form === null) {
      return vocabulary ? { kind: "ambiguous", reason: submit ? "no-form" : "not-submit" } : { kind: "none" };
    }
    const formName = formAttr(facts, "name");
    const submitSignatures = signatures.filter((known) =>
      facts.tag === known.tag && attr(facts, "type") === known.type && formName?.startsWith(known.formPrefix));
    const word = clickWords[label];
    if (word === undefined) {
      if (submitSignatures.some((known) => known.action === "waitlist") && labelSources.every((value) => value === label)) {
        return { kind: "refused" };
      }
      return vocabulary ? { kind: "ambiguous", reason: "label" } : { kind: "none" };
    }
    if (labelSources.some((value) => value !== label)) {
      return { kind: "ambiguous", reason: "label-conflict" };
    }
    const conflicting = [...facts.attrs, ...formAttributes].some(([, value]) => {
      const other = clickWords[normalize(value)] ?? (normalize(value) === "warteliste" ? "waitlist" : undefined);
      return other !== undefined && other !== word;
    });
    if (conflicting) {
      return { kind: "ambiguous", reason: "attribute-conflict" };
    }
    const prefixAction = prefixes[formPrefix];
    if (prefixAction !== undefined && prefixAction !== word) {
      return { kind: "ambiguous", reason: "prefix-conflict" };
    }
    const signature = submitSignatures.find((known) => ownLabel(facts) === known.label && word === known.action);
    return signature
      ? { kind: "allowed", action: signature.action, enabled: attr(facts, "disabled") === null, quelle: signature.quelle }
      : { kind: "refused" };
  }

  /** Auch implizite Browser-Submits und Bild-Inputs zählen bei der Eindeutigkeit. */
  function submits(facts: ElementFacts): boolean {
    const type = attr(facts, "type")?.toLowerCase();
    return (facts.tag === "button" && type !== "button" && type !== "reset") ||
      (facts.tag === "input" && (type === "submit" || type === "image"));
  }

  /**
   * Zeilen-Urteil aus allen Kandidaten der Zeile (interaktive Elemente der Zeile, passive Elemente der Aktionszelle).
   * Deny wins; jeder Widerspruch ergibt `ambiguous`. `null`: keine Bedienung.
   */
  function rowControl(lv: string, interactive: readonly Candidate[], passive: readonly Candidate[]): {
    control: RowControl; element: InspectElement; quelle: ClickSignature["quelle"] | undefined;
  } | null {
    const judged = interactive.map((candidate, index) => {
      const facts = collect(candidate);
      return { facts, verdict: judge(facts), path: `${lv}/${index}/${facts.tag}`, element: candidate.element };
    });
    type Judged = (typeof judged)[number];
    const make = (entry: Judged, verdict: RowControl["verdict"], action: ButtonAction, enabled: boolean, reason?: string) => ({
      control: {
        verdict, action, enabled, label: ownLabel(entry.facts).replace(/\s+/gu, " ").trim(), path: entry.path, facts: entry.facts,
        ...(reason ? { reason } : {}),
      },
      element: entry.element,
      quelle: entry.verdict.kind === "allowed" ? entry.verdict.quelle : undefined,
    });
    const forbidden = judged.filter((entry) => entry.verdict.kind === "forbidden");
    const allowed = judged.filter((entry) => entry.verdict.kind === "allowed");
    const links = judged.filter((entry) => entry.verdict.kind === "link" && entry.verdict.action !== null);
    const refused = judged.find((entry) => entry.verdict.kind === "refused");
    const unclear = judged.find((entry) => entry.verdict.kind === "ambiguous");
    const guess = (entry: Judged): ButtonAction => {
      const kinds = forbidden.map((item) => item.verdict.kind === "forbidden" ? item.verdict.action : null).filter((action) => action !== null);
      const own = entry.verdict;
      return kinds[0] ?? (own.kind === "allowed" || own.kind === "link" ? own.action ?? "register" : "register");
    };
    if (unclear) {
      return make(unclear, "ambiguous", guess(unclear), false, unclear.verdict.kind === "ambiguous" ? unclear.verdict.reason : "ambiguous");
    }
    const first = forbidden[0];
    if (first) {
      if (allowed.length > 0 || links.length > 0 || refused) {
        return make(first, "ambiguous", guess(first), false, "forbidden-and-signup");
      }
      const actions = new Set(forbidden.map((entry) => entry.verdict.kind === "forbidden" ? entry.verdict.action : null));
      const strong = forbidden.every((entry) => entry.verdict.kind === "forbidden" && entry.verdict.strong);
      const action = first.verdict.kind === "forbidden" ? first.verdict.action : null;
      if (actions.size !== 1 || action === null || !strong) {
        return make(first, "ambiguous", guess(first), false, "forbidden-weak");
      }
      return make(first, "forbidden", action, first.facts.attrs?.every(([name]) => name.toLowerCase() !== "disabled") ?? false);
    }
    const passiveForbidden = passive.some((candidate) => {
      const facts = collect(candidate);
      return facts.attrs === null || facts.formUnreadable || forbiddenKinds([
        facts.text,
        ...[...facts.attrs, ...(facts.form ?? []), ...(facts.ancestorFormAttrs ?? [])].flatMap(([name, value]) => [name, value]),
      ]).size > 0;
    });
    const anchor = allowed[0] ?? links[0];
    if (passiveForbidden) {
      return anchor ? make(anchor, "ambiguous", "unregister", false, "forbidden-text") : null;
    }
    if (allowed.length > 1 || (allowed.length === 1 && links.length > 0)) {
      return make(anchor as Judged, "ambiguous", guess(anchor as Judged), false, allowed.length > 1 ? "multiple-submits" : "submit-and-link");
    }
    const single = allowed[0];
    if (single && judged.filter((entry) => submits(entry.facts)).length !== 1) {
      return make(single, "ambiguous", guess(single), false, "multiple-submits");
    }
    if (refused) {
      return make(refused, "refused", guess(refused), false, "unknown-signature");
    }
    if (single && single.verdict.kind === "allowed") {
      return make(single, "allowed", single.verdict.action, single.verdict.enabled);
    }
    const link = links[0];
    if (link && link.verdict.kind === "link" && link.verdict.action !== null) {
      const distinct = new Set(links.map((entry) => entry.verdict.kind === "link" ? entry.verdict.action : null));
      return distinct.size === 1
        ? make(link, "link", link.verdict.action, false)
        : make(link, "ambiguous", link.verdict.action, false, "links-disagree");
    }
    return null;
  }

  /** Namen der Attribute, in denen sich zwei Erhebungen unterscheiden (nur für die Timeline, B-b). */
  function factsDiff(before: ElementFacts | null, after: ElementFacts | null): string[] {
    if (!before || !after) {
      return ["element"];
    }
    const changed = new Set<string>();
    const left = new Map(before.attrs ?? []);
    const right = new Map(after.attrs ?? []);
    for (const name of new Set([...left.keys(), ...right.keys()])) {
      if (left.get(name) !== right.get(name)) {
        changed.add(name);
      }
    }
    if (before.text !== after.text) {
      changed.add("#text");
    }
    if (JSON.stringify([before.form, before.ancestorFormAttrs]) !== JSON.stringify([after.form, after.ancestorFormAttrs])) {
      changed.add("#form");
    }
    return [...changed];
  }

  return { collect, judge, rowControl, isInteractive, normalize, factsDiff };
}
