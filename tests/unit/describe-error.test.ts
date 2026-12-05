import { describe, expect, test } from "vitest";
import { describeError } from "../../src/core/engine/describe-error.js";
import { safeLogger } from "../../src/core/engine/safe-logger.js";

describe("LB-40c-A A7: describeError (PR-18 N1)", () => {
  test("Error → message, sonstiges → String", () => {
    expect(describeError(new Error("kaputt"))).toBe("kaputt");
    expect(describeError("text")).toBe("text");
    expect(describeError(42)).toBe("42");
  });

  test.each([
    ["werfendes toString", { toString() { throw new Error("nein"); } }],
    ["werfendes Symbol.toPrimitive", { [Symbol.toPrimitive]() { throw new Error("nein"); } }],
    ["Objekt ohne Prototyp", Object.create(null) as object],
    ["Error mit werfendem message", Object.defineProperty(new Error("x"), "message", { get() { throw new Error("nein"); } })],
  ])("%s → Rückfalltext", (_name, value) => {
    expect(describeError(value)).toBe("unbeschreibbarer Fehler");
  });
});

describe("LB-40c-A A7: safeLogger mit asynchronem Logger (GP3 F2)", () => {
  test("Logger liefert eine abgelehnte Promise → keine unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const inner = { log: (() => Promise.reject(new Error("Logger async kaputt"))) as unknown as (event: string) => void };
      safeLogger(inner)?.log("x");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("Thenable mit werfendem then-Getter → still, kein Wurf", () => {
    const thenable = Object.defineProperty({}, "then", { get() { throw new Error("nein"); } });
    const inner = { log: (() => thenable) as unknown as (event: string) => void };
    expect(() => safeLogger(inner)?.log("x")).not.toThrow();
  });
});
