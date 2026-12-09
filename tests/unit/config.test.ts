import { expect, test } from "vitest";
import { clockConfig, configuredSessionTtl, engineConfig } from "../../src/core/config.js";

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

/** OR-FS §3.1 / §4 F5 (D-192): FINAL_SYNC beginnt früh genug für volle Messung und einen vollen Reload vor Z.start. */
test("F5: finalSyncBefore ≥ finalSyncMeasureBudgetMs/1000 + navTimeout + openingUncertainty (77 ≥ 12 + 60 + 4,1, LB-VORLAUF), Reserve 2 s", () => {
  const needed = engineConfig.finalSyncMeasureBudgetMs / 1000 + engineConfig.navTimeout + engineConfig.openingUncertainty;
  expect(engineConfig.finalSyncBefore).toBeGreaterThanOrEqual(needed);
  expect(engineConfig.finalSyncBefore).toBe(77);
  expect(engineConfig.tabReplaceReserve).toBe(2);
  // Die Reserve für den Tab-Ersatz liegt innerhalb der Zeit vor Z.start.
  expect(engineConfig.tabReplaceReserve).toBeGreaterThan(0);
  expect(engineConfig.tabReplaceReserve).toBeLessThan(engineConfig.finalSyncBefore - needed + engineConfig.navTimeout);
});

test("LB-TTL1: Konfiguration weist Werte über 1800 Sekunden beim Laden ab", () => {
  expect(engineConfig.sessionTtl).toBe(1800);
  expect(() => configuredSessionTtl(1801)).toThrow(RangeError);
  expect(configuredSessionTtl(1800)).toBe(1800);
});

test("LB-TTL1: Standard ist absoluter Ablauf mit fünf Minuten Erneuerungsvorlauf", () => {
  expect(engineConfig.sessionTtlMode).toBe("absolute");
  expect(engineConfig.earlyRenewLead).toBe(300);
});
