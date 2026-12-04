import type { ClickAction } from "./model.js";

export type ClickMode = "live" | "fake";

export interface ClickSignature {
  readonly formPrefix: string;
  readonly tag: "button" | "input";
  readonly type: "submit";
  readonly label: string;
  readonly action: ClickAction;
  readonly quelle: "synthetisch" | "erkundung";
}

export const clickSignatures: readonly ClickSignature[] = [
  { formPrefix: "LVA_", tag: "button", type: "submit", label: "anmelden", action: "register", quelle: "synthetisch" },
  { formPrefix: "LVA_", tag: "input", type: "submit", label: "anmelden", action: "register", quelle: "synthetisch" },
];
