import { expect, test } from "vitest";
import { clickSignatures, liveSignatureWarning } from "../../src/core/lpis/click-signatures.js";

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

test.each(["register", "waitlist"] as const)("warnt für %s mit rein synthetischen Signaturen nur im Live-Modus", (action) => {
  expect(liveSignatureWarning("live", action)).toBe("job.synthetic-signature-live");
  expect(liveSignatureWarning("fake", action)).toBeNull();
});

test("eine erkundete Signatur hebt die Live-Warnung für ihre Zielaktion auf", () => {
  const signatures = [
    ...clickSignatures,
    { formPrefix: "WLADD_", tag: "button", type: "submit", label: "eintragen", action: "waitlist", quelle: "erkundung" },
  ] as const;
  expect(liveSignatureWarning("live", "waitlist", signatures)).toBeNull();
  expect(liveSignatureWarning("live", "register", signatures)).toBe("job.synthetic-signature-live");
});
