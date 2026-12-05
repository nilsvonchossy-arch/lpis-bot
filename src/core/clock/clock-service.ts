import { clockConfig } from "../config.js";
import {
  deadlineAt, expired, operationLimit, type Clock, type Deadline, type EngineEventSink, type HttpDateSample,
  type Logger, type NtpSample, type OperationLimit, type Result,
} from "../ports.js";
import {
  clockNeedsAlarm, combineClockSamples, driftExceeded, fireAt, httpDateBounds, visibleClockWarnings, type ClockSync, type ClockWarning,
} from "./clock-math.js";
import type { Opening } from "../lpis/opening.js";
import { originMatches, type ClockProbe } from "./clock-probe.js";

/** Kürzere Messfenster werden für die Auswertung reserviert, statt noch eine Stichprobe zu beginnen. */
const minimumSampleBudgetMs = 50;
const openMeasurement = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/** Der Transport beendet die Stichprobe spätestens nach dem kleineren seiner Zeitgrenze und `limit.budgetMs`. */
export interface ClockTransport {
  measureHttpDate(probe: ClockProbe, limit: OperationLimit): Promise<Result<HttpDateSample>>;
  measureNtp(server: string, limit: OperationLimit): Promise<Result<NtpSample>>;
}

export interface MeasuredSync extends ClockSync {
  /** Zeitpunkt der Messung auf der Engine-Uhr. */
  readonly measuredAt: number;
  /**
   * Ursprung (Schema, Host, Port), gegen den `trip` gemessen wurde (D-037 b′); null, wenn keine HTTP-Laufzeit
   * gemessen wurde und `trip` der Rückfallwert ist.
   */
  readonly tripOrigin: string | null;
  /**
   * PR-26 I1 (LB-40c-A-N2): Die Messung wurde an ihrer Gesamtfrist abgebrochen. Gerechnet wurde mit den bisherigen
   * Stichproben bzw. (ohne HTTP-Stichprobe) mit der letzten gültigen Messung. Fehlt bei vollständiger Messung.
   */
  readonly truncated?: true;
  /** Bei `truncated`: bisherige Stichproben, letzte Messung oder PC-Uhr ohne Messwert. */
  readonly fallback?: "samples" | "last" | "no-fallback";
}

/** Die Frist ist abgelaufen, ohne dass für den Auftrag Messwerte vorliegen. */
export function noClockMeasurement(at: number): MeasuredSync {
  const local = combineClockSamples([], []);
  return {
    ...local,
    warnings: [...local.warnings, "trip-default"],
    measuredAt: at,
    tripOrigin: null,
    truncated: true,
    fallback: "no-fallback",
  };
}

/**
 * Uhrabgleich nach 04 §4: Grundstichproben im Abstand von ~60 ms, danach Sekundenkanten-Messung
 * (Bisektion der Mittelpunkt-Schranke) und NTP; Drift-Check gegen die vorige Messung.
 */
export class ClockService {
  private last: MeasuredSync | null = null;

  constructor(
    private readonly clock: Clock,
    private readonly transport: ClockTransport,
    /** Messziel; `fireAt` verlangt eine Kurs-URL mit demselben Ursprung (D-037 Auflage 2). */
    readonly probe: ClockProbe,
    private readonly ntpServers: readonly string[] = [],
    private readonly logger?: Logger,
    /** Empfänger der Uhrwarnungen (B8); die UI-Anzeige folgt in T2. */
    private readonly sink?: EngineEventSink,
  ) {}

  get latest(): MeasuredSync | null {
    return this.last;
  }

  /** Letzte Messung, wenn sie jünger als `maxSyncAge` ist, sonst eine neue. */
  current(deadline: Deadline, signal?: AbortSignal): Promise<MeasuredSync>;
  current(signal?: AbortSignal): Promise<MeasuredSync>;
  async current(deadlineOrSignal: Deadline | AbortSignal = openMeasurement, signal?: AbortSignal): Promise<MeasuredSync> {
    const hasDeadline = "at" in deadlineOrSignal;
    const deadline = hasDeadline ? deadlineOrSignal : openMeasurement;
    const last = this.last;
    const now = this.clock.now();
    if (last && !expired(deadline, now) && now - last.measuredAt < clockConfig.maxSyncAge) {
      return last;
    }
    return this.measure(deadline, hasDeadline ? signal : deadlineOrSignal);
  }

  /**
   * LB-CLK1 (D-207): Die Stichprobe erhält das Restbudget. Ihre Annahme wird auf der Engine-Uhr geprüft,
   * auch wenn der Transport eine gültige Antwort liefert. Bei Fristablauf laut mit bisherigen Werten weiter.
   * Wenn alle Aufträge gestoppt sind, endet die laufende Stichprobe normal. Es wird nichts gespeichert oder gemeldet.
   */
  measure(deadline: Deadline, signal?: AbortSignal): Promise<MeasuredSync>;
  /** Übergang für die Aufrufer auf c1800f1. Neue Aufrufe übergeben einen Deadline-Wert. */
  measure(deadline?: number, signal?: AbortSignal): Promise<MeasuredSync>;
  async measure(deadlineOrSeconds: Deadline | number = openMeasurement, signal?: AbortSignal): Promise<MeasuredSync> {
    const deadline = typeof deadlineOrSeconds === "number" ? deadlineAt(deadlineOrSeconds, "measure") : deadlineOrSeconds;
    let truncated = false;
    let lastSampleAt: number | undefined;
    const httpSamples: HttpDateSample[] = [];
    const ntpSamples: NtpSample[] = [];

    const sampleLimit = (at: number): OperationLimit | null => {
      const limit = operationLimit(deadline, at);
      if (signal?.aborted || limit.budgetMs <= minimumSampleBudgetMs) {
        truncated = true;
        return null;
      }
      return limit;
    };
    const take = async <Sample>(
      samples: Sample[], send: (limit: OperationLimit) => Promise<Result<Sample>>, at?: number,
    ): Promise<number | null> => {
      if (at !== undefined) {
        if (sampleLimit(Math.max(at, this.clock.now())) === null) return null;
        await this.clock.sleepUntil(at);
      }
      const startedAt = this.clock.now();
      const limit = sampleLimit(startedAt);
      if (limit === null) return null;
      const result = await send(limit);
      const acceptedAt = this.clock.now();
      if (expired(deadline, acceptedAt) || signal?.aborted) {
        truncated = true;
        return null;
      }
      if (result.ok) {
        samples.push(result.value);
        lastSampleAt = acceptedAt;
      }
      return startedAt;
    };
    const measureHttp = (at: number) => take(httpSamples, (limit) => this.transport.measureHttpDate(this.probe, limit), at);

    let next = this.clock.now();
    for (let index = 0; index < clockConfig.httpSamples; index++) {
      const startedAt = await measureHttp(next);
      if (startedAt === null) break;
      next = startedAt + clockConfig.httpSpacing;
    }

    for (let index = 0; index < clockConfig.edgeSamples && !truncated; index++) {
      const bounds = httpDateBounds(httpSamples, "midpoint").bounds;
      if (!bounds || (bounds.hi - bounds.lo) / 2 <= clockConfig.edgeTargetHalfWidth) {
        break;
      }
      // Sendezeit so wählen, dass der Server-Stempel bei der Schätzmitte genau auf eine Sekundenkante fällt.
      const center = (bounds.lo + bounds.hi) / 2;
      const halfTrip = median(httpSamples.map(({ t0, t1 }) => t1 - t0)) / 2;
      const earliest = this.clock.now() + halfTrip + clockConfig.edgeLead;
      const edge = Math.ceil(earliest + center);
      await measureHttp(edge - center - halfTrip);
    }

    for (let attempt = 0; attempt < clockConfig.ntpAttempts && this.ntpServers.length > 0 && !truncated; attempt++) {
      const server = this.ntpServers[attempt % this.ntpServers.length];
      if (server !== undefined) {
        await take(ntpSamples, (limit) => this.transport.measureNtp(server, limit));
      }
    }

    const finishedAt = this.clock.now();
    truncated ||= expired(deadline, finishedAt);
    const previous = this.last;
    const fallback = httpSamples.length + ntpSamples.length > 0 ? "samples" : "no-fallback";
    if (signal?.aborted === true) {
      // Niemand wartet mehr: nichts speichern, nichts melden (keine halbe Messung als „letzte gültige“).
      this.logger?.log("clock.measure-stopped", { httpSamples: httpSamples.length, ntpSamples: ntpSamples.length });
      const partial = combineClockSamples(httpSamples, ntpSamples);
      return previous !== null
        ? { ...previous, truncated: true, fallback: "last" }
        : { ...partial, measuredAt: lastSampleAt ?? finishedAt, tripOrigin: null, truncated: true, fallback };
    }
    if (truncated && httpSamples.length === 0 && previous !== null) {
      // Ohne neue HTTP-Stichprobe: mit der letzten gültigen Messung weiter (sie bleibt die gespeicherte Messung).
      this.logger?.log("clock.measure-truncated", { httpSamples: 0, ntpSamples: ntpSamples.length, fallback: "last" });
      return { ...previous, truncated: true, fallback: "last" };
    }
    const sync = combineClockSamples(httpSamples, ntpSamples);
    const drift = previous !== null && driftExceeded(previous, sync);
    // trip stammt nur dann aus einer Messung, wenn gültige HTTP-Stichproben vorliegen; sonst Rückfallwert (D-037 b′).
    const tripMeasured = httpDateBounds(httpSamples).trips.length > 0;
    const extra: ClockWarning[] = [...(drift ? ["clock-drift" as const] : []), ...(tripMeasured ? [] : ["trip-default" as const])];
    const measured: MeasuredSync = {
      ...sync,
      warnings: [...sync.warnings, ...extra],
      measuredAt: truncated ? lastSampleAt ?? finishedAt : finishedAt,
      tripOrigin: tripMeasured ? this.probe.origin : null,
      ...(truncated ? { truncated: true as const, fallback } : {}),
    };
    if (truncated) {
      this.logger?.log("clock.measure-truncated", { httpSamples: httpSamples.length, ntpSamples: ntpSamples.length, fallback });
    }
    // Ein Rückfall darf `current()` nicht als frischer Abgleich übergeben werden.
    if (!truncated) this.last = measured;
    this.logger?.log("clock.measured", {
      offset: measured.offset,
      uncertainty: measured.uncertainty,
      trip: measured.trip,
      source: measured.source,
      warnings: measured.warnings.join(","),
      httpSamples: httpSamples.length,
      ntpSamples: ntpSamples.length,
    });
    this.publish(measured);
    return measured;
  }

  /** Gibt die Warnungen jeder Messung nach außen; ein Fehler im Empfänger bricht die Messung nicht ab. */
  private publish(measured: MeasuredSync): void {
    try {
      this.sink?.report({
        kind: "clock-warnings",
        measuredAt: measured.measuredAt,
        warnings: measured.warnings,
        visible: visibleClockWarnings(measured),
        alarm: clockNeedsAlarm(measured),
      });
    } catch (error) {
      this.logger?.log("clock.sink-failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Feuerzeitpunkt für den Reload von `fireUrl` (D-037 b′, ersetzt Präzisierung b). `trip` gilt nur für den Ursprung,
   * gegen den er gemessen wurde; deshalb wirft fireAt bei fremdem Ursprung, unabhängig von der Quelle des Offsets
   * (web, ntp, ntp-clamped, local). Ohne trip-Messung (Rückfallwert) wirft es nicht; die Warnung `trip-default`
   * steht dann schon in der Messung (Port und Ergebnis) und wird hier zusätzlich protokolliert (L5).
   */
  fireAt(opensAt: Opening, sync: Pick<MeasuredSync, "offset" | "trip" | "uncertainty" | "tripOrigin">, fireUrl: string): number {
    if (sync.tripOrigin === null) {
      this.logger?.log("clock.trip-default", { fireUrl });
    } else if (!originMatches(sync.tripOrigin, fireUrl)) {
      throw new RangeError("Clock trip was measured against a different host");
    }
    return fireAt(opensAt, sync);
  }

  /**
   * Präzises Warten (04 §4.3): grob schlafen bis `deadline − spinLead`, dann aktiv auf der monotonen Uhr warten.
   * Gibt die tatsächliche Verspätung in Sekunden zurück.
   */
  async waitPrecisely(deadline: number): Promise<number> {
    if (!Number.isFinite(deadline)) {
      throw new RangeError("Invalid deadline");
    }
    await this.clock.sleepUntil(deadline - clockConfig.spinLead);
    let now = this.clock.now();
    while (now < deadline) {
      now = this.clock.now();
    }
    return now - deadline;
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.ceil(sorted.length / 2) - 1];
  return upper === undefined || lower === undefined ? clockConfig.defaultTrip : (lower + upper) / 2;
}
