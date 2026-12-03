import { describe, expect, test } from "vitest";
import { combineClockSamples, fireAt, httpDateBounds } from "../../src/core/clock/clock-math.js";
import cases from "../gemeinsam/uhr-faelle.json" with { type: "json" };

describe("HTTP-Date-Schranken", () => {
  test.each(cases.httpDate)("$name", ({ samples, expected }) => {
    expect(httpDateBounds(samples)).toEqual(expected);
  });

  test("überspringt unendliche oder undefinierte Zeitwerte", () => {
    expect(httpDateBounds([
      { t0: 100, t1: Infinity, server: 100 },
      { t0: NaN, t1: 100.125, server: 100 },
      { t0: 100, t1: 100.125, server: NaN },
    ])).toEqual({ status: "unavailable", bounds: null, trips: [] });
  });
});

describe("Uhrabgleich", () => {
  test.each(cases.clockSync)("$name", ({ httpSamples, ntpSamples, expected }) => {
    const result = combineClockSamples(httpSamples, ntpSamples);
    expect(result.source).toBe(expected.source);
    expect(result.webStatus).toBe(expected.webStatus);
    expect(result.offset).toBeCloseTo(expected.offset, 9);
    expect(result.uncertainty).toBeCloseTo(expected.uncertainty, 9);
    expect(result.trip).toBeCloseTo(expected.trip, 9);
  });

  test("überspringt NTP-Stichproben mit negativer RTT oder nicht endlichen Werten", () => {
    const result = combineClockSamples([], [
      { offset: 2, rtt: -1 },
      { offset: NaN, rtt: 0.001 },
      { offset: 2, rtt: Infinity },
      { offset: 0.5, rtt: 0.04 },
    ]);
    expect(result.source).toBe("ntp");
    expect(result.offset).toBe(0.5);
  });
});

describe("Feuerzeitpunkt", () => {
  test.each(cases.fireAt)("$name", ({ opensAt, sync, expected }) => {
    expect(fireAt(opensAt, sync)).toBeCloseTo(expected, 6);
  });

  test.each([
    { opensAt: Infinity, offset: 0, trip: 0.05, uncertainty: 0.5 },
    { opensAt: 100, offset: NaN, trip: 0.05, uncertainty: 0.5 },
    { opensAt: 100, offset: 0, trip: -0.05, uncertainty: 0.5 },
    { opensAt: 100, offset: 0, trip: 0.05, uncertainty: -0.5 },
  ])("weist ungültige Uhrwerte zurück (%j)", ({ opensAt, ...sync }) => {
    expect(() => fireAt(opensAt, sync)).toThrow(RangeError);
  });
});
