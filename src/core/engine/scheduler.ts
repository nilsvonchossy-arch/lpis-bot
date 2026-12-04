import type { MeasuredSync } from "../clock/clock-service.js";
import { engineConfig } from "../config.js";
import type { Clock, EngineEventSink, Logger, PageAdapter, Result } from "../ports.js";
import { initialJobState, planPointConflicts, type JobPhase } from "./job-machine.js";
import { FireGates, type FireGateHandle } from "./fire-gate.js";
import { runJob, type JobClock, type JobRunnerDeps, type JobRunReport, type JobSpec, type JobTimeline } from "./job-runner.js";
import { SessionBrake } from "./session-brake.js";
import type { SessionManager } from "./session-manager.js";

export interface SchedulerDeps {
  readonly clock: Clock;
  readonly session: SessionManager;
  readonly clockService: JobClock;
  /** Erzeugt einen eigenen Tab (PageAdapter) für einen Auftrag; auch nach einem Tab-Absturz (AC-29). */
  readonly createPage: (jobId: string) => PageAdapter;
  readonly sink?: EngineEventSink;
  readonly logger?: Logger;
  readonly timeline?: JobTimeline;
}

/**
 * Geteilte Uhrmessung: Gleichzeitige `measure`-Aufrufe mehrerer Aufträge teilen sich eine Messung (eine
 * Stichprobenserie statt zehn, L3), dadurch haben Aufträge derselben Öffnung dasselbe fireAt.
 */
export function sharedClock(inner: JobClock): JobClock {
  let pending: Promise<MeasuredSync> | null = null;
  const once = (start: () => Promise<MeasuredSync>) => {
    pending ??= start().finally(() => {
      pending = null;
    });
    return pending;
  };
  return {
    measure: () => once(() => inner.measure()),
    current: () => once(() => inner.current()),
    fireAt: (opensAt, sync, fireUrl) => inner.fireAt(opensAt, sync, fireUrl),
    waitPrecisely: (deadline) => inner.waitPrecisely(deadline),
  };
}

/**
 * Scheduler (04 §12, AC-10): bis zu `maxParallelJobs` Aufträge in einer Session, je Auftrag ein eigener Tab und eine
 * eigene async-Task; ein hängender Tab blockiert keinen anderen. Auslösereihenfolge bei gleicher Öffnung ist die
 * Reihenfolge von `add` (Platz i feuert i × `fireStagger` später, höchstens 9 ms). Die Ankunftsreihenfolge am Server
 * innerhalb dieser 1-ms-Staffel ist nicht garantiert (Browser und Netz können vertauschen, LB-16: job-3 kam 0,2 ms vor
 * job-2); das ist kein Fehler, nur die Auslösereihenfolge ist fest (Timeline `scheduler.fire-order`). D-049 a: eine
 * Session-Fehlerbremse für alle Tabs (`SessionBrake`). L6: Der Scheduler meldet jedem
 * JobRunner die anderen Aufträge, die denselben Planpunkt belegen; READY und „Jetzt anmelden“ sperren dann.
 */
export class Scheduler {
  private readonly jobs: { spec: JobSpec; phase: JobPhase }[] = [];

  constructor(private readonly deps: SchedulerDeps) {}

  add(spec: JobSpec): Result<void> {
    if (this.jobs.length >= engineConfig.maxParallelJobs) {
      return { ok: false, error: { code: "invalid-state", details: "too-many-jobs" } };
    }
    if (this.jobs.some((job) => job.spec.id === spec.id)) {
      return { ok: false, error: { code: "invalid-state", details: "duplicate-job" } };
    }
    this.jobs.push({ spec, phase: initialJobState.phase });
    return { ok: true, value: undefined };
  }

  /** Andere Aufträge, die den Planpunkt von `spec` belegen (L6). */
  conflictsFor(spec: Pick<JobSpec, "id" | "sppId">): string[] {
    return planPointConflicts(this.jobs.map(({ spec: other, phase }) => ({ id: other.id, sppId: other.sppId, phase })), spec);
  }

  phaseOf(jobId: string): JobPhase | undefined {
    return this.jobs.find((job) => job.spec.id === jobId)?.phase;
  }

  /** Startet alle Aufträge gleichzeitig; `each` liefert je Auftrag sein eigenes Ergebnis, `all` alle zusammen. */
  run(): {
    readonly each: ReadonlyMap<string, Promise<JobRunReport>>;
    readonly all: Promise<ReadonlyMap<string, JobRunReport>>;
    readonly fireGates: FireGates;
  } {
    const clockService = sharedClock(this.deps.clockService);
    const brake = new SessionBrake();
    // D-109 (AC-10): ein Wartepunkt je Öffnung für alle Aufträge dieser Session, Platz = Reihenfolge von `add`.
    const fireGates = new FireGates({
      clock: this.deps.clock,
      waitPrecisely: (deadline) => clockService.waitPrecisely(deadline),
      ...(this.deps.logger ? { logger: this.deps.logger } : {}),
    });
    const each = new Map<string, Promise<JobRunReport>>();
    this.deps.logger?.log("scheduler.fire-order", {
      order: this.jobs.map(({ spec }) => spec.id).join(","),
      staggerMs: engineConfig.fireStagger * 1000,
      // Fest ist die Auslösereihenfolge; die Ankunft am Server darf innerhalb der Staffel vertauscht sein (kein Fehler).
      arrivalOrderGuaranteed: false,
    });
    this.jobs.forEach((job, index) => {
      const { spec } = job;
      // In einer eigenen Task gestartet, damit auch ein synchroner Fehler (z. B. in createPage) nur diesen Auftrag trifft.
      const report = Promise.resolve().then(() => {
        // Wartepunkt nur durchgereicht; job-runner nutzt ihn ab LB-40b (bis dahin waitPrecisely mit fireOffset).
        const deps: JobRunnerDeps & { readonly fireGate: FireGateHandle } = {
          fireGate: fireGates.forJob(index),
          clock: this.deps.clock,
          page: this.deps.createPage(spec.id),
          session: this.deps.session,
          clockService,
          ...(this.deps.sink ? { sink: this.deps.sink } : {}),
          ...(this.deps.logger ? { logger: this.deps.logger } : {}),
          ...(this.deps.timeline ? { timeline: this.deps.timeline } : {}),
          conflicts: () => this.conflictsFor(spec),
          fireOffset: index * engineConfig.fireStagger,
          onPhase: (phase) => {
            job.phase = phase;
          },
          recreatePage: () => this.deps.createPage(spec.id),
          brake,
        };
        return runJob(spec, deps);
      }).catch((error: unknown): JobRunReport => {
        // Letztes Netz: runJob fängt eigene Ausnahmen; hier nur, was davor scheitert (z. B. createPage).
        this.deps.logger?.log("scheduler.job-failed", { job: spec.id, error: error instanceof Error ? error.message : String(error) });
        try {
          this.deps.sink?.report({ kind: "notify", source: "job", jobId: spec.id, level: "alarm", code: "job.attention.exception" });
        } catch {
          // Der Empfänger darf andere Aufträge nicht stören.
        }
        return { state: { ...initialJobState, phase: job.phase }, phases: [], fire: null };
      });
      each.set(spec.id, report);
    });
    const all = Promise.all([...each].map(async ([id, report]) => [id, await report] as const)).then((entries) => new Map(entries));
    return { each, all, fireGates };
  }
}
