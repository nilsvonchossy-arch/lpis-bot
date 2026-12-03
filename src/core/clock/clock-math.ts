import { clockConfig } from "../config.js";
import type { HttpDateSample, NtpSample } from "../ports.js";

interface OffsetBounds {
  readonly lo: number;
  readonly hi: number;
}

export type HttpDateBounds =
  | { readonly status: "consistent"; readonly bounds: OffsetBounds; readonly trips: readonly number[] }
  | { readonly status: "unavailable" | "inconsistent"; readonly bounds: null; readonly trips: readonly number[] };

export interface ClockSync {
  /** LPIS-Zeit = Engine-Uhr + Offset, jeweils in Sekunden. */
  readonly offset: number;
  readonly uncertainty: number;
  readonly trip: number;
  readonly source: "ntp" | "web" | "local";
  readonly webStatus: HttpDateBounds["status"];
}

/** Schneidet die Einzelintervalle für den Server-Offset. */
export function httpDateBounds(samples: readonly HttpDateSample[]): HttpDateBounds {
  let lo = -Infinity;
  let hi = Infinity;
  const trips: number[] = [];

  for (const { t0, t1, server } of samples) {
    const trip = t1 - t0;
    if (!Number.isFinite(trip) || trip < 0 || !Number.isInteger(server)) {
      continue;
    }

    lo = Math.max(lo, server - t1);
    hi = Math.min(hi, server + 1 - t0);
    trips.push(trip);
  }

  if (trips.length === 0) {
    return { status: "unavailable", bounds: null, trips };
  }
  if (lo > hi) {
    return { status: "inconsistent", bounds: null, trips };
  }
  return { status: "consistent", bounds: { lo, hi }, trips };
}

function medianTrip(trips: readonly number[]): number {
  if (trips.length === 0) {
    return clockConfig.defaultTrip;
  }

  const sorted = [...trips].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2;
  }
  return sorted[middle];
}

function bestNtpSample(samples: readonly NtpSample[]): NtpSample | undefined {
  let best: NtpSample | undefined;
  for (const sample of samples) {
    if (!Number.isFinite(sample.offset) || !Number.isFinite(sample.rtt) || sample.rtt < 0) {
      continue;
    }
    if (!best || sample.rtt < best.rtt) {
      best = sample;
    }
  }
  return best;
}

export function combineClockSamples(
  httpSamples: readonly HttpDateSample[],
  ntpSamples: readonly NtpSample[],
): ClockSync {
  const web = httpDateBounds(httpSamples);
  const { bounds, status: webStatus } = web;
  const ntp = bestNtpSample(ntpSamples);
  const trip = medianTrip(web.trips);

  if (ntp && (!bounds || (
    ntp.offset >= bounds.lo - clockConfig.ntpTolerance &&
    ntp.offset <= bounds.hi + clockConfig.ntpTolerance
  ))) {
    return {
      offset: ntp.offset,
      uncertainty: ntp.rtt / 2 + clockConfig.ntpUncertaintyMargin,
      trip,
      source: "ntp",
      webStatus,
    };
  }

  if (bounds) {
    const halfWidth = (bounds.hi - bounds.lo) / 2;
    return {
      offset: bounds.lo + halfWidth,
      uncertainty: Math.min(halfWidth, clockConfig.maxWebUncertainty),
      trip,
      source: "web",
      webStatus,
    };
  }

  return { offset: 0, uncertainty: clockConfig.localUncertainty, trip, source: "local", webStatus };
}

export function fireAt(
  opensAt: number,
  { offset, trip, uncertainty }: Pick<ClockSync, "offset" | "trip" | "uncertainty">,
): number {
  if (![opensAt, offset, trip, uncertainty].every(Number.isFinite) || trip < 0 || uncertainty < 0) {
    throw new RangeError("Invalid clock values");
  }
  return opensAt - offset - trip / 2 + uncertainty + clockConfig.safetyMargin;
}
