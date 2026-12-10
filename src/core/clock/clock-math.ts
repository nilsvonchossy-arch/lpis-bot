import { clockConfig, engineConfig } from "../config.js";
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
  /** Die Mittelpunkt-Schätzung lag außerhalb der harten Schranken und wurde auf sie geklemmt (D-037 Auflage 1). */
  | "web-clamped"
  /** HTTP-Stichproben widersprechen sich ohne Mehrheit. */
  | "web-inconsistent"
  /** Die HTTP-Schranken sind breiter als die gedeckelte Unsicherheit; der Klick kann zu früh kommen. */
  | "web-imprecise"
  /** NTP widerspricht der Serveruhr und wurde verworfen (Serveruhr hat Vorrang). */
  | "ntp-rejected"
  /** Keine HTTP-Laufzeit gemessen: `trip` ist der Rückfallwert, der Ursprung wird nicht geprüft (D-037 b′). */
  | "trip-default"
  /** Alle NTP-Stichproben waren zu ungenau (Unsicherheit über der Grenze) und wurden verworfen (B7). */
  | "ntp-imprecise"
  /** NTP lag knapp außerhalb der Serverschranken und wurde auf sie begrenzt. */
  | "ntp-clamped"
  /** Kein Abgleich möglich, es gilt die PC-Uhr. */
  | "local-fallback"
  /** Der Offset hat sich zwischen zwei Messungen um mehr als die Drift-Schwelle geändert („PC-Uhr instabil“). */
  | "clock-drift";

/**
 * Sichtbarkeit je Warnung (L5, Auflage D-023 b): `alarm` laut (Ton, Benachrichtigung), `notice` sichtbar im
 * Dashboard, `log` nur in der Timeline. Texte liegen unter `texts.clock.warnings[code]` (P-004).
 */
export const clockWarningLevels: Readonly<Record<ClockWarning, "alarm" | "notice" | "log">> = {
  "local-fallback": "alarm",
  "web-inconsistent": "alarm",
  "web-imprecise": "alarm",
  "clock-drift": "alarm",
  "web-outliers": "notice",
  "web-clamped": "notice",
  "ntp-rejected": "notice",
  "ntp-imprecise": "notice",
  "trip-default": "notice",
  "web-unavailable": "log",
  "ntp-clamped": "log",
};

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

/**
 * `hard`: harte Schranken (der Server stempelt irgendwann in [t0, t1]).
 * `midpoint`: Annahme symmetrischer Wege wie in `fireAt` (Stempel bei (t0 + t1) / 2); Breite je Stichprobe 1 s,
 * unabhängig von der RTT. Liegt immer innerhalb der harten Schranke derselben Stichprobe.
 */
function validIntervals(samples: readonly HttpDateSample[], kind: "hard" | "midpoint" = "hard"): Interval[] {
  const intervals: Interval[] = [];
  for (const { t0, t1, server } of samples) {
    const trip = t1 - t0;
    if (!Number.isFinite(trip) || trip < 0 || !Number.isInteger(server)) {
      continue;
    }
    const middle = t0 + trip / 2;
    intervals.push(kind === "hard"
      ? { lo: server - t1, hi: server + 1 - t0, trip }
      : { lo: server - middle, hi: server + 1 - middle, trip });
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

/** Schneidet die Einzelintervalle für den Server-Offset (harte Schranken, Standard) oder die Mittelpunkt-Intervalle. */
export function httpDateBounds(samples: readonly HttpDateSample[], kind: "hard" | "midpoint" = "hard"): HttpDateBounds {
  const intervals = validIntervals(samples, kind);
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

/** Unsicherheit einer NTP-Stichprobe (halbe RTT plus Zuschlag). */
const ntpUncertainty = (sample: NtpSample) => sample.rtt / 2 + clockConfig.ntpUncertaintyMargin;

/**
 * Beste brauchbare NTP-Stichprobe (kleinste RTT). Stichproben, deren Unsicherheit schon über der Grenze
 * `maxWebUncertainty` läge, sind unbrauchbar (B7, D-023 Auflage b) und werden gezählt, nicht verwendet.
 */
function bestNtpSample(samples: readonly NtpSample[]): { best: NtpSample | undefined; imprecise: number } {
  let best: NtpSample | undefined;
  let imprecise = 0;
  for (const sample of samples) {
    if (!Number.isFinite(sample.offset) || !Number.isFinite(sample.rtt) || sample.rtt < 0) {
      continue;
    }
    if (ntpUncertainty(sample) > clockConfig.maxWebUncertainty) {
      imprecise += 1;
      continue;
    }
    if (!best || sample.rtt < best.rtt) {
      best = sample;
    }
  }
  return { best, imprecise };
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
  const { best: ntp, imprecise } = bestNtpSample(ntpSamples);
  const trip = medianTrip(web.trips);
  const warnings = webWarnings(web);
  if (!ntp && imprecise > 0) {
    warnings.push("ntp-imprecise");
  }

  if (ntp) {
    if (!bounds) {
      return {
        offset: ntp.offset,
        uncertainty: ntpUncertainty(ntp),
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
        // Auflage D-023 a: mindestens der Klemmabstand, damit nie zu früh gefeuert wird.
        uncertainty: Math.max(ntpUncertainty(ntp), Math.abs(ntp.offset - offset)),
        trip,
        source: "ntp",
        webStatus,
        warnings: offset === ntp.offset ? warnings : [...warnings, "ntp-clamped"],
      };
    }
    warnings.push("ntp-rejected");
  }

  if (bounds) {
    // Mittelpunkt-Schätzung, wenn sie sich (mit Mehrheit) schneidet; sonst die harte Schranke.
    const midpoint = httpDateBounds(httpSamples, "midpoint").bounds;
    const estimate = midpoint ?? bounds;
    const halfWidth = (estimate.hi - estimate.lo) / 2;
    const center = estimate.lo + halfWidth;
    // Auflage D-037 (1): Die harte Schranke bleibt Leitplanke. Liegt die Schätzung außerhalb, wird geklemmt,
    // gewarnt und die Unsicherheit mindestens auf den Klemmabstand gesetzt (wie D-023 a).
    const offset = Math.min(Math.max(center, bounds.lo), bounds.hi);
    const estimated = midpoint ? halfWidth + clockConfig.webAsymmetryMargin : halfWidth;
    const uncertainty = Math.max(estimated, Math.abs(center - offset));
    if (offset !== center) {
      warnings.push("web-clamped");
    }
    if (uncertainty > clockConfig.maxWebUncertainty) {
      warnings.push("web-imprecise");
    }
    return {
      offset,
      uncertainty: Math.min(uncertainty, clockConfig.maxWebUncertainty),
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

/**
 * true, wenn der Abgleich laut gemeldet werden muss (L5). Den Alarm bestimmt das Ergebnis (U1, D-061 a): wirksame
 * Unsicherheit über `clockAlarmUncertainty`, die PC-Uhr als Quelle oder eine Warnung der Stufe `alarm`. Eine verworfene
 * NTP-Messung (`ntp-imprecise`) allein ist kein Alarm, solange die Web-Uhr genau genug ist (keine Alarmmüdigkeit).
 */
export function clockNeedsAlarm(sync: Pick<ClockSync, "warnings"> & Partial<Pick<ClockSync, "uncertainty" | "source">>): boolean {
  return sync.warnings.some((warning) => clockWarningLevels[warning] === "alarm") ||
    sync.source === "local" ||
    (sync.uncertainty !== undefined && sync.uncertainty > clockConfig.clockAlarmUncertainty);
}

/** Warnungen, die Nutzer sehen müssen (`alarm` und `notice`), in fester Reihenfolge. */
export function visibleClockWarnings(sync: Pick<ClockSync, "warnings">): readonly ClockWarning[] {
  return sync.warnings.filter((warning) => clockWarningLevels[warning] !== "log");
}

/** Drift-Check (04 §4.2): true, wenn sich der Offset zwischen zwei Messungen um mehr als die Schwelle ändert. */
export function driftExceeded(previous: Pick<ClockSync, "offset">, current: Pick<ClockSync, "offset">): boolean {
  if (!Number.isFinite(previous.offset) || !Number.isFinite(current.offset)) {
    throw new RangeError("Invalid clock values");
  }
  return Math.abs(current.offset - previous.offset) > clockConfig.driftWarnThreshold;
}

/**
 * Feuerzeitpunkt auf der lokalen Uhr: Öffnung in Serverzeit, minus Offset und Hinweg, plus Unsicherheit und
 * Ankunftsversatz (D-052 (2)(a)). Ohne Angabe `arrivalOffsetMax` (+20 ms, Ankunft am Anker): Der Standard je Auftrag
 * (−2 s, D-348) gilt nur über `jobArrivalOffset`, damit eine Hülle, die den Versatz nicht durchreicht, den Anker nie
 * still verschiebt.
 */
export function fireAt(
  opensAt: number,
  { offset, trip, uncertainty }: Pick<ClockSync, "offset" | "trip" | "uncertainty">,
  arrivalOffset: number = clockConfig.arrivalOffsetMax,
): number {
  if (![opensAt, offset, trip, uncertainty].every(Number.isFinite) || trip < 0 || uncertainty < 0) {
    throw new RangeError("Invalid clock values");
  }
  if (!Number.isFinite(arrivalOffset) || arrivalOffset < -engineConfig.openingSendLead) {
    throw new RangeError("arrivalOffset outside the opening send lead");
  }
  return opensAt - offset - trip / 2 + uncertainty + arrivalOffset;
}

/** Grund, warum ein Vorlauf je Auftrag nicht zulässig ist (LB-VORLAUF, D-346); Texte nur in der Oberfläche (P-004). */
export type ArrivalOffsetIssue = "invalid" | "too-early" | "too-late";

/** Zulässiger Bereich des Ankunftsversatzes je Auftrag in Sekunden: −openingSendLead (−3 s) bis `arrivalOffsetMax` (+20 ms). */
export const arrivalOffsetRange = { min: -engineConfig.openingSendLead, max: clockConfig.arrivalOffsetMax } as const;

/**
 * LB-VORLAUF (D-346): Prüft einen Ankunftsversatz je Auftrag. `undefined`/`null` = Standard (zulässig). Früher als
 * −openingSendLead verletzte die Zählfenster-Invariante, später als `arrivalOffsetMax` verschöbe die Ankunft hinter +20 ms.
 */
export function arrivalOffsetIssue(value: unknown): ArrivalOffsetIssue | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "invalid";
  }
  if (value < arrivalOffsetRange.min) {
    return "too-early";
  }
  return value > arrivalOffsetRange.max ? "too-late" : null;
}

/** Wirksamer Ankunftsversatz eines Auftrags: ohne Angabe der Standard; unzulässig → laut (RangeError, L5). */
export function jobArrivalOffset(value: number | null | undefined): number {
  const issue = arrivalOffsetIssue(value);
  if (issue !== null) {
    throw new RangeError(`arrivalOffset ${String(value)} unzulässig (${issue}), erlaubt ${arrivalOffsetRange.min} … ${arrivalOffsetRange.max} s`);
  }
  return value ?? clockConfig.arrivalOffset;
}

/** Messwerte für den adaptiven Modus: Ladezeit eines Keepalive- bzw. Mess-Reloads und RTT, beides in Sekunden. */
export interface ArrivalSample {
  readonly loadTime: number;
  readonly rtt: number;
}

/** Parameter des Ankunftsversatzes (Ausschnitt aus `clockConfig`). */
export interface ArrivalConfig {
  readonly arrivalOffsetMax: number;
  readonly adaptiveArrival: boolean;
  readonly adaptiveThreshold: number;
  readonly adaptiveLeadShare: number;
  readonly adaptiveMaxLead: number;
  readonly adaptiveSendLead: number;
}

/**
 * Adaptiver Ankunftsversatz (D-052 (2)(b)), eigenständiger Modus neben dem festen Standard: ohne Freischaltung oder
 * Messung +20 ms (`arrivalOffsetMax`). Mit Freischaltung und Verarbeitungszeit (Ladezeit − RTT) über der Schwelle ein
 * Vorlauf von min(Anteil × Ladezeit, adaptiveMaxLead, adaptiveSendLead), sonst +20 ms. Ungültige Messung → +20 ms.
 * D-347/D-349 A1: bitgenau wie vor LB-VORLAUF; weder `openingSendLead` 3 s noch der Standard −2 s (D-348) verändern ihn.
 * (Sonst lieferte er bei kurzer Verarbeitungszeit mehr Vorlauf als bei langer.) Ihn einzuschalten ist Stufe 2.
 */
export function adaptiveArrivalOffset(
  sample: ArrivalSample | null,
  config: ArrivalConfig = clockConfig,
  sendLead: number = config.adaptiveSendLead,
): number {
  if (!config.adaptiveArrival || !sample || !Number.isFinite(sample.loadTime) || !Number.isFinite(sample.rtt) ||
    sample.loadTime < 0 || sample.rtt < 0) {
    return config.arrivalOffsetMax;
  }
  if (sample.loadTime - sample.rtt <= config.adaptiveThreshold) {
    return config.arrivalOffsetMax;
  }
  return -Math.min(config.adaptiveLeadShare * sample.loadTime, config.adaptiveMaxLead, sendLead);
}
