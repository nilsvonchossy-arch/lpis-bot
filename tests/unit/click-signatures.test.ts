import { expect, test } from "vitest";
import { clickSignatures } from "../../src/core/lpis/click-signatures.js";

test("E-013: Die beiden bekannten LVA-Submitformen sind synthetisch", () => {
  expect(clickSignatures).toEqual(["button", "input"].map((tag) => ({
    formPrefix: "LVA_",
    tag,
    type: "submit",
    label: "anmelden",
    action: "register",
    quelle: "synthetisch",
  })));
});
