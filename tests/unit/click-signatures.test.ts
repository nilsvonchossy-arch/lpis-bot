import { expect, test } from "vitest";
import { clickSignatures } from "../../src/core/lpis/click-signatures.js";

test.each([
  ["LVA_", "anmelden", "register"],
  ["WLADD_", "eintragen", "waitlist"],
])("%s hat zwei synthetische Submitformen", (formPrefix, label, action) => {
  expect(clickSignatures.filter((signature) => signature.formPrefix === formPrefix)).toEqual(["button", "input"].map((tag) => ({
    formPrefix,
    tag,
    type: "submit",
    label,
    action,
    quelle: "synthetisch",
  })));
});
