import { expect, test } from "vitest";
import { clockConfig, engineConfig } from "../../src/core/config.js";

test("Retry-Takt ist nie schneller als 0,15 s und folgt 04 §10 (AC-08, L3)", () => {
  expect(engineConfig.minRetryPause).toBe(0.15);
  expect(engineConfig.retryPauses.map(({ pause }) => pause)).toEqual([0.15, 0.5, 2]);
  expect(engineConfig.retryPauses.map(({ until }) => until)).toEqual([2, 10, Infinity]);
  for (const { pause } of engineConfig.retryPauses) {
    expect(pause).toBeGreaterThanOrEqual(engineConfig.minRetryPause);
  }
});

test("Grenzwerte für Abbruch, Klicks und Keepalive entsprechen 04 §10 (AC-08)", () => {
  expect(engineConfig.triesPerGroup).toBe(3);
  expect(engineConfig.giveUpIfLocked).toBe(30);
  expect(engineConfig.giveUpAfter).toBe(120);
  expect(engineConfig.keepaliveEvery).toBeGreaterThanOrEqual(120);
});

test("Sicherheitsmarge und Drift-Schwelle des Uhrabgleichs", () => {
  expect(clockConfig.safetyMargin).toBe(0.02);
  expect(clockConfig.driftWarnThreshold).toBe(0.25);
});

test("Asymmetrie-Zuschlag und SAFETY_MARGIN stehen zentral und wirken im Kern (D-037 Auflage 3)", () => {
  expect(clockConfig.webAsymmetryMargin).toBe(0.005);
  expect(clockConfig.httpSamples).toBeGreaterThanOrEqual(12);
  expect(clockConfig.httpSamples).toBeLessThanOrEqual(16);
  expect(clockConfig.httpSpacing).toBe(0.06);
});
