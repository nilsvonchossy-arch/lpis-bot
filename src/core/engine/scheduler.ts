import { noClockMeasurement, type MeasuredSync } from "../clock/clock-service.js";
import { arrivalOffsetIssue, jobArrivalOffset } from "../clock/clock-math.js";
import { engineConfig } from "../config.js";
import { deadlineAt, expired, type Clock, type Deadline, type EngineEventSink, type Logger, type PageAdapter, type Result } from "../ports.js";
import { initialJobState, planPointConflicts, transitionJob, type JobPhase } from "./job-machine.js";
import { FireGates } from "./fire-gate.js";
import { OpeningRegister, openingUncertaintyProblems } from "./opening-binding.js";
import { runJob, type JobClock, type JobRunnerDeps, type JobRunReport, type JobSpec, type JobTimeline } from "./job-runner.js";
import { safeLogger } from "./safe-logger.js";
import { openingKey, SessionBrake, type OpeningKey } from "./session-brake.js";
import { describeError } from "./describe-error.js";
import type { ClickMode } from "../lpis/click-signatures.js";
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
  /** Klickmodus der Tabs für die Signaturwarnung beim Scharfschalten (Standard `live`, LB-40c-A A4). */
  readonly clickMode?: ClickMode;
  /**
   * LB-40c-A-N4 (OR-HOST §3 b, D-193): jeder Phasenwechsel eines Auftrags, synchron im Übergang (FIRING vor der
   * Zulassung des ersten Feuer-Loads). Ein werfender Rückruf ändert den Ablauf nicht (Fehler nur im Log).
   */
  readonly onPhase?: (jobId: string, phase: JobPhase) => void;
}

/**
 * Geteilte Uhrmessung: Gleichzeitige `measure`-Aufrufe mehrerer Aufträge teilen sich eine Messung (eine
 * Stichprobenserie statt zehn, L3), dadurch haben Aufträge derselben Öffnung dasselbe fireAt.
 *
 * GP22 F3, OR-GP18 §2.2: Jeder Beitretende mit endlicher Frist wartet höchstens bis zu seiner eigenen Frist
 * und prüft das Ergebnis gegen die Engine-Uhr. Ohne frühere Messung erhält er einen gekennzeichneten
 * Rückfall auf die PC-Uhr. Die gemeinsame Messung läuft für die anderen Teilnehmer weiter.
 *
 * LB-40c-A-N4 (OR-HOST §3): Jeder Aufrufer kann sein Stopp-Signal mitgeben. Sind alle Aufrufer einer laufenden Messung
 * gestoppt, wird sie abgebrochen (keine weitere Stichprobe); ein Aufrufer ohne Signal hält sie am Leben.
 */
export function sharedClock(inner: JobClock, clock: Pick<Clock, "now" | "sleepUntil">, unsafeLogger?: Logger): JobClock {
  const logger = safeLogger(unsafeLogger);
  let pending: Promise<MeasuredSync> | null = null;
  let latest: MeasuredSync | null = null;
  let participants = new Set<{ readonly signal: AbortSignal | undefined }>();
  let control: AbortController | null = null;
  const join = (signal: AbortSignal | undefined) => {
    const group = participants;
    const entry = { signal };
    group.add(entry);
    const current = control;
    const check = () => {
      if (current === control && current !== null && !current.signal.aborted &&
        [...group].every((participant) => participant.signal?.aborted === true)) {
        logger?.log("clock.shared-stopped", { participants: group.size });
        current.abort();
      }
    };
    if (signal?.aborted) {
      check();
    } else {
      signal?.addEventListener("abort", check, { once: true });
    }
    return () => {
      signal?.removeEventListener("abort", check);
      group.delete(entry);
      check();
    };
  };
  const once = (start: (signal: AbortSignal) => Promise<MeasuredSync>, signal: AbortSignal | undefined, deadline: Deadline) => {
    if (pending !== null) return { shared: pending, leave: join(signal) };

    participants = new Set();
    const own = new AbortController();
    control = own;
    const leave = join(signal);
    try {
      pending = start(own.signal).then((result) => {
        if (!own.signal.aborted && !result.truncated && !expired(deadline, clock.now())) {
          latest = result;
        }
        return result;
      }).finally(() => {
        pending = null;
        control = null;
      });
      return { shared: pending, leave };
    } catch (error) {
      control = null;
      leave();
      throw error;
    }
  };
  const withDeadline = async (
    deadline: Deadline, start: (signal: AbortSignal) => Promise<MeasuredSync>, signal?: AbortSignal,
  ): Promise<MeasuredSync> => {
    // Den Rückfall vor dem Beitritt festhalten. Das gerade verspätet gelieferte Ergebnis zählt nicht dazu.
    const fallback = latest ?? inner.latest ?? null;
    const miss = () => {
      const recovery = fallback === null ? "no-fallback" : "last";
      const result: MeasuredSync = fallback === null
        ? noClockMeasurement(clock.now())
        : { ...fallback, truncated: true, fallback: "last" };
      logger?.log("clock.shared-deadline", { deadline: deadline.at, reason: deadline.reason, fallback: recovery });
      return result;
    };
    if (expired(deadline, clock.now())) return miss();

    const joining = pending !== null;
    const { shared, leave } = once(start, signal, deadline);
    const wake = joining && Number.isFinite(deadline.at) ? new AbortController() : null;
    try {
      // Der Uhrdienst begrenzt die eigene Messung und darf an ihrer Grenze rechtzeitige Teilstichproben auswerten.
      // Beide Pfade nehmen das Ergebnis in derselben Microtask-Tiefe an (Wartepunkt, D-109).
      const result = await (wake
        ? Promise.race([shared, clock.sleepUntil(deadline.at, wake.signal).then(() => null)])
        : Promise.race([shared]));
      if (result === null) return miss();
      // Der Startende kann an seiner Frist bereits geprüfte Teilstichproben erhalten. Ein Beitretender
      // darf nach seiner eigenen Frist auch diese gemeinsame Antwort nicht mehr übernehmen.
      return (!joining && result.truncated) || !expired(deadline, clock.now()) ? result : miss();
    } finally {
      wake?.abort();
      leave();
    }
  };
  return {
    measure: (deadline, signal) => withDeadline(deadline, (stop) => inner.measure(deadline, stop), signal),
    current: (deadline, signal) => withDeadline(deadline, (stop) => inner.current(deadline, stop), signal),
    fireAt: (opensAt, sync, fireUrl, arrivalOffset) => inner.fireAt(opensAt, sync, fireUrl, arrivalOffset),
    waitPrecisely: (deadline) => inner.waitPrecisely(deadline),
  };
}

/**
 * Scheduler (04 §12, AC-10): bis zu `maxParallelJobs` Aufträge in einer Session, je Auftrag ein eigener Tab und eine
 * eigene async-Task; ein hängender Tab blockiert keinen anderen. Auslösereihenfolge bei gleicher Öffnung ist die
 * Reihenfolge von `add`: Alle Aufträge einer Öffnung warten an einem gemeinsamen Wartepunkt (`FireGates`, D-109) und
 * werden nach einem Spin im selben Tick in Platzreihenfolge freigegeben (keine Zeitstaffel mehr, LB-40b). Die
 * Ankunftsreihenfolge am Server ist nicht garantiert (Browser und Netz können vertauschen, LB-16); das ist kein Fehler,
 * nur die Auslösereihenfolge ist fest (Timeline `scheduler.fire-order`). D-049 a: eine
 * Session-Fehlerbremse für alle Tabs (`SessionBrake`). L6: Der Scheduler meldet jedem
 * JobRunner die anderen Aufträge, die denselben Planpunkt belegen; READY und „Jetzt anmelden“ sperren dann.
 */
export class Scheduler {
  private readonly jobs: { spec: JobSpec; phase: JobPhase }[] = [];
  private readonly stopped = new Set<string>();
  /** E-031 (D-172): vergebene Plätze je Öffnung (beim Anlegen mit `opensAt`, sonst beim Scharfschalten). */
  private readonly openingSlots = new Map<OpeningKey, Set<string>>();
  /** Aufträge, deren Lauf gestartet und noch nicht beendet ist (ein Platz wird erst am Ende frei, kein sechster Schuss). */
  private readonly running = new Set<string>();
  /** OR-HOST §3: Stopp-Signal je Auftrag (weckt alle Wartestellen; Zulassung lehnt ab). */
  private readonly aborts = new Map<string, AbortController>();

  constructor(private readonly deps: SchedulerDeps) {}

  /**
   * Stopp durch den Nutzer (OR-HOST §3, D-191): wirkt sofort in jeder Phase. Wartestellen enden, die Zulassung lehnt
   * jede weitere Navigation ab, keine Erholung, kein Login-Fenster; der Wartepunkt lässt den Auftrag los. Eine schon
   * gesendete Anfrage läuft zu Ende, danach folgt nichts.
   */
  stop(jobId: string): void {
    this.stopped.add(jobId);
    this.aborts.get(jobId)?.abort();
    // PR-28 G3: Ein Auftrag, der noch nicht läuft, gibt seinen Platz sofort frei; ein laufender am Ende (siehe run).
    if (!this.running.has(jobId)) {
      this.release(jobId);
    }
  }

  /** PR-35 G-1: Ergebnis eines vor `run()` gestoppten Auftrags, ohne ihn zu starten. */
  private skipStopped(job: { spec: JobSpec; phase: JobPhase }, logger: Logger | undefined): JobRunReport {
    const { spec } = job;
    logger?.log("scheduler.job-skipped", { job: spec.id, reason: "stopped" });
    this.release(spec.id);
    const stopped = transitionJob({ ...initialJobState, phase: job.phase }, { type: "stop" });
    if (!stopped.ok) {
      return { state: { ...initialJobState, phase: job.phase }, phases: [], fire: null };
    }
    job.phase = stopped.state.phase;
    try {
      this.deps.onPhase?.(spec.id, job.phase);
    } catch (error) {
      logger?.log("scheduler.on-phase-failed", { job: spec.id, phase: job.phase, error: describeError(error) });
    }
    for (const effect of stopped.effects) {
      if (effect.type === "notify") {
        try {
          this.deps.sink?.report({ kind: "notify", source: "job", jobId: spec.id, level: effect.level, code: effect.code });
        } catch {
          // Der Empfänger darf andere Aufträge nicht stören.
        }
      }
    }
    return { state: stopped.state, phases: [stopped.state.phase], fire: null };
  }

  /** PR-28 G3: Plätze des Auftrags in allen Öffnungen freigeben (gestoppt bzw. beendet). */
  private release(jobId: string): void {
    for (const [key, slots] of this.openingSlots) {
      slots.delete(jobId);
      if (slots.size === 0) {
        this.openingSlots.delete(key);
      }
    }
  }

  add(spec: JobSpec): Result<void> {
    if (this.jobs.length >= engineConfig.maxParallelJobs) {
      return { ok: false, error: { code: "invalid-state", details: "too-many-jobs" } };
    }
    if (this.jobs.some((job) => job.spec.id === spec.id)) {
      return { ok: false, error: { code: "invalid-state", details: "duplicate-job" } };
    }
    // LB-VORLAUF (D-346): Vorlauf je Auftrag nur im Bereich −openingSendLead … Standard; laut abgelehnt (L5).
    const issue = arrivalOffsetIssue(spec.arrivalOffset);
    if (issue !== null) {
      safeLogger(this.deps.logger)?.log("scheduler.arrival-offset-invalid", { job: spec.id, issue });
      return { ok: false, error: { code: "invalid-state", details: `arrival-offset-${issue}` } };
    }
    // D-128: Alle Aufträge einer Öffnung teilen einen Anker. Ein anderer Vorlauf in derselben bekannten Öffnung ginge
    // still verloren; daher laut ablehnen (Alarm), bevor ein Platz vergeben wird.
    if (spec.opensAt != null) {
      const key = openingKey(spec.opensAt, spec.id);
      const own = jobArrivalOffset(spec.arrivalOffset);
      const other = this.jobs.find((job) => job.spec.opensAt != null && openingKey(job.spec.opensAt, job.spec.id) === key &&
        jobArrivalOffset(job.spec.arrivalOffset) !== own);
      if (other) {
        safeLogger(this.deps.logger)?.log("scheduler.arrival-mismatch", { job: spec.id, other: other.spec.id, own, theirs: jobArrivalOffset(other.spec.arrivalOffset) });
        try {
          this.deps.sink?.report({ kind: "notify", source: "job", jobId: spec.id, level: "alarm", code: "job.arrival-mismatch" });
        } catch {
          // Der Empfänger darf das Anlegen nicht stören; die Ablehnung steht im Ergebnis.
        }
        return { ok: false, error: { code: "invalid-state", details: "arrival-mismatch" } };
      }
    }
    // E-031: Mit bekannter Öffnung wird der Platz schon beim Anlegen vergeben; der 6. Auftrag wird laut abgelehnt.
    if (spec.opensAt != null && !this.claim(openingKey(spec.opensAt, spec.id), spec.id)) {
      safeLogger(this.deps.logger)?.log("scheduler.opening-full", { job: spec.id, limit: engineConfig.maxJobsPerOpening });
      try {
        this.deps.sink?.report({ kind: "notify", source: "job", jobId: spec.id, level: "alarm", code: "job.opening-full" });
      } catch {
        // Der Empfänger darf das Anlegen nicht stören; die Ablehnung steht im Ergebnis.
      }
      return { ok: false, error: { code: "invalid-state", details: "opening-full" } };
    }
    this.jobs.push({ spec, phase: initialJobState.phase });
    return { ok: true, value: undefined };
  }

  /**
   * Platz in einer Öffnung (E-031): höchstens `maxJobsPerOpening` Aufträge je OpeningKey, verschiedene Öffnungen bis
   * `maxParallelJobs`. Derselbe Auftrag belegt nur einen Platz. `now:`-Schlüssel sind je Auftrag eigen.
   */
  private claim(key: OpeningKey, jobId: string): boolean {
    const slots = this.openingSlots.get(key) ?? new Set<string>();
    if (!slots.has(jobId) && slots.size >= engineConfig.maxJobsPerOpening) {
      return false;
    }
    slots.add(jobId);
    this.openingSlots.set(key, slots);
    return true;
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
    /** Zählfenster und Anker je Öffnung (LB-51), nur lesend für Timeline und Tests. */
    readonly openings: OpeningRegister;
    /** Session-Bremse über alle Tabs (D-049 a), nur lesend für Timeline und Tests. */
    readonly brake: SessionBrake;
  } {
    // N6 (LB-40b-N3): ein werfender Logger blockiert weder den Start noch den Ausnahmeweg eines Auftrags.
    const logger = safeLogger(this.deps.logger);
    // OR-N3 §1.2: Invariante zu ε beim Start der Engine; falsch konfiguriert → laut, kein Auftrag startet.
    const problems = openingUncertaintyProblems();
    if (problems.length > 0) {
      logger?.log("scheduler.config-invalid", { problems: problems.join("; ") });
      throw new RangeError(`Engine-Konfiguration ungültig: ${problems.join("; ")}`);
    }
    const clockService = sharedClock(this.deps.clockService, this.deps.clock, logger);
    const brake = new SessionBrake();
    // D-109 (AC-10): ein Wartepunkt je Öffnung für alle Aufträge dieser Session, Platz = Reihenfolge von `add`.
    const fireGates = new FireGates({
      clock: this.deps.clock,
      waitPrecisely: (deadline) => clockService.waitPrecisely(deadline),
      ...(logger ? { logger } : {}),
    });
    // D-128/LB-51: ein Zählfenster und ein unveränderlicher Anker je Öffnung für alle Aufträge dieser Session.
    const openings = new OpeningRegister(this.deps.clock, logger, this.deps.sink);
    const each = new Map<string, Promise<JobRunReport>>();
    logger?.log("scheduler.fire-order", {
      order: this.jobs.map(({ spec }) => spec.id).join(","),
      // Feste Auslösereihenfolge über den Wartepunkt (Freigabe in Platzreihenfolge, keine Zeitstaffel); die Ankunft am
      // Server darf vertauscht sein (kein Fehler).
      arrivalOrderGuaranteed: false,
    });
    this.jobs.forEach((job, index) => {
      const { spec } = job;
      if (this.stopped.has(spec.id)) {
        // PR-35 G-1 (OR-HOST §3): vor dem Lauf gestoppt → nicht starten (kein Tab, kein Request, kein Platz, kein
        // `job.opening-full`). Endzustand über die Zustandsmaschine (stop → GAVE_UP, Info `job.stopped-by-user`).
        each.set(spec.id, Promise.resolve(this.skipStopped(job, logger)));
        return;
      }
      // In einer eigenen Task gestartet, damit auch ein synchroner Fehler (z. B. in createPage) nur diesen Auftrag trifft.
      this.running.add(spec.id);
      const abort = new AbortController();
      this.aborts.set(spec.id, abort);
      if (this.stopped.has(spec.id)) {
        abort.abort();
      }
      const report = Promise.resolve().then(() => {
        const deps: JobRunnerDeps = {
          stopSignal: abort.signal,
          fireGate: fireGates.forJob(index),
          openings,
          stopRequested: () => this.stopped.has(spec.id),
          clock: this.deps.clock,
          page: this.deps.createPage(spec.id),
          session: this.deps.session,
          clockService,
          ...(this.deps.sink ? { sink: this.deps.sink } : {}),
          ...(logger ? { logger } : {}),
          ...(this.deps.timeline ? { timeline: this.deps.timeline } : {}),
          conflicts: () => this.conflictsFor(spec),
          onPhase: (phase) => {
            job.phase = phase;
            try {
              this.deps.onPhase?.(spec.id, phase);
            } catch (error) {
              logger?.log("scheduler.on-phase-failed", { job: spec.id, phase, error: describeError(error) });
            }
          },
          recreatePage: () => this.deps.createPage(spec.id),
          brake,
          claimOpening: (key) => this.claim(key, spec.id),
          ...(this.deps.clickMode ? { clickMode: this.deps.clickMode } : {}),
        };
        return runJob(spec, deps);
      }).catch((error: unknown): JobRunReport => {
        // Letztes Netz: runJob fängt eigene Ausnahmen; hier nur, was davor scheitert (z. B. createPage).
        logger?.log("scheduler.job-failed", { job: spec.id, error: describeError(error) });
        try {
          this.deps.sink?.report({ kind: "notify", source: "job", jobId: spec.id, level: "alarm", code: "job.attention.exception" });
        } catch {
          // Der Empfänger darf andere Aufträge nicht stören.
        }
        return { state: { ...initialJobState, phase: job.phase }, phases: [], fire: null };
      }).finally(() => {
        // PR-28 G3: Ende des Auftrags → Plätze frei (auch nach Ausnahme).
        this.running.delete(spec.id);
        this.aborts.delete(spec.id);
        this.release(spec.id);
      });
      each.set(spec.id, report);
    });
    const all = Promise.all([...each].map(async ([id, report]) => [id, await report] as const)).then((entries) => new Map(entries));
    return { each, all, fireGates, openings, brake };
  }
}
