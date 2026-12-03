import { describe, expect, test } from "vitest";
import {
  classificationPatterns,
  classify,
  type ClassificationObservation,
} from "../../src/core/lpis/classify.js";
import cases from "../gemeinsam/klassifikation-faelle.json" with { type: "json" };

describe("LPIS-Ergebnis-Klassifikation", () => {
  test.each(cases)("$name", ({ observation, expected }) => {
    expect(classify(observation as ClassificationObservation)).toEqual({
      ...expected,
      alert: observation.alert,
    });
  });

  test("verwendet übergebene Muster ohne die RegExp-Position zu verändern", () => {
    const global = /Liste A/g;
    const sticky = /Liste B/y;
    global.lastIndex = 5;
    sticky.lastIndex = 3;
    const patterns = { ...classificationPatterns, waitlistAlert: [global, sticky] };

    for (const alert of ["Liste A", "Liste B", "Liste A", "Liste B"]) {
      const observation = { alert, button: null, status: null, pageChanged: true };
      expect(classify(observation)).toEqual({ kind: "UNCLEAR", alert });
      expect(classify(observation, patterns)).toEqual({ kind: "WAITLISTED", alert, position: null });
    }

    expect(global.lastIndex).toBe(5);
    expect(sticky.lastIndex).toBe(3);
  });
});
