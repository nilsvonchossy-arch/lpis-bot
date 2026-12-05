import { describe, expect, test } from "vitest";
import { isLoopbackUrl, resolveClickMode } from "../../src/host/click-mode.js";

/** OR-HOST §2 (UI-3-H4-N1): `fake` nur mit Testschalter UND Loopback-Basis; „ungepackt“ ist kein Kriterium. */
const on = { PLATZHIRSCH_TESTNETZ: "sperren" };

describe("resolveClickMode", () => {
  test("Schalter ohne Loopback → live", () => {
    for (const base of ["https://lpis.wu.ac.at/kdcs/bach-s##/123/", "https://127.0.0.1.example/", "http://10.0.0.1/", "file:///x", "", null, undefined]) {
      expect(resolveClickMode(on, base)).toBe("live");
    }
  });

  test("Loopback ohne Schalter → live", () => {
    for (const env of [{}, { PLATZHIRSCH_TESTNETZ: "1" }, { PLATZHIRSCH_TESTNETZ: "SPERREN" }, { PLATZHIRSCH_TESTNETZ: undefined }]) {
      expect(resolveClickMode(env, "http://127.0.0.1:4173/kdcs/i/s/")).toBe("live");
    }
  });

  test("beides → fake (127.0.0.1, ::1, localhost)", () => {
    for (const base of ["http://127.0.0.1:4173/kdcs/i/s/", "http://[::1]:8080/", "https://LOCALHOST/"]) {
      expect(resolveClickMode(on, base)).toBe("fake");
    }
  });

  test("Loopback-Erkennung: Zugangsdaten, fremde Schemata und Täuschungen zählen nicht", () => {
    expect(isLoopbackUrl("http://user:pw@127.0.0.1/")).toBe(false);
    expect(isLoopbackUrl("http://127.0.0.1@lpis.example/")).toBe(false);
    expect(isLoopbackUrl("ws://127.0.0.1/")).toBe(false);
    expect(isLoopbackUrl("http://localhost.example/")).toBe(false);
    expect(isLoopbackUrl("kaputt")).toBe(false);
  });
});
