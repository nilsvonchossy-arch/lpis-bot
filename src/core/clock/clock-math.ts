import { clockConfig } from "../config.js";
import type { HttpDateSample, NtpSample } from "../ports.js";

interface OffsetBounds {
  readonly lo: number;
  readonly hi: number;
}

/**
 * - `consistent`: alle gültigen Stichproben schneiden sich.
 * - `partial`: eine echte Mehrheit (mindestens zwei) schneidet sich eindeutig, `outliers` Stichproben widersprechen.
 * - `inconsistent`: keine eindeutige Mehrheit, die Serveruhr ist nicht bestimmbar.
 */
export type HttpDateBounds =
  | { readonly status: "consistent"; readonly bounds: OffsetBounds; readonly trips: readonly number[] }
  | {
    readonly status: "partial";
    readonly bounds: OffsetBounds;
    readonly outliers: number;
    readonly trips: readonly number[];
  }
  | { readonly status: "unavailable" | "inconsistent"; readonly bounds: null; readonly trips: readonly number[] };

/** Maschinenlesbare Diagnosen; Texte gehören nach `src/renderer/texte.ts` (P-004). */
export type ClockWarning =
  /** Keine HTTP-Messung: NTP kann nicht gegen die Serveruhr geprüft werden. */
  | "web-unavailable"
  /** Einzelne HTTP-Stichproben widersprechen der Mehrheit und wurden verworfen. */
  | "web-outliers"
  /** HTTP-Stichproben widersprechen sich ohne Mehrheit. */
  | "web-inconsistent"
  /** Die HTTP-Schranken sind breiter als die gedeckelte Unsicherheit; der Klick kann zu früh kommen. */
  | "web-imprecise"
  /** NTP widerspricht der Serveruhr und wurde verworfen (Serveruhr hat Vorrang). */
  | "ntp-rejected"
  /** NTP lag knapp außerhalb der Serverschranken und wurde auf sie begrenzt. */
  | "ntp-clamped"
  /** Kein Abgleich möglich, es gilt die PC-Uhr. */
  | "local-fallback";

/** Warnungen, die laut gemeldet werden müssen (L5). */
const alarmWarnings: ReadonlySet<ClockWarning> = new Set(["local-fallback", "web-inconsistent", "web-imprecise"]);

export interface ClockSync {
  /** LPIS-Zeit = Engine-Uhr + Offset, jeweils in Sekunden. */
  readonly offset: number;
  readonly uncertainty: number;
  readonly trip: number;
  readonly source: "ntp" | "web" | "local";
  readonly webStatus: HttpDateBounds["status"];
  readonly warnings: readonly ClockWarning[];
}

interface Interval extends OffsetBounds {
  readonly trip: number;
}

function validIntervals(samples: readonly HttpDateSample[]): Interval[] {
  const intervals: Interval[] = [];
  for (const { t0, t1, server } of samples) {
    const trip = t1 - t0;
    if (!Number.isFinite(trip) || trip < 0 || !Number.isInteger(server)) {
      continue;
    }
    intervals.push({ lo: server - t1, hi: server + 1 - t0, trip });
  }
  return intervals;
}

/** Marzullo: Bereich, den die meisten Intervalle gemeinsam abdecken; mehrdeutig, wenn mehrere getrennte Bereiche gleichauf liegen. */
function bestOverlap(intervals: readonly OffsetBounds[]): { readonly count: number; readonly bounds: OffsetBounds | null } {
  const events = intervals.flatMap(({ lo, hi }) => [
    { at: lo, delta: 1 },
    { at: hi, delta: -1 },
  ]);
  // Bei Gleichstand zuerst öffnen: berührende Intervalle zählen als Schnitt.
  events.sort((left, right) => left.at - right.at || right.delta - left.delta);

  let count = 0;
  let best = 0;
  let start: number | null = null;
  let regions: OffsetBounds[] = [];
  for (const { at, delta } of events) {
    if (delta > 0) {
      count += 1;
      if (count > best) {
        best = count;
        regions = [];
        start = at;
      } else if (count === best) {
        start = at;
      }
    } else {
      if (count === best && start !== null) {
        regions.push({ lo: start, hi: at });
        start = null;
      }
      count -= 1;
    }
  }
  const [only, ...more] = regions;
  return { count: best, bounds: only && more.length === 0 ? only : null };
}

/** Schneidet die Einzelintervalle für den Server-Offset. */
export function httpDateBounds(samples: readonly HttpDateSample[]): HttpDateBounds {
  const intervals = validIntervals(samples);
  const trips = intervals.map(({ trip }) => trip);

  if (intervals.length === 0) {
    return { status: "unavailable", bounds: null, trips };
  }

  const lo = Math.max(...intervals.map((interval) => interval.lo));
  const hi = Math.min(...intervals.map((interval) => interval.hi));
  if (lo <= hi) {
    return { status: "consistent", bounds: { lo, hi }, trips };
  }

  const { count, bounds } = bestOverlap(intervals);
  if (bounds && count >= 2 && count * 2 > intervals.length) {
    return { status: "partial", bounds, outliers: intervals.length - count, trips };
  }
  return { status: "inconsistent", bounds: null, trips };
}

function medianTrip(trips: readonly number[]): number {
  const sorted = [...trips].sort((left, right) => left - right);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.ceil(sorted.length / 2) - 1];
  if (upper === undefined || lower === undefined) {
    return clockConfig.defaultTrip;
  }
  // Bei ungerader Anzahl fallen beide Indizes auf die Mitte.
  return (lower + upper) / 2;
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

function webWarnings(web: HttpDateBounds): ClockWarning[] {
  switch (web.status) {
    case "unavailable":
      return ["web-unavailable"];
    case "partial":
      return ["web-outliers"];
    case "inconsistent":
      return ["web-inconsistent"];
    case "consistent":
      return [];
  }
}

export function combineClockSamples(
  httpSamples: readonly HttpDateSample[],
  ntpSamples: readonly NtpSample[],
): ClockSync {
  const web = httpDateBounds(httpSamples);
  const { bounds, status: webStatus } = web;
  const ntp = bestNtpSample(ntpSamples);
  const trip = medianTrip(web.trips);
  const warnings = webWarnings(web);

  if (ntp) {
    if (!bounds) {
      return {
        offset: ntp.offset,
        uncertainty: ntp.rtt / 2 + clockConfig.ntpUncertaintyMargin,
        trip,
        source: "ntp",
        webStatus,
        warnings,
      };
    }
    if (ntp.offset >= bounds.lo - clockConfig.ntpTolerance && ntp.offset <= bounds.hi + clockConfig.ntpTolerance) {
      // Die Serveruhr ist die Autorität: NTP innerhalb der Toleranz wird auf ihre Schranken begrenzt.
      const offset = Math.min(Math.max(ntp.offset, bounds.lo), bounds.hi);
      return {
        offset,
        uncertainty: ntp.rtt / 2 + clockConfig.ntpUncertaintyMargin,
        trip,
        source: "ntp",
        webStatus,
        warnings: offset === ntp.offset ? warnings : [...warnings, "ntp-clamped"],
      };
    }
    warnings.push("ntp-rejected");
  }

  if (bounds) {
    const halfWidth = (bounds.hi - bounds.lo) / 2;
    if (halfWidth > clockConfig.maxWebUncertainty) {
      warnings.push("web-imprecise");
    }
    return {
      offset: bounds.lo + halfWidth,
      uncertainty: Math.min(halfWidth, clockConfig.maxWebUncertainty),
      trip,
      source: "web",
      webStatus,
      warnings,
    };
  }

  return {
    offset: 0,
    uncertainty: clockConfig.localUncertainty,
    trip,
    source: "local",
    webStatus,
    warnings: [...warnings, "local-fallback"],
  };
}

/** true, wenn der Abgleich laut gemeldet werden muss (L5), etwa beim Fallback auf die PC-Uhr. */
export function clockNeedsAlarm(sync: Pick<ClockSync, "warnings">): boolean {
  return sync.warnings.some((warning) => alarmWarnings.has(warning));
}

/** Drift-Check (04 §4.2): true, wenn sich der Offset zwischen zwei Messungen um mehr als die Schwelle ändert. */
export function driftExceeded(previous: Pick<ClockSync, "offset">, current: Pick<ClockSync, "offset">): boolean {
  if (!Number.isFinite(previous.offset) || !Number.isFinite(current.offset)) {
    throw new RangeError("Invalid clock values");
  }
  return Math.abs(current.offset - previous.offset) > clockConfig.driftWarnThreshold;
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
