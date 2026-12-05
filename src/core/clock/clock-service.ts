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
  async current(): Promise<MeasuredSync> {
    const last = this.last;
    if (last && this.clock.now() - last.measuredAt < clockConfig.maxSyncAge) {
      return last;
    }
    return this.measure();
  }

  async measure(): Promise<MeasuredSync> {
    const httpSamples: HttpDateSample[] = [];
    const take = async () => {
      const result = await this.transport.measureHttpDate(this.probe);
      if (result.ok) {
        httpSamples.push(result.value);
      }
    };

    let next = this.clock.now();
    for (let index = 0; index < clockConfig.httpSamples; index++) {
      await this.clock.sleepUntil(next);
      next = this.clock.now() + clockConfig.httpSpacing;
      await take();
    }

    for (let index = 0; index < clockConfig.edgeSamples; index++) {
      const bounds = httpDateBounds(httpSamples, "midpoint").bounds;
      if (!bounds || (bounds.hi - bounds.lo) / 2 <= clockConfig.edgeTargetHalfWidth) {
        break;
      }
      // Sendezeit so wählen, dass der Server-Stempel bei der Schätzmitte genau auf eine Sekundenkante fällt.
      const center = (bounds.lo + bounds.hi) / 2;
      const halfTrip = median(httpSamples.map(({ t0, t1 }) => t1 - t0)) / 2;
      const earliest = this.clock.now() + halfTrip + clockConfig.edgeLead;
      const edge = Math.ceil(earliest + center);
      await this.clock.sleepUntil(edge - center - halfTrip);
      await take();
    }

    const ntpSamples: NtpSample[] = [];
    for (let attempt = 0; attempt < clockConfig.ntpAttempts && this.ntpServers.length > 0; attempt++) {
      const server = this.ntpServers[attempt % this.ntpServers.length];
      const result = server === undefined ? null : await this.transport.measureNtp(server);
      if (result?.ok) {
        ntpSamples.push(result.value);
      }
    }

    const sync = combineClockSamples(httpSamples, ntpSamples);
    const previous = this.last;
    const drift = previous !== null && driftExceeded(previous, sync);
    // trip stammt nur dann aus einer Messung, wenn gültige HTTP-Stichproben vorliegen; sonst Rückfallwert (D-037 b′).
    const tripMeasured = httpDateBounds(httpSamples).trips.length > 0;
    const extra: ClockWarning[] = [...(drift ? ["clock-drift" as const] : []), ...(tripMeasured ? [] : ["trip-default" as const])];
    const measured: MeasuredSync = {
      ...sync,
      warnings: [...sync.warnings, ...extra],
      measuredAt: this.clock.now(),
      tripOrigin: tripMeasured ? this.probe.origin : null,
    };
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
  fireAt(
    opensAt: Opening,
    sync: Pick<MeasuredSync, "offset" | "trip" | "uncertainty" | "tripOrigin">,
    fireUrl: string,
    arrivalOffset?: number,
  ): number {
    if (sync.tripOrigin === null) {
      this.logger?.log("clock.trip-default", { fireUrl });
    } else if (!originMatches(sync.tripOrigin, fireUrl)) {
      throw new RangeError("Clock trip was measured against a different host");
    }
    return fireAt(opensAt, sync, arrivalOffset);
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
