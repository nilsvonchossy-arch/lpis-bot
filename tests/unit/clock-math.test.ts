import { clockConfig } from "../../src/core/config.js";
import { describe, expect, test } from "vitest";
import {
  clockNeedsAlarm,
  clockWarningLevels,
  combineClockSamples,
  driftExceeded,
  fireAt,
  httpDateBounds,
  visibleClockWarnings,
} from "../../src/core/clock/clock-math.js";
import { texts } from "../../src/renderer/texte.js";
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
    expect(result.warnings).toEqual(expected.warnings);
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

describe("Warnpfad (L5)", () => {
  test("PC-Uhr, widersprüchliches HTTP und zu breite Schranken lösen Alarm aus", () => {
    expect(clockNeedsAlarm(combineClockSamples([], []))).toBe(true);
    expect(clockNeedsAlarm({ warnings: ["web-inconsistent"] })).toBe(true);
    expect(clockNeedsAlarm({ warnings: ["web-imprecise"] })).toBe(true);
  });

  test("Diagnosen ohne Risiko für den Klickzeitpunkt lösen keinen Alarm aus", () => {
    expect(clockNeedsAlarm({ warnings: [] })).toBe(false);
    expect(clockNeedsAlarm({ warnings: ["web-unavailable", "web-outliers", "ntp-rejected", "ntp-clamped"] })).toBe(false);
  });
});

describe("Sichtbare Warnungen (Auflage D-023 b)", () => {
  test("Ausreißer, Widerspruch ohne Mehrheit und PC-Uhr sind für Nutzer sichtbar", () => {
    expect(visibleClockWarnings({ warnings: ["web-outliers", "ntp-clamped", "web-unavailable"] })).toEqual(["web-outliers"]);
    expect(visibleClockWarnings({ warnings: ["web-inconsistent", "local-fallback"] })).toEqual(["web-inconsistent", "local-fallback"]);
    expect(clockNeedsAlarm({ warnings: ["clock-drift"] })).toBe(true);
  });

  test("jeder Warncode hat einen Text in texte.ts (P-004)", () => {
    expect(Object.keys(texts.clock.warnings).sort()).toEqual(Object.keys(clockWarningLevels).sort());
  });
});

describe("Mittelpunkt-Schranken", () => {
  test("Breite je Stichprobe ist 1 s unabhängig von der RTT und liegt in der harten Schranke", () => {
    const sample = { t0: 100, t1: 100.2, server: 100 };
    const midpoint = httpDateBounds([sample], "midpoint");
    const hard = httpDateBounds([sample]);
    expect(midpoint.bounds?.lo).toBeCloseTo(-0.1, 9);
    expect(midpoint.bounds?.hi).toBeCloseTo(0.9, 9);
    expect(hard.bounds?.lo).toBeCloseTo(-0.2, 9);
    expect(hard.bounds?.hi).toBeCloseTo(1, 9);
  });

  test("ohne Mittelpunkt-Schnitt gilt die harte Schranke", () => {
    // Harte Schranken schneiden sich, Mittelpunkte (stark unsymmetrisch) nicht.
    const result = combineClockSamples([
      { t0: 100, t1: 100.4, server: 100 },
      { t0: 101.1, t1: 101.5, server: 100 },
    ], []);
    expect(result.source).toBe("web");
    expect(result.offset).toBeCloseTo(-0.25, 9);
    expect(result.uncertainty).toBeCloseTo(0.15, 9);
  });
});

describe("Drift-Check", () => {
  test.each([
    { previous: 0, current: 0.25, expected: false },
    { previous: 0, current: 0.2501, expected: true },
    { previous: 1, current: 0.7, expected: true },
    { previous: -0.1, current: 0.1, expected: false },
  ])("$previous → $current", ({ previous, current, expected }) => {
    expect(driftExceeded({ offset: previous }, { offset: current })).toBe(expected);
  });

  test("weist nicht endliche Offsets zurück", () => {
    expect(() => driftExceeded({ offset: NaN }, { offset: 0 })).toThrow(RangeError);
  });
});

describe("Feuerzeitpunkt", () => {
  test.each(cases.fireAt)("$name", ({ opensAt, sync, expected }) => {
    // D-348 Punkt 6: Sollwerte gelten für die Ankunft +20 ms, darum ausdrücklich (Standard ist jetzt −2 s).
    expect(fireAt(opensAt, sync, clockConfig.arrivalOffsetMax)).toBeCloseTo(expected, 6);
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

describe("Harte Schranke bleibt Leitplanke (D-037 Auflage 1)", () => {
  test("der Web-Offset liegt bei 5000 Zufallsmengen immer in [lo, hi]; geklemmt wird nur mit Warnung", () => {
    let seed = 20261204;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let clamped = 0;
    for (let round = 0; round < 5000; round++) {
      const samples = Array.from({ length: 3 + Math.floor(random() * 5) }, () => {
        const t0 = 100 + random() * 3;
        return { t0, t1: t0 + random() * 0.4, server: 100 + Math.floor(random() * 4) };
      });
      const result = combineClockSamples(samples, []);
      const hard = httpDateBounds(samples).bounds;
      if (result.source !== "web" || !hard) {
        continue;
      }
      expect(result.offset).toBeGreaterThanOrEqual(hard.lo);
      expect(result.offset).toBeLessThanOrEqual(hard.hi);
      if (result.warnings.includes("web-clamped")) {
        clamped += 1;
      }
    }
    expect(clamped).toBeGreaterThan(0);
  });

  test("web-clamped ist für Nutzer sichtbar, aber kein Alarm", () => {
    expect(visibleClockWarnings({ warnings: ["web-clamped"] })).toEqual(["web-clamped"]);
    expect(clockNeedsAlarm({ warnings: ["web-clamped"] })).toBe(false);
  });
});

describe("Unsicherheitsgrenze nach allen Zuschlägen (B7, D-023 Auflage b)", () => {
  test("bei 5000 Zufallsmengen aus HTTP und NTP ist die Unsicherheit nie über 0,5 s; über der Grenze gemessen → Alarm oder verworfen", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let round = 0; round < 5000; round++) {
      const http = Array.from({ length: Math.floor(random() * 6) }, () => {
        const t0 = 100 + random() * 3;
        return { t0, t1: t0 + random() * 1.5, server: 100 + Math.floor(random() * 4) };
      });
      const ntp = Array.from({ length: Math.floor(random() * 3) }, () => ({ offset: random() * 2 - 1, rtt: random() * 2.5 }));
      const result = combineClockSamples(http, ntp);
      expect(result.uncertainty).toBeLessThanOrEqual(0.5);
      if (result.source === "ntp") {
        expect(result.uncertainty).toBeGreaterThan(0);
      }
    }
  });

  test("Prüfer-Szenario PR-02 B7 löst Alarm aus", () => {
    const result = combineClockSamples([
      { t0: 100, t1: 100.125, server: 100 },
      { t0: 100.25, t1: 100.5, server: 102 },
    ], [{ offset: 0.3, rtt: 1.2 }]);
    expect(result.uncertainty).toBe(0.5);
    expect(clockNeedsAlarm(result)).toBe(true);
    expect(visibleClockWarnings(result)).toContain("ntp-imprecise");
  });
});

/** U1 (PR-03a/PR-03b, D-061 a): Den Alarm bestimmt das Ergebnis, nicht die Quelle. Schwelle 150 ms als Vertragswert. */
describe("U1: Alarm nach wirksamer Unsicherheit und Quelle", () => {
  const alarmThreshold = 0.15;

  test("ntp-imprecise mit guter Web-Uhr → nur Hinweis (PR-03b-Gegenprobe: 1,2 s NTP-RTT, Web-Unsicherheit klein)", () => {
    const result = combineClockSamples([
      { t0: 100, t1: 100.02, server: 100 },
      { t0: 100.97, t1: 100.99, server: 100 },
      { t0: 101.01, t1: 101.03, server: 101 },
    ], [{ offset: 0.3, rtt: 1.2 }]);
    expect(result.source).toBe("web");
    expect(result.warnings).toContain("ntp-imprecise");
    expect(result.uncertainty).toBeLessThanOrEqual(alarmThreshold);
    expect(clockNeedsAlarm(result)).toBe(false);
    expect(visibleClockWarnings(result)).toContain("ntp-imprecise");
  });

  test("ntp-imprecise mit schwacher Web-Uhr (Unsicherheit > 150 ms) → Alarm", () => {
    expect(clockNeedsAlarm({ warnings: ["ntp-imprecise"], source: "web", uncertainty: alarmThreshold + 0.01 })).toBe(true);
    expect(clockNeedsAlarm({ warnings: ["ntp-imprecise"], source: "web", uncertainty: alarmThreshold })).toBe(false);
  });

  test("PC-Uhr als Quelle → Alarm, auch ohne Warnung", () => {
    expect(clockNeedsAlarm(combineClockSamples([], [{ offset: 0, rtt: 1.2 }]))).toBe(true);
    expect(clockNeedsAlarm({ warnings: [], source: "local", uncertainty: 0 })).toBe(true);
  });

  test("die Schwelle steht zentral in der Konfiguration (P-004) und weicht nicht vom Vertragswert ab", async () => {
    const { clockConfig } = await import("../../src/core/config.js");
    expect(clockConfig.clockAlarmUncertainty).toBe(alarmThreshold);
  });
});
