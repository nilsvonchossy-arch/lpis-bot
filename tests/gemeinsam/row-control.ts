import type { ButtonAction, ElementFacts, RowControl } from "../../src/core/lpis/model.js";

/** Stimmige Fakten je Aktion, wie sie der Leser aus einem LPIS-Formular erhebt (für Unit-Tests ohne DOM). */
const forms: Record<ButtonAction, { prefix: string; label: string }> = {
  register: { prefix: "LVA", label: "anmelden" },
  waitlist: { prefix: "WLADD", label: "eintragen" },
  unregister: { prefix: "LVDEL", label: "abmelden" },
  "leave-waitlist": { prefix: "WLDEL", label: "austragen" },
};

export function factsFor(action: ButtonAction, enabled = true, lv = "9001"): ElementFacts {
  const { prefix, label } = forms[action];
  return {
    tag: "input",
    attrs: [["type", "submit"], ["value", label], ...(enabled ? [] : [["disabled", ""] as const])],
    text: "",
    form: [["name", `${prefix}_${lv}`], ["method", "post"], ["action", "DLVO?SPP=900001"]],
  };
}

/** Bedienung einer Zeile: `register`/`waitlist` → allowed, `unregister`/`leave-waitlist` → forbidden. */
export function rowControl(action: ButtonAction, enabled = true, options: { verdict?: RowControl["verdict"]; lv?: string } = {}): RowControl {
  const verdict = options.verdict ?? (action === "register" || action === "waitlist" ? "allowed" : "forbidden");
  const facts: ElementFacts = verdict === "link"
    ? { tag: "a", attrs: [["href", "DLVO?SPP=900001&LV=9001"]], text: forms[action].label, form: null }
    : factsFor(action, enabled, options.lv);
  return { verdict, action, label: forms[action].label, enabled, path: `${options.lv ?? "9001"}/0/${facts.tag}`, facts };
}
