import { clockConfig } from "../config.js";
import type { Clock, EngineEventSink, HttpDateSample, Logger, NtpSample, TimeTransport } from "../ports.js";
import {
  clockNeedsAlarm, combineClockSamples, driftExceeded, fireAt, httpDateBounds, visibleClockWarnings, type ClockSync, type ClockWarning,
} from "./clock-math.js";
import type { Opening } from "../lpis/opening.js";
import { originMatches, type ClockProbe } from "./clock-probe.js";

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
  /** Bei `truncated`: gerechnet mit den bisherigen Stichproben (`samples`) oder mit der letzten Messung (`last`). */
  readonly fallback?: "samples" | "last";
}

/**
 * Uhrabgleich nach 04 §4: Grundstichproben im Abstand von ~60 ms, danach Sekundenkanten-Messung
 * (Bisektion der Mittelpunkt-Schranke) und NTP; Drift-Check gegen die vorige Messung.
 */
export class ClockService {
  private last: MeasuredSync | null = null;

  constructor(
    private readonly clock: Clock,
    private readonly transport: TimeTransport,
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
  async current(signal?: AbortSignal): Promise<MeasuredSync> {
    const last = this.last;
    if (last && this.clock.now() - last.measuredAt < clockConfig.maxSyncAge) {
      return last;
    }
    return this.measure(Number.POSITIVE_INFINITY, signal);
  }

  /**
   * `deadline` (Engine-Uhr, PR-26 I1): Ab der Frist startet keine neue Stichprobe mehr; eine laufende endet über die
   * Zeitgrenze des Transports. Dann wird mit den bisherigen Stichproben gerechnet, ohne HTTP-Stichprobe mit der letzten
   * gültigen Messung (`truncated`). Ohne Frist misst der Dienst wie bisher vollständig.
   *
   * `signal` (LB-40c-A-N4, OR-HOST §3): Alle Aufträge, die auf diese Messung warten, sind gestoppt. Ab dann startet keine
   * Stichprobe mehr (eine laufende endet normal); das Ergebnis wird weder gespeichert noch gemeldet (`clock.measure-stopped`).
   */
  async measure(deadline = Number.POSITIVE_INFINITY, signal?: AbortSignal): Promise<MeasuredSync> {
    let truncated = false;
    /** Darf eine Stichprobe, die erst um `at` beginnt, noch starten? Sonst ist die Messung abgeschnitten. */
    const within = (at: number): boolean => {
      if (signal?.aborted !== true && at < deadline && this.clock.now() < deadline) {
        return true;
      }
      truncated = true;
      return false;
    };
    const httpSamples: HttpDateSample[] = [];
    const take = async () => {
      const result = await this.transport.measureHttpDate(this.probe);
      if (result.ok) {
        httpSamples.push(result.value);
      }
    };

    let next = this.clock.now();
    for (let index = 0; index < clockConfig.httpSamples; index++) {
      if (!within(next)) {
        break;
      }
      await this.clock.sleepUntil(next);
      // GP17 I1b: Frist auch nach dem Schlafen prüfen (verspätetes Aufwachen startet keine Stichprobe mehr).
      if (!within(this.clock.now())) {
        break;
      }
      next = this.clock.now() + clockConfig.httpSpacing;
      await take();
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
      if (!within(edge - center - halfTrip)) {
        break;
      }
      await this.clock.sleepUntil(edge - center - halfTrip);
      if (!within(this.clock.now())) {
        break;
      }
      await take();
    }

    const ntpSamples: NtpSample[] = [];
    for (let attempt = 0; attempt < clockConfig.ntpAttempts && this.ntpServers.length > 0 && !truncated && within(this.clock.now()); attempt++) {
      const server = this.ntpServers[attempt % this.ntpServers.length];
      const result = server === undefined ? null : await this.transport.measureNtp(server);
      if (result?.ok) {
        ntpSamples.push(result.value);
      }
    }

    // GP17 I1b: Hat die letzte Stichprobe die Frist überschritten, ist die Messung ebenfalls abgeschnitten (laut).
    if (Number.isFinite(deadline) && this.clock.now() >= deadline) {
      truncated = true;
    }
    const previous = this.last;
    if (signal?.aborted === true) {
      // Niemand wartet mehr: nichts speichern, nichts melden (keine halbe Messung als „letzte gültige“).
      this.logger?.log("clock.measure-stopped", { httpSamples: httpSamples.length, ntpSamples: ntpSamples.length });
      const partial = combineClockSamples(httpSamples, ntpSamples);
      return previous !== null
        ? { ...previous, truncated: true, fallback: "last" }
        : { ...partial, measuredAt: this.clock.now(), tripOrigin: null, truncated: true, fallback: "samples" };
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
      measuredAt: this.clock.now(),
      tripOrigin: tripMeasured ? this.probe.origin : null,
      ...(truncated ? { truncated: true as const, fallback: "samples" as const } : {}),
    };
    if (truncated) {
      this.logger?.log("clock.measure-truncated", { httpSamples: httpSamples.length, ntpSamples: ntpSamples.length, fallback: "samples" });
    }
    this.last = measured;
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
