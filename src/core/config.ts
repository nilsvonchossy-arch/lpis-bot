/** Zeitparameter des Uhrabgleichs in Sekunden (04 §4). */
export const clockConfig = {
  defaultTrip: 0.05,
  ntpTolerance: 0.1,
  ntpUncertaintyMargin: 0.005,
  maxWebUncertainty: 0.5,
  localUncertainty: 0.5,
  safetyMargin: 0.02,
  /** Offset-Änderung zwischen zwei Messungen, ab der „PC-Uhr instabil“ gewarnt wird. */
  driftWarnThreshold: 0.25,
} as const;

/** Lauf- und Retry-Parameter der Engine in Sekunden (04 §10). Nur hier ändern (P-004). */
export const engineConfig = {
  preflightBefore: 600,
  sessionHealthcheckBefore: 1800,
  keepaliveEvery: 120,
  finalSyncBefore: 45,
  navTimeout: 60,
  settleTimeout: 5,
  busyTimeout: 90,
  /** Backoff nach Zeit seit fireAt (L3): bis `until` gilt `pause`. */
  retryPauses: [
    { until: 2, pause: 0.15 },
    { until: 10, pause: 0.5 },
    { until: Infinity, pause: 2 },
  ],
  /** Untergrenze jeder Retry-Pause (AC-08). */
  minRetryPause: 0.15,
  triesPerGroup: 3,
  giveUpIfLocked: 30,
  giveUpAfter: 120,
  watchAfterFull: 120,
} as const;
