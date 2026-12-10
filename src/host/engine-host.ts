/**
 * Engine-Host (OR-SHELL §5, D-177, UI-3-H4): verbindet Kern, Store und Oberfläche im Hauptprozess.
 *
 * Ablage vorläufig in `src/host/` statt `src/main/`: Der Sperrtest (D-069, `tests/unit/engine-sperre.test.ts`) verbietet,
 * dass `src/main/**` die Anmelde-Engine erreicht, bis K1 abgenommen ist. Der Host ist deshalb noch nicht in `main.cts`
 * verdrahtet; die Integration nach der Engine-Endabnahme verschiebt ihn nach `src/main/` (reine Umbenennung).
 *
 * - Baut aus dem Kern `SessionManager` und je Öffnung einen `Scheduler`. Seitenadapter (H1), Session-Port (H2) und
 *   Uhr (H3) kommen als Schnittstellen herein; der Host kennt kein Electron und kein Netz (Tests mit Fakes, P-008).
 * - Eine Öffnung = ein Engine-Lauf: Wartepunkt (D-109), Zählfenster und Anker (D-128) sowie die Session-Bremse
 *   (D-049 a) gelten nur innerhalb eines `Scheduler.run()`. Deshalb sammelt der Host alle scharfen Aufträge einer Öffnung
 *   und startet ihren Lauf gemeinsam zum Startpunkt `opensAt − preflightBefore − keepaliveEvery` (erste Seite und
 *   Prüfung, danach Preflight wie bisher). Nach dem Start kann kein weiterer Auftrag dieser Öffnung beitreten
 *   (`opening-running`, laut statt eines zweiten, getrennten Laufs).
 * - Neustart (AC-14, S26): `restoreJob` aus dem Kern. Scharf mit Öffnung in der Zukunft → wieder scharf; verstrichen
 *   oder während FIRING beendet → MISSED mit Alarm. Es gibt nie einen automatischen Klick nach dem Neustart.
 * - Aufwachen (D-177): Laufende Aufträge entscheidet der Kern (Feuerfrist derselben Bindung, danach kein Request).
 *   Noch nicht gestartete Aufträge mit verstrichener Öffnung werden MISSED mit Alarm, nie nachträglich gestartet.
 * - Nie im Store, in Ereignissen oder Logs: Session-Pfad, Cookies, Passwörter, `code`/`state` (L4, AC-17).
 */
import { randomUUID } from "node:crypto";
import { engineConfig } from "../core/config.js";
import type { JobClock, JobSpec, JobTimeline } from "../core/engine/job-runner.js";
import {
  isTerminal, restoreJob, type JobEffect, type JobPhase, type JobState, type ValidationProblem,
} from "../core/engine/job-machine.js";
import { safeLogger } from "../core/engine/safe-logger.js";
import { Scheduler } from "../core/engine/scheduler.js";
import { SessionManager } from "../core/engine/session-manager.js";
import { clickSignatures, liveSignatureWarning } from "../core/lpis/click-signatures.js";
import { exactInstant } from "../core/lpis/opening.js";
import type { Clock, EngineEventSink, EngineNotice, Logger, PageAdapter, Result, SessionPort } from "../core/ports.js";
import {
  endReasonOf, isOutcomeNotice, toAppEvent, tooCloseSeconds, type AppCommands, type AppCommandType, type AppEvent, type AppReply, type AppSnapshot,
  type ClockView, type JobDraft, type JobHint, type JobView, type LimitsView, type NoticeLevel, type PlanView,
  type SessionView,
} from "../shared/app-bridge.js";
import type { AppStore, StoredJob } from "../main/store-app.js";
import { guards, isPlanView } from "../shared/ipc-contract.js";
import { resolveClickMode } from "./click-mode.js";
import { closedDetails, errorKind } from "./details.js";

export interface EngineHostDeps {
  /** Monotone Engine-Uhr (Unix-Sekunden). */
  readonly clock: Clock;
  /** PC-Uhr (Unix-Sekunden), nur für den Anzeige-Offset `serverOffset`. */
  readonly wallNow: () => number;
  /** H2: Session-Port (versteckte Prüfung, stiller Login). */
  readonly sessionPort: SessionPort;
  /** H3: Uhrabgleich (ClockService über den Electron-Transport). */
  readonly clockService: JobClock;
  /** H1: eigener Tab je Auftrag. */
  readonly createPage: (jobId: string) => PageAdapter;
  readonly store: Pick<AppStore, "readJobs" | "writeJobs" | "appendHistory">;
  /** Ereignisse an die Oberfläche (IPC prüft sie gegen den Vertrag). */
  readonly emit: (event: AppEvent) => void;
  readonly logger?: Logger;
  /**
   * Umgebung und LPIS-Basis-URL der Aufträge für den Klickmodus (OR-HOST §2): `fake` nur mit Testschalter und
   * Loopback-Basis (`resolveClickMode`), sonst `live`. Ohne Angabe gilt die Basis-URL der aktuellen Session.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly lpisBaseUrl?: string;
  readonly timeline?: JobTimeline;
  readonly newId?: () => string;
  /**
   * H2: sichtbares Login-Fenster öffnen. LB-HOST1-N7 (OR-HOST-D F2, D-307): `true` = Anmeldung im Fenster erfolgreich
   * zurückgekehrt. Nur Auslöser für genau einen stillen Versuch der Engine, keine Übernahme der sichtbaren Session.
   */
  readonly openLogin?: () => Promise<boolean | "busy" | void>;
  /** LB-OBS1: Log-Ordner öffnen (`shell.openPath`); `false` = konnte nicht geöffnet werden. */
  readonly openLogFolder?: () => Promise<boolean>;
  /** Studienplan laden (über H1/H2). */
  readonly loadPlan?: () => Promise<Result<PlanView>>;
  /** Nur Tests: Scheduler-Fabrik (Standard `new Scheduler`), um den Phasen-Rückruf gegen ein Fake zu prüfen. */
  readonly createScheduler?: (deps: SchedulerDepsWithPhase) => Scheduler;
  /** Standby (power.cts): `true`, sobald ein Auftrag scharf ist oder läuft; `false`, wenn keiner mehr. */
  readonly onActiveChange?: (active: boolean) => void;
  /**
   * GP24 G2: Rückfrage vor dem Löschen im Hauptprozess (nativer Dialog); `false` = Behalten → `cancelled`. Ohne sie
   * löscht der Host direkt (Tests, Klickdummy).
   */
  readonly confirmDelete?: (title: string) => Promise<boolean>;
  /**
   * D-250 (OR-ANSCHLUSS F5): Bestätigung „synthetische Signatur“ aus dem Hauptprozess (nativer Dialog, Standard
   * Abbrechen). Nur `true` heißt bestätigt. Fehlt sie, wird ein Auftrag mit synthetischer Signatur nie scharf.
   */
  readonly confirmSynthetic?: (title: string) => Promise<boolean>;
  /** T5 (UI-5b): Alarm-Treiber (`alarm-electron.ts`) für Bestätigung und Testalarm; ohne ihn `unavailable`. */
  readonly alarms?: { acknowledge(jobId: string | null): void; test(): void };
}

interface HostJob {
  id: string;
  sppId: string;
  title: string;
  groups: readonly string[];
  waitlist: JobDraft["waitlist"];
  opensAt: number | null;
  opensAtSource: JobView["opensAtSource"];
  /** LB-VORLAUF (D-348): eigener Vorlauf in Sekunden; `null`/fehlt = Standard `clockConfig.arrivalOffset`, −2 s. */
  arrivalOffset?: number | null;
  armedAt: number | null;
  phase: JobPhase;
  immediate: boolean;
  attention: JobView["attention"];
  outcome: JobView["outcome"];
  lastNotice: { readonly level: NoticeLevel; readonly code: string } | null;
  /** PR-44 M2: letzte Meldung dieses Laufs ohne `job.outcome.*` (Grund eines GAVE_UP); beim Start eines Laufs geleert. */
  reasonNotice?: { readonly level: NoticeLevel; readonly code: string } | null;
  /**
   * PR-31 M2 (Ersatz bis zum Kern-Rückruf): Der Lauf hat den frühesten Feuerzeitpunkt (Z.start) erreicht. Gespeichert wird
   * dann mindestens FIRING, damit ein Absturz beim Neustart `job.interrupted-while-firing` ergibt, nie `job.missed`.
   */
  firingFloor?: boolean;
}

/** Ein Engine-Lauf: alle Aufträge einer Öffnung (`opens:<opensAt>`) oder ein „Jetzt anmelden“ (`now:<id>`). */
interface Run {
  readonly key: string;
  readonly opensAt: number | null;
  readonly jobIds: string[];
  scheduler: Scheduler | null;
  /** Wecker-Generation: ein älterer Wecker startet den Lauf nicht mehr. */
  wake: number;
}

type Failure = { ok: false; error: Extract<AppReply<AppCommandType>, { ok: false }>["error"] };

const fail = (error: Failure["error"]): Failure => ({ ok: false, error });

/** Aktive Phasen vor dem Feuern; ab Z.start speichert der Host statt ihrer FIRING (PR-31 M2). */
const beforeFiring: ReadonlySet<JobPhase> = new Set(["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC"]);

/** Phasen-Rückruf des Kerns (OR-HOST §3 (b), LB-40c-A-N4): je Auftrag bei jedem Wechsel. */
export type PhaseCallback = (jobId: string, phase: JobPhase) => void;
type SchedulerDepsWithPhase = ConstructorParameters<typeof Scheduler>[0] & { readonly onPhase?: PhaseCallback };

export class EngineHost {
  readonly session: SessionManager;
  private readonly jobs = new Map<string, HostJob>();
  private readonly runs = new Map<string, Run>();
  private readonly lastSent = new Map<string, string>();
  /** GP32 F3: Fassung je Auftrag; jede Änderung zählt hoch. Löschen gilt nur für die bestätigte Fassung. */
  private readonly revisions = new Map<string, number>();

  private readonly logger: Logger | undefined;
  private sessionView: SessionView = { phase: "UNKNOWN", since: null };
  private clockView: ClockView = { measuredAt: null, warnings: [], visible: [], alarm: false, serverOffset: null };
  private plan: PlanView | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  private active = false;
  /**
   * LB-HOST1-N8 (GP74 F2, D-289): Das sichtbare Login-Fenster ist offen. Stilles und sichtbares Fenster schließen sich im
   * Host gegenseitig aus, vor beiden Fensterstarts (eine Partition `persist:wu`, nie zwei Login-Abläufe zugleich).
   */
  private visibleLoginOpen = false;

  constructor(private readonly deps: EngineHostDeps) {
    this.logger = safeLogger(deps.logger);
    const sink: EngineEventSink = { report: (notice) => this.onNotice(notice) };
    // Der SessionManager meldet nicht jeden Zustandswechsel (z. B. stiller Login erfolgreich); nach jedem Port-Ergebnis
    // gleicht der Host die Anzeige deshalb im nächsten Durchlauf der Ereignisschleife ab.
    const after = <T>(result: Promise<T>): Promise<T> => result.finally(() => setImmediate(() => this.syncSession()));
    const port: SessionPort = {
      check: () => after(Promise.resolve().then(() => deps.sessionPort.check())),
      silentLogin: (notAfter, clock, signal) => after(Promise.resolve().then(() => {
        if (this.visibleLoginOpen) {
          // GP74 F2: kein verstecktes Fenster, solange das sichtbare offen ist (laut über das Login-Ergebnis).
          this.logger?.log("host.silent-login-refused", { reason: "visible-login-open" });
          return { ok: false, error: { code: "busy", details: "visible-login-open" } } as const;
        }
        return deps.sessionPort.silentLogin(notAfter, clock, signal);
      })),
    };
    this.session = new SessionManager(port, sink, this.logger);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Zeit
  // -------------------------------------------------------------------------------------------------------------

  /** LPIS-Serverzeit (Schätzung) = Engine-Uhr + letzter gemessener Offset (ohne Messung 0). */
  private lpisNow(): number {
    return this.deps.clock.now() + (this.deps.clockService.latest?.offset ?? 0);
  }

  /** Engine-Zeitpunkt einer LPIS-Zeit. */
  private engineAt(lpis: number): number {
    return lpis - (this.deps.clockService.latest?.offset ?? 0);
  }

  private serverOffset(): number | null {
    const latest = this.deps.clockService.latest;
    return latest ? latest.offset + (this.deps.clock.now() - this.deps.wallNow()) : null;
  }

  /** Startpunkt des gemeinsamen Laufs einer Öffnung (Engine-Uhr). */
  private startAt(opensAt: number): number {
    return this.engineAt(opensAt) - engineConfig.preflightBefore - engineConfig.keepaliveEvery;
  }

  /** Öffnung gilt als verstrichen ab dem frühesten Rand des Zählfensters (Z.start = E − ε, OR-N3 §1.2). */
  private passed(opensAt: number): boolean {
    return opensAt - engineConfig.openingUncertainty <= this.lpisNow();
  }

  // -------------------------------------------------------------------------------------------------------------
  // Start und Neustart (AC-14)
  // -------------------------------------------------------------------------------------------------------------

  /** Liest den Store und stellt die Aufträge wieder her. Kein automatischer Klick: MISSED startet nichts. */
  async start(): Promise<void> {
    const read = await this.deps.store.readJobs();
    if (!read.ok) {
      // Unlesbar: nichts überschreiben (FileStore schreibt nicht über eine ungültige Datei), laut protokollieren.
      this.logger?.log("host.store-unreadable", { code: read.error.code, details: read.error.details ?? "" });
      return;
    }
    // Mit ε Vorlauf: eine Öffnung, deren Zählfenster schon begonnen hat, gilt als verstrichen (kein Feuern nach Neustart).
    const now = this.lpisNow() + engineConfig.openingUncertainty;
    for (const stored of read.value?.jobs ?? []) {
      // GP32 F4: Altbestand mit undarstellbarem Zeitpunkt → ohne Öffnung zurück in den Entwurf, laut (nie scharf).
      const representable = stored.opensAt === null || guards.instant(stored.opensAt);
      const job: HostJob = representable ? { ...stored, lastNotice: null }
        : { ...stored, opensAt: null, opensAtSource: null, armedAt: null, phase: isTerminal(stored.phase) ? stored.phase : "DRAFT", lastNotice: null };
      if (!representable) {
        this.logger?.log("host.opens-at-unrepresentable", { job: stored.id });
        this.notifyJob(job, "alarm", "job.guard-failed");
      }
      this.jobs.set(job.id, job);
      const restored = restoreJob(this.jobState(job), now);
      job.phase = restored.state.phase;
      job.immediate = restored.state.immediate;
      job.attention = this.attentionOf(restored.state.attention);
      if (job.phase === "MISSED") {
        job.armedAt = null;
      }
      this.applyEffects(job, restored.effects);
    }
    this.logger?.log("host.restored", { jobs: this.jobs.size });
    this.persist();
    this.updateActive();
    this.emitLimits();
  }

  private jobState(job: HostJob): JobState {
    return {
      phase: job.phase,
      opensAt: job.opensAt,
      immediate: job.immediate,
      attention: job.attention === null ? null : { ...job.attention, from: "ARMED" },
      outcome: job.outcome === null ? null : { lv: job.outcome.lv, position: job.outcome.position, alert: job.outcome.alert },
      clicksByGroup: {},
    };
  }

  private applyEffects(job: HostJob, effects: readonly JobEffect[]): void {
    for (const effect of effects) {
      if (effect.type === "notify") {
        this.notifyJob(job, effect.level, effect.code);
      } else if (effect.type === "start-schedule" && job.opensAt !== null) {
        this.schedule(job, job.opensAt);
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Befehle der Oberfläche
  // -------------------------------------------------------------------------------------------------------------

  async invoke<C extends AppCommandType>(type: C, payload: AppCommands[C]["payload"]): Promise<AppReply<C>> {
    let reply: Result<unknown, Failure["error"]>;
    try {
      reply = await this.dispatch(type, payload as never);
    } catch (error) {
      // PR-31 H1: nie ein roher Fehlertext an den Renderer, nur ein geschlossener Code.
      this.logger?.log("host.command-failed", { type, error: errorKind(error) });
      reply = fail({ code: "unavailable" });
    }
    this.refresh();
    return reply as AppReply<C>;
  }

  private async dispatch(type: AppCommandType, payload: { id?: string; draft?: JobDraft; jobId?: string | null }): Promise<Result<unknown, Failure["error"]>> {
    switch (type) {
      case "app.snapshot":
        return { ok: true, value: this.snapshot() };
      case "job.create":
        return this.create(payload.draft as JobDraft);
      case "job.update":
        return this.update(payload.id as string, payload.draft as JobDraft);
      case "job.delete":
        return this.remove(payload.id as string);
      case "job.arm":
        return this.arm(payload.id as string, (payload as AppCommands["job.arm"]["payload"]).revision ?? null);
      case "job.disarm":
      case "job.stop":
        return this.disarm(payload.id as string, type === "job.stop");
      case "job.runNow":
        return this.runNow(payload.id as string);
      case "app.openLogFolder":
        if (!this.deps.openLogFolder) return fail({ code: "unavailable" });
        return (await this.deps.openLogFolder()) ? { ok: true, value: {} } : fail({ code: "unavailable" });
      case "session.openLogin":
        if (!this.deps.openLogin) return fail({ code: "unavailable" });
        if (this.session.silentAttemptRunning || this.visibleLoginOpen) {
          // GP74 F2 (D-289): Während eines stillen Versuchs (oder eines schon offenen Fensters) öffnet sich kein
          // sichtbares Fenster; laut ablehnen.
          this.logger?.log("host.open-login-refused", { reason: this.visibleLoginOpen ? "visible-login-open" : "silent-attempt" });
          // PR-65h G-13: eigener Text für den Klick bei schon offenem sichtbarem Fenster.
          const code = this.visibleLoginOpen ? "session.login-window-open" : "session.login-busy";
          this.onNotice({ kind: "notify", source: "session", jobId: null, level: "alarm", code });
          return fail({ code: "unavailable" });
        }
        let returned: boolean | "busy" | void;
        this.visibleLoginOpen = true;
        try {
          returned = await this.deps.openLogin();
        } finally {
          this.visibleLoginOpen = false;
        }
        if (returned === "busy") {
          // LB-HOST1-F2V: Electron hält das versteckte Fenster noch (Port nicht bestätigt beendet) → kein sichtbares Fenster.
          this.logger?.log("host.open-login-refused", { reason: "hidden-login-open" });
          this.onNotice({ kind: "notify", source: "session", jobId: null, level: "alarm", code: "session.login-busy" });
          this.syncSession();
          return fail({ code: "unavailable" });
        }
        if (returned === true) {
          // Nur Auslöser für genau einen zugelassenen stillen Versuch (D-307); eine Ablehnung meldet der Manager laut.
          this.session.appLoginReturned(this.deps.clock);
        }
        this.syncSession();
        return { ok: true, value: this.sessionView };
      case "plan.load": {
        if (!this.deps.loadPlan) return fail({ code: "unavailable" });
        const loaded = await this.deps.loadPlan();
        if (!loaded.ok) return fail({ code: "unavailable" });
        // GP24 G1: Grenzen (Listenlängen, darstellbare Zeitpunkte) vor der Übernahme in den Host-Zustand; laut, ohne Werte.
        if (!isPlanView(loaded.value)) {
          this.logger?.log("host.plan-rejected", {});
          return fail({ code: "unavailable" });
        }
        this.plan = loaded.value;
        this.emit({ type: "plan.updated", plan: loaded.value });
        return { ok: true, value: loaded.value };
      }
      case "alarm.acknowledge":
        if (!this.deps.alarms) return fail({ code: "unavailable" });
        this.deps.alarms.acknowledge(payload.jobId ?? null);
        return { ok: true, value: {} };
      case "alarm.test":
        if (!this.deps.alarms) return fail({ code: "unavailable" });
        this.deps.alarms.test();
        return { ok: true, value: {} };
    }
  }

  /** Aufträge, die scharf sind oder in einem Lauf stehen (Standby, Strom-/Netzhinweise). */
  activeCount(): number {
    return [...this.jobs.values()].filter((job) => this.isActive(job)).length;
  }

  snapshot(): AppSnapshot {
    return {
      jobs: [...this.jobs.values()].map((job) => this.view(job)),
      session: this.sessionView,
      clock: this.clockView,
      limits: this.limits(),
      plan: this.plan,
    };
  }

  private create(draft: JobDraft): Result<JobView, Failure["error"]> {
    if (!this.representable(draft)) return fail({ code: "invalid-payload" });
    const id = this.deps.newId?.() ?? `job-${randomUUID()}`;
    const job: HostJob = {
      id, ...this.fromDraft(draft), armedAt: null, phase: "DRAFT", immediate: false, attention: null, outcome: null,
      lastNotice: null,
    };
    this.jobs.set(id, job);
    this.persist();
    return { ok: true, value: this.changed(job) };
  }

  private fromDraft(draft: JobDraft): Pick<HostJob, "sppId" | "title" | "groups" | "waitlist" | "opensAt" | "opensAtSource" | "arrivalOffset"> {
    const point = this.plan?.planPoints.find((candidate) => candidate.sppId === draft.sppId);
    return {
      sppId: draft.sppId,
      title: point?.title ?? draft.sppId,
      groups: [...draft.groups],
      waitlist: draft.waitlist,
      opensAt: draft.opensAt,
      opensAtSource: draft.opensAt === null ? null : point?.opensAt === draft.opensAt ? "page" : "manual",
      arrivalOffset: draft.arrivalOffset ?? null,
    };
  }

  /** Aktiv = scharf (wartet auf den Lauf) oder in einem Lauf. */
  private isActive(job: HostJob): boolean {
    return job.armedAt !== null || this.runOf(job.id) !== undefined;
  }

  private runOf(id: string): Run | undefined {
    return [...this.runs.values()].find((run) => run.jobIds.includes(id));
  }

  private idle(id: string): HostJob | Failure {
    const job = this.jobs.get(id);
    if (!job) return fail({ code: "unknown-job", id });
    if (this.isActive(job)) return fail({ code: "invalid-transition", phase: job.phase });
    return job;
  }

  /** GP32 F4: Auch ohne IPC-Prüfung (direkter Aufruf) nur darstellbare Zeitpunkte übernehmen. */
  private representable(draft: JobDraft): boolean {
    return draft.opensAt === null || guards.instant(draft.opensAt);
  }

  private touch(id: string): void {
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
  }

  private update(id: string, draft: JobDraft): Result<JobView, Failure["error"]> {
    if (!this.representable(draft)) return fail({ code: "invalid-payload" });
    const job = this.idle(id);
    if ("ok" in job) return job;
    this.touch(id);
    Object.assign(job, this.fromDraft(draft), { phase: "DRAFT", immediate: false, attention: null, outcome: null, lastNotice: null });
    this.persist();
    return { ok: true, value: this.changed(job) };
  }

  private async remove(id: string): Promise<Result<{ id: string }, Failure["error"]>> {
    const asked = this.idle(id);
    if ("ok" in asked) return asked;
    const confirmed = this.revisions.get(id) ?? 0;
    if (this.deps.confirmDelete && !(await this.deps.confirmDelete(asked.title))) return fail({ code: "cancelled" });
    // Während der Rückfrage gelöscht → unknown-job.
    if (!this.jobs.has(id)) return fail({ code: "unknown-job", id });
    // GP32 F3 / PR-55 H2: bearbeitet, gestartet (auch noch laufend) oder scharf und wieder entschärft → nicht die
    // bestätigte Fassung; nichts löschen. Vor der Laufprüfung, damit die Antwort den Grund nennt.
    if ((this.revisions.get(id) ?? 0) !== confirmed) {
      this.logger?.log("host.delete-stale", { job: id });
      return fail({ code: "stale" });
    }
    const job = this.idle(id);
    if ("ok" in job) return job;
    this.jobs.delete(id);
    this.revisions.delete(id);
    this.lastSent.delete(id);
    this.persist();
    this.emit({ type: "job.removed", id });
    this.emitLimits();
    return { ok: true, value: { id } };
  }

  /** Gemeinsame Prüfungen vor einem Start (L6, AC-10, D-172). */
  private admissible(job: HostJob, opensAt: number | null): Failure | null {
    const others = [...this.jobs.values()].filter((other) => other.id !== job.id && this.isActive(other));
    if (others.some((other) => other.sppId === job.sppId)) {
      const problems: ValidationProblem[] = ["plan-point-conflict"];
      return fail({ code: "guard-failed", problems });
    }
    if (others.length >= engineConfig.maxParallelJobs) {
      return fail({ code: "too-many-jobs", limit: engineConfig.maxParallelJobs });
    }
    if (opensAt !== null && others.filter((other) => !other.immediate && other.opensAt === opensAt).length >= engineConfig.maxJobsPerOpening) {
      this.logger?.log("host.opening-full", { job: job.id, limit: engineConfig.maxJobsPerOpening });
      this.notifyJob(job, "alarm", "job.opening-full");
      return fail({ code: "opening-full", opensAt, limit: engineConfig.maxJobsPerOpening });
    }
    return null;
  }

  /**
   * D-191: Im Live-Modus ohne erkundete Klicksignatur für eine Zielaktion des Auftrags (gleiche Regel wie der Kern beim
   * Scharfschalten, `liveSignatureWarning`). Der Klick bleibt im Kern gesperrt; hier geht es nur um Hinweis und Rückfrage.
   */
  private syntheticSignature(job: HostJob): boolean {
    const actions = job.waitlist === "none" ? (["register"] as const) : (["register", "waitlist"] as const);
    const mode = this.clickMode();
    return actions.some((action) => liveSignatureWarning(mode, action, clickSignatures) !== null);
  }

  /**
   * Scharf schalten. `revision`: die Fassung, die die Oberfläche zeigt (optional); weicht sie ab → `stale`. Mit
   * synthetischer Signatur im Live-Modus fragt der Hauptprozess je Scharfschalten nach (D-250); danach werden Fassung
   * und alle Vorbedingungen erneut geprüft. Abbruch oder geänderte Fassung → nicht scharf, Meldung `job.arm-cancelled`.
   */
  private async arm(id: string, revision: number | null = null): Promise<Result<JobView, Failure["error"]>> {
    const asked = this.armable(id, revision);
    if ("ok" in asked) return asked;
    if (this.syntheticSignature(asked)) {
      const seen = this.revisions.get(id) ?? 0;
      const confirmed = this.deps.confirmSynthetic ? (await this.deps.confirmSynthetic(asked.title)) === true : false;
      if (!confirmed) {
        this.logger?.log("host.arm-cancelled", { job: id, reason: "not-confirmed" });
        this.notifyJob(asked, "info", "job.arm-cancelled");
        return fail({ code: "cancelled" });
      }
      // Während des Dialogs geändert, gelöscht, gestartet oder geplant: neu prüfen, sonst nicht scharf.
      const again = this.armable(id, seen);
      if ("ok" in again) {
        this.logger?.log("host.arm-cancelled", { job: id, reason: "changed" });
        const still = this.jobs.get(id);
        if (still) this.notifyJob(still, "info", "job.arm-cancelled");
        return again;
      }
      this.logger?.log("host.synthetic-confirmed", { job: id });
      return this.doArm(again);
    }
    return this.doArm(asked);
  }

  /** Alle Vorbedingungen fürs Scharfschalten; liefert den Auftrag oder den Fehler. */
  private armable(id: string, revision: number | null): HostJob | Failure {
    const job = this.idle(id);
    if ("ok" in job) return job;
    if (job.phase !== "DRAFT" && job.phase !== "READY" && job.phase !== "NEEDS_ATTENTION") {
      return fail({ code: "invalid-transition", phase: job.phase });
    }
    if (job.opensAt === null) {
      const problems: ValidationProblem[] = ["no-opening"];
      return fail({ code: "guard-failed", problems });
    }
    if (this.passed(job.opensAt)) {
      return fail({ code: "opening-passed", opensAt: job.opensAt });
    }
    if (this.runs.get(`opens:${job.opensAt}`)?.scheduler) {
      return fail({ code: "opening-running", opensAt: job.opensAt });
    }
    const refused = this.admissible(job, job.opensAt);
    if (refused) return refused;
    if (revision !== null && revision !== (this.revisions.get(id) ?? 0)) return fail({ code: "stale" });
    return job;
  }

  private doArm(job: HostJob): Result<JobView, Failure["error"]> {
    const id = job.id;
    if (job.opensAt === null) return fail({ code: "guard-failed", problems: ["no-opening"] });
    this.touch(id);
    Object.assign(job, { phase: "ARMED", armedAt: this.lpisNow(), immediate: false, attention: null, outcome: null, reasonNotice: null });
    this.schedule(job, job.opensAt);
    this.persist();
    this.updateActive();
    this.emitLimits();
    return { ok: true, value: this.changed(job) };
  }

  /**
   * Entschärfen bzw. Stoppen. Vor dem Lauf: zurück in den Entwurf (laut „nicht mehr scharf“). Im Lauf: `Scheduler.stop`;
   * der Kern verhindert damit jeden Request ab dem Wartepunkt (A3). ⚠️ Vorbereitungs-Loads davor laufen weiter, weil
   * der Kern keinen früheren Abbruch kennt (offener Punkt an worker-3).
   */
  private disarm(id: string, stop: boolean): Result<JobView, Failure["error"]> {
    const job = this.jobs.get(id);
    if (!job) return fail({ code: "unknown-job", id });
    const run = this.runOf(id);
    if (run?.scheduler) {
      run.scheduler.stop(id);
      this.logger?.log("host.stop-requested", { job: id, stop, phase: job.phase });
      return { ok: true, value: this.view(job) };
    }
    if (job.armedAt === null) {
      return fail({ code: "invalid-transition", phase: job.phase });
    }
    this.unschedule(job);
    Object.assign(job, { phase: "DRAFT", armedAt: null });
    this.notifyJob(job, "info", "job.disarmed");
    this.persist();
    this.updateActive();
    this.emitLimits();
    return { ok: true, value: this.changed(job) };
  }

  /** „Jetzt anmelden“ (AC-26): nur auf ausdrücklichen Nutzerwunsch, eigener Lauf ohne Öffnungszeit (Schlüssel `now:`). */
  private runNow(id: string): Result<JobView, Failure["error"]> {
    const job = this.idle(id);
    if ("ok" in job) return job;
    const refused = this.admissible(job, null);
    if (refused) return refused;
    // GP33 F3: jeder Lauf ist eine neue Fassung (Löschen nach dem Dialog nur bei unveränderter Fassung).
    this.touch(id);
    Object.assign(job, { phase: "PREFLIGHT", immediate: true, attention: null, outcome: null, reasonNotice: null });
    const run: Run = { key: `now:${id}`, opensAt: null, jobIds: [id], scheduler: null, wake: 0 };
    this.runs.set(run.key, run);
    this.startRun(run);
    this.persist();
    this.updateActive();
    return { ok: true, value: this.changed(job) };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Läufe je Öffnung
  // -------------------------------------------------------------------------------------------------------------

  private schedule(job: HostJob, opensAt: number): void {
    const key = `opens:${opensAt}`;
    let run = this.runs.get(key);
    if (!run) {
      run = { key, opensAt, jobIds: [], scheduler: null, wake: 0 };
      this.runs.set(key, run);
    }
    if (!run.jobIds.includes(job.id)) run.jobIds.push(job.id);
    job.armedAt ??= this.lpisNow();
    this.armWake(run);
  }

  private unschedule(job: HostJob): void {
    const run = this.runOf(job.id);
    if (!run || run.scheduler) return;
    run.jobIds.splice(run.jobIds.indexOf(job.id), 1);
    if (run.jobIds.length === 0) {
      run.wake += 1;
      this.runs.delete(run.key);
    }
  }

  /** Wecker bis zum Startpunkt; nach dem Aufwachen wird neu geprüft (Offset kann sich geändert haben). */
  private armWake(run: Run): void {
    if (run.opensAt === null || run.scheduler) return;
    // Verschlafen (Standby, verspäteter Timer): Öffnung verstrichen → MISSED, nie nachträglich starten (D-177, AC-14).
    if (this.passed(run.opensAt)) {
      this.missRun(run);
      return;
    }
    const generation = ++run.wake;
    const at = this.startAt(run.opensAt);
    if (this.deps.clock.now() >= at) {
      this.startRun(run);
      return;
    }
    void this.deps.clock.sleepUntil(at).then(() => {
      if (run.wake === generation && this.runs.get(run.key) === run && !run.scheduler) {
        this.armWake(run);
      }
    }, (error: unknown) => this.logger?.log("host.wake-failed", { error: errorKind(error) }));
  }

  /** Klickmodus je Lauf (OR-HOST §2); ohne Umgebung oder ohne Loopback-Basis immer `live`. */
  clickMode(): "live" | "fake" {
    return resolveClickMode(this.deps.env ?? {}, this.deps.lpisBaseUrl ?? this.session.snapshot().baseUrl);
  }

  private startRun(run: Run): void {
    const schedulerDeps: SchedulerDepsWithPhase = {
      // OR-HOST §3 (b): Der Kern ruft bei jedem Phasenwechsel zurück (ab LB-40c-A-N4); der Host speichert sofort.
      onPhase: (jobId, phase) => this.onEnginePhase(jobId, phase),
      clock: this.deps.clock,
      session: this.session,
      clockService: this.deps.clockService,
      createPage: this.deps.createPage,
      sink: { report: (notice) => this.onNotice(notice) },
      ...(this.logger ? { logger: this.logger } : {}),
      ...(this.deps.timeline ? { timeline: this.deps.timeline } : {}),
      clickMode: this.clickMode(),
    };
    const scheduler = this.deps.createScheduler?.(schedulerDeps) ?? new Scheduler(schedulerDeps);
    run.scheduler = scheduler;
    for (const id of [...run.jobIds]) {
      const job = this.jobs.get(id);
      if (!job) continue;
      const spec: JobSpec = {
        id, sppId: job.sppId, groups: job.groups, waitlist: job.waitlist,
        opensAt: run.opensAt === null ? null : exactInstant(run.opensAt),
        ...(job.arrivalOffset != null ? { arrivalOffset: job.arrivalOffset } : {}),
      };
      const added = scheduler.add(spec);
      if (!added.ok) {
        // Laut: der Auftrag läuft nicht mit (z. B. Grenze), zurück in den Entwurf.
        this.logger?.log("host.add-refused", { job: id, details: added.error.details ?? "" });
        run.jobIds.splice(run.jobIds.indexOf(id), 1);
        Object.assign(job, { phase: "DRAFT", armedAt: null });
        this.notifyJob(job, "alarm", added.error.details === "opening-full" ? "job.opening-full"
          : added.error.details === "arrival-mismatch" ? "job.arrival-mismatch" : "job.guard-failed");
      }
    }
    this.logger?.log("host.run-started", { run: run.key.startsWith("now:") ? "now" : "opening", jobs: run.jobIds.length });
    let handle: ReturnType<Scheduler["run"]>;
    try {
      handle = scheduler.run();
    } catch (error) {
      // Konfiguration ungültig (Kern wirft laut): kein Auftrag startet.
      this.logger?.log("host.run-failed", { error: errorKind(error) });
      for (const id of run.jobIds) {
        const job = this.jobs.get(id);
        if (job) {
          Object.assign(job, { phase: "NEEDS_ATTENTION", armedAt: null, attention: { reason: "exception", details: null } });
          this.notifyJob(job, "alarm", "job.attention.exception");
        }
      }
      this.runs.delete(run.key);
      this.persist();
      this.updateActive();
      return;
    }
    for (const id of run.jobIds) {
      const job = this.jobs.get(id);
      if (job) job.armedAt = null;
    }
    if (run.opensAt !== null) this.watchFiring(run, run.opensAt);
    for (const [id, report] of handle.each) {
      void report.then((result) => this.finishJob(id, result.state));
    }
    void handle.all.then(() => {
      this.runs.delete(run.key);
      this.updateActive();
      this.emitLimits();
      this.refresh();
    });
  }

  /** PR-31 M2, Ersatz: ab Z.start der Öffnung (Engine-Uhr) speichert der Host für noch laufende Aufträge FIRING. */
  private watchFiring(run: Run, opensAt: number): void {
    void this.deps.clock.sleepUntil(this.engineAt(opensAt) - engineConfig.openingUncertainty).then(() => {
      if (this.runs.get(run.key) !== run) return;
      let marked = false;
      for (const id of run.jobIds) {
        const job = this.jobs.get(id);
        if (job && !isTerminal(job.phase) && job.phase !== "NEEDS_ATTENTION" && job.phase !== "MISSED") {
          job.firingFloor = true;
          marked = true;
        }
      }
      if (marked) {
        this.logger?.log("host.firing-floor", { jobs: run.jobIds.length });
        void this.persist();
      }
    }, (error: unknown) => this.logger?.log("host.wake-failed", { error: errorKind(error) }));
  }

  /** Phasen-Rückruf des Kerns: Karte aktualisieren und sofort speichern (FIRING ist beim Neustart erkennbar). */
  private onEnginePhase(jobId: string, phase: JobPhase): void {
    try {
      const job = this.jobs.get(jobId);
      if (!job || phase === "DRAFT" || phase === "READY" || phase === job.phase) return;
      this.touch(jobId);
      job.phase = phase;
      void this.persist();
      this.changed(job, false);
    } catch (error) {
      this.logger?.log("host.phase-failed", { error: errorKind(error) });
    }
  }

  private attentionOf(attention: JobState["attention"]): JobView["attention"] {
    if (attention === null) return null;
    const details = closedDetails(attention.reason, attention.details);
    if (details === null && attention.details !== null) {
      this.logger?.log("host.details-closed", { reason: attention.reason });
    }
    return { reason: attention.reason, details };
  }

  private finishJob(id: string, state: JobState): void {
    const job = this.jobs.get(id);
    if (!job) return;
    this.touch(id);
    job.phase = state.phase;
    job.immediate = state.immediate;
    job.attention = this.attentionOf(state.attention);
    job.firingFloor = false;
    this.persist();
    this.changed(job);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Aufwachen aus dem Standby (D-177)
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Nach `resume`: Noch nicht gestartete Läufe mit verstrichener Öffnung → MISSED mit Alarm (kein Start, kein Klick).
   * Die übrigen Wecker werden neu gestellt. Laufende Aufträge entscheidet der Kern (Feuerfrist derselben Bindung).
   */
  resume(): void {
    this.logger?.log("host.resume", { runs: this.runs.size });
    for (const run of [...this.runs.values()]) {
      if (!run.scheduler && run.opensAt !== null) this.armWake(run);
    }
    this.updateActive();
    this.emitLimits();
    this.refresh();
  }

  /** Noch nicht gestarteter Lauf mit verstrichener Öffnung: alle Aufträge MISSED mit Alarm, kein Start, kein Klick. */
  private missRun(run: Run): void {
    run.wake += 1;
    this.runs.delete(run.key);
    this.logger?.log("host.run-missed", { jobs: run.jobIds.length });
    for (const id of run.jobIds) {
      const job = this.jobs.get(id);
      if (!job) continue;
      Object.assign(job, { phase: "MISSED", armedAt: null });
      this.notifyJob(job, "alarm", "job.missed");
      this.changed(job);
    }
    void this.persist();
    this.updateActive();
    this.emitLimits();
  }

  // -------------------------------------------------------------------------------------------------------------
  // Engine-Ereignisse
  // -------------------------------------------------------------------------------------------------------------

  private onNotice(notice: EngineNotice): void {
    try {
      const offset = this.serverOffset();
      if (notice.kind === "clock-warnings") {
        this.clockView = {
          measuredAt: notice.measuredAt, warnings: notice.warnings, visible: notice.visible, alarm: notice.alarm, serverOffset: offset,
        };
      }
      // D-191: Die Warnung des Kerns beim Scharfschalten ist kein Vollbild-Alarm; die Karte zeigt sie dauerhaft
      // (Hinweis „synthetic-signature“). Alarm bleibt nur, wenn der Live-Riegel einen Klick wirklich verhindert.
      if (notice.kind === "notify" && notice.code === "job.synthetic-signature-live" && notice.level === "alarm") {
        notice = { ...notice, level: "info" };
      }
      for (const event of toAppEvent(notice, offset)) {
        this.emit(event);
      }
      if (notice.kind === "notify" && notice.jobId !== null) {
        const job = this.jobs.get(notice.jobId);
        if (job) this.noteNotice(job, { level: notice.level, code: notice.code });
      }
      if (notice.kind === "job-finished") {
        this.recordResult(notice);
      }
      this.syncSession();
      this.refresh();
    } catch (error) {
      // Der Empfänger darf die Engine nie unterbrechen (wie `report` im Kern).
      this.logger?.log("host.notice-failed", { error: errorKind(error) });
    }
  }

  private recordResult(notice: Extract<EngineNotice, { kind: "job-finished" }>): void {
    const job = this.jobs.get(notice.jobId);
    const finished = toAppEvent(notice).find((event) => event.type === "job.finished");
    if (!job || finished?.type !== "job.finished") return;
    this.touch(job.id);
    const { outcome, lv, alert } = finished.result;
    const position = finished.result.position ?? null;
    // PR-44 M2: „Kein Platz“ nur, wenn keine Meldung dieses Laufs einen anderen Grund nennt.
    job.outcome = { outcome, lv, position, alert, ...(outcome === "GAVE_UP" ? { endReason: endReasonOf(finished.result.lastAnswer, job.reasonNotice ?? null) } : {}) };
    void this.deps.store.appendHistory({ at: this.lpisNow(), jobId: job.id, sppId: job.sppId, outcome, lv, position, alert })
      .then((written) => {
        if (!written.ok) this.logger?.log("host.history-failed", { code: written.error.code, details: written.error.details ?? "" });
      });
  }

  private noteNotice(job: HostJob, notice: { readonly level: NoticeLevel; readonly code: string }): void {
    job.lastNotice = notice;
    if (!isOutcomeNotice(notice.code)) job.reasonNotice = notice;
  }

  private notifyJob(job: HostJob, level: NoticeLevel, code: string): void {
    this.noteNotice(job, { level, code });
    this.emit({ type: "notify", notice: { source: "job", jobId: job.id, level, code } });
  }

  private syncSession(): void {
    const phase = this.session.current.phase;
    const renewal = this.session.renewal;
    if (phase !== this.sessionView.phase || renewal !== (this.sessionView.renewal ?? null)) {
      const since = phase !== this.sessionView.phase ? this.lpisNow() : this.sessionView.since;
      this.sessionView = { phase, since, ...(renewal === null ? {} : { renewal }) };
      this.emit({ type: "session.changed", session: this.sessionView });
    }
  }

  /** H2: Der Nutzer hat sich im sichtbaren Login-Fenster angemeldet (die App sieht kein Passwort, L4). */
  userLoggedIn(baseUrl: string, since: number): void {
    this.session.userLoggedIn(baseUrl, since);
    this.syncSession();
  }

  // -------------------------------------------------------------------------------------------------------------
  // Ansichten
  // -------------------------------------------------------------------------------------------------------------

  /** Liest die Phasen laufender Aufträge aus dem Kern und meldet geänderte Karten. */
  refresh(): void {
    let moved = false;
    for (const run of this.runs.values()) {
      for (const id of run.jobIds) {
        const job = this.jobs.get(id);
        const phase = run.scheduler?.phaseOf(id);
        // DRAFT/READY im Lauf = Prüfung der ersten Seite; die Karte bleibt „scharf“.
        if (job && phase && phase !== "DRAFT" && phase !== "READY" && phase !== job.phase) {
          this.touch(id);
          job.phase = phase;
          moved = true;
        }
      }
    }
    // Phasenwechsel sofort speichern: ein Absturz in FIRING wird beim Neustart als solcher erkannt (AC-14).
    if (moved) void this.persist();
    for (const job of this.jobs.values()) this.changed(job, false);
  }

  private view(job: HostJob): JobView {
    const hints: JobHint[] = [];
    if (job.opensAt !== null && this.isActive(job) && !job.immediate) {
      const left = job.opensAt - this.lpisNow();
      if (left > 0 && left < tooCloseSeconds) hints.push("too-close");
    }
    if (job.opensAt !== null && !this.isActive(job) && !isTerminal(job.phase) &&
      [...this.jobs.values()].filter((other) => this.isActive(other) && !other.immediate && other.opensAt === job.opensAt).length >= engineConfig.maxJobsPerOpening) {
      hints.push("opening-full");
    }
    if (this.isActive(job) && !isTerminal(job.phase) && this.syntheticSignature(job)) hints.push("synthetic-signature");
    return {
      id: job.id, sppId: job.sppId, title: job.title, groups: job.groups, waitlist: job.waitlist, opensAt: job.opensAt,
      opensAtSource: job.opensAtSource, phase: job.phase, immediate: job.immediate, attention: job.attention,
      outcome: job.outcome, lastNotice: job.lastNotice, hints, revision: this.revisions.get(job.id) ?? 0,
      ...(job.arrivalOffset != null ? { arrivalOffset: job.arrivalOffset } : {}),
    };
  }

  /** Sendet `job.changed`, wenn sich die Karte geändert hat (bzw. immer mit `force`); liefert die Ansicht. */
  private changed(job: HostJob, force = true): JobView {
    const view = this.view(job);
    const serialized = JSON.stringify(view);
    if (force || this.lastSent.get(job.id) !== serialized) {
      this.lastSent.set(job.id, serialized);
      this.emit({ type: "job.changed", job: view });
    }
    return view;
  }

  private limits(): LimitsView {
    const counts = new Map<number, number>();
    for (const job of this.jobs.values()) {
      if (job.opensAt !== null && !job.immediate && this.isActive(job)) counts.set(job.opensAt, (counts.get(job.opensAt) ?? 0) + 1);
    }
    return {
      maxJobsPerOpening: engineConfig.maxJobsPerOpening,
      openings: [...counts].sort(([a], [b]) => a - b).map(([opensAt, jobs]) => ({ opensAt, jobs })),
    };
  }

  private emitLimits(): void {
    this.emit({ type: "limits.changed", limits: this.limits() });
  }

  private emit(event: AppEvent): void {
    try {
      this.deps.emit(event);
    } catch (error) {
      this.logger?.log("host.emit-failed", { type: event.type, error: errorKind(error) });
    }
  }

  private updateActive(): void {
    const active = [...this.jobs.values()].some((job) => this.isActive(job)) || this.runs.size > 0;
    if (active !== this.active) {
      this.active = active;
      try {
        this.deps.onActiveChange?.(active);
      } catch (error) {
        this.logger?.log("host.power-failed", { error: errorKind(error) });
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Store
  // -------------------------------------------------------------------------------------------------------------

  private stored(job: HostJob): StoredJob {
    // Läuft der Auftrag, speichern wir die Kernphase; scharf und wartend heißt ARMED mit armedAt.
    return {
      id: job.id, sppId: job.sppId, title: job.title, groups: job.groups, waitlist: job.waitlist, opensAt: job.opensAt,
      opensAtSource: job.opensAtSource, armedAt: job.armedAt,
      phase: job.firingFloor && beforeFiring.has(job.phase) ? "FIRING" : job.phase,
      immediate: job.immediate, attention: job.attention, outcome: job.outcome,
      ...(job.arrivalOffset != null ? { arrivalOffset: job.arrivalOffset } : {}),
    };
  }

  /** Schreibt alle Aufträge; Schreibvorgänge laufen nacheinander (atomar je Datei). */
  persist(): Promise<void> {
    const value = { jobs: [...this.jobs.values()].map((job) => this.stored(job)) };
    const next = this.writes.then(() => this.deps.store.writeJobs(value)).then((written) => {
      if (!written.ok) this.logger?.log("host.store-failed", { code: written.error.code, details: written.error.details ?? "" });
    }, (error: unknown) => this.logger?.log("host.store-failed", { code: "exception", details: errorKind(error) }));
    this.writes = next;
    return next;
  }
}
