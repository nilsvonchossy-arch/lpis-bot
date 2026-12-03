/** Zeitparameter in Sekunden. */
export const clockConfig = {
  defaultTrip: 0.05,
  ntpTolerance: 0.1,
  ntpUncertaintyMargin: 0.005,
  maxWebUncertainty: 0.5,
  localUncertainty: 0.5,
  safetyMargin: 0.02,
} as const;
