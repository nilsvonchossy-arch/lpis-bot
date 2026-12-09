import { describe, expect, test } from "vitest";
import { adaptiveArrivalOffset, fireAt } from "../../src/core/clock/clock-math.js";
import { clockConfig, engineConfig } from "../../src/core/config.js";

/** D-052 (2)(a)/(b), LB-20 Teil C: Ankunftsversatz und adaptiver Modus (Standard aus). Sollwerte fest, nicht aus der Konfiguration. */
const contractArrival = 0.02;
const sync = { offset: 0.3, trip: 0.1, uncertainty: 0.004 };

describe("arrivalOffset (D-052 (2)(a))", () => {
  test("Standard +20 ms wie AC-25: fireAt unverändert gegenüber dem bisherigen safetyMargin", () => {
    expect(clockConfig.arrivalOffset).toBe(contractArrival);
    expect(clockConfig.adaptiveArrival).toBe(false);
    expect(fireAt(100, sync)).toBeCloseTo(100 - 0.3 - 0.05 + 0.004 + contractArrival, 9);
    expect(fireAt(100, sync)).toBeCloseTo(fireAt(100, sync, clockConfig.safetyMargin), 9);
  });

  test("konfigurierbar: Vorlauf (negativ) und späterer Versatz verschieben fireAt um genau die Differenz", () => {
    expect(fireAt(100, sync, -0.5) - fireAt(100, sync)).toBeCloseTo(-0.52, 9);
    expect(fireAt(100, sync, 0.1) - fireAt(100, sync)).toBeCloseTo(0.08, 9);
  });

  test("Vorlauf über openingSendLead oder ungültiger Wert → laut (RangeError), nie still", () => {
    expect(() => fireAt(100, sync, -engineConfig.openingSendLead - 0.001)).toThrow(RangeError);
    expect(() => fireAt(100, sync, Number.NaN)).toThrow(RangeError);
    expect(fireAt(100, sync, -engineConfig.openingSendLead)).toBeCloseTo(fireAt(100, sync, 0) - engineConfig.openingSendLead, 9);
  });
});

describe("adaptiver Modus (D-052 (2)(b))", () => {
  const on = { ...clockConfig, adaptiveArrival: true };

  test("Standard aus: immer der feste Versatz, auch bei langer Ladezeit", () => {
    expect(adaptiveArrivalOffset({ loadTime: 30, rtt: 0.05 })).toBe(contractArrival);
  });

  test("an, Verarbeitungszeit ≤ Schwelle → fester Versatz", () => {
    expect(adaptiveArrivalOffset({ loadTime: 0.8, rtt: 0.05 }, on)).toBe(contractArrival);
    expect(adaptiveArrivalOffset({ loadTime: 1.05, rtt: 0.05 }, on)).toBe(contractArrival);
  });

  test("an, Verarbeitungszeit über der Schwelle → Vorlauf min(0,5 × Ladezeit, 2 s, openingSendLead)", () => {
    expect(adaptiveArrivalOffset({ loadTime: 1.6, rtt: 0.05 }, on, 2)).toBeCloseTo(-0.8, 9);
    expect(adaptiveArrivalOffset({ loadTime: 30, rtt: 0.05 }, on, 5)).toBeCloseTo(-2, 9);
    // Zählfenster-Invariante: nie mehr Vorlauf als openingSendLead (seit LB-VORLAUF 3 s, also greift hier adaptiveMaxLead).
    expect(adaptiveArrivalOffset({ loadTime: 30, rtt: 0.05 }, on)).toBeCloseTo(-Math.min(on.adaptiveMaxLead, engineConfig.openingSendLead), 9);
    expect(adaptiveArrivalOffset({ loadTime: 30, rtt: 0.05 }, on, 1)).toBeCloseTo(-1, 9);
  });

  test("ohne oder mit ungültiger Messung → fester Versatz", () => {
    expect(adaptiveArrivalOffset(null, on)).toBe(contractArrival);
    expect(adaptiveArrivalOffset({ loadTime: Number.NaN, rtt: 0 }, on)).toBe(contractArrival);
    expect(adaptiveArrivalOffset({ loadTime: -1, rtt: 0 }, on)).toBe(contractArrival);
  });

  test("Ergebnis ist mit fireAt verträglich (kein RangeError)", () => {
    expect(() => fireAt(100, sync, adaptiveArrivalOffset({ loadTime: 30, rtt: 0.05 }, on))).not.toThrow();
  });
});
