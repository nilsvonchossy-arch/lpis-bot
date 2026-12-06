/**
 * Schein-API für Entwurf, Fotos und UI-Tests im Browser (03 §3, 05 §8, UI-0). Bildet `AppBridge` aus
 * `src/shared/app-bridge.ts` nach, ohne Engine, ohne Netz, ohne Zeitgeber.
 *
 * Alle Daten sind erfunden (P-003): Planpunkte heißen „Demo-Kurs …“, LV-Nummern 9xxx, der LPIS-Text ist als
 * Demo-Text gekennzeichnet. Die Übergänge sind eine vereinfachte Nachbildung des Auftragsautomaten, gerade genug
 * für den Klickdummy; maßgeblich bleibt `src/core/engine/job-machine.ts`.
 */
import type { JobPhase, ValidationProblem } from "../core/engine/job-machine.js";
import {
  maxJobsPerOpeningDefault,
  tooCloseSeconds,
  type AppBridge,
  type AppCommandError,
  type AppCommands,
  type AppCommandType,
  type AppEvent,
  type AppReply,
  type AppSnapshot,
  type ClockView,
  type JobDraft,
  type JobHint,
  type JobView,
  type LimitsView,
  type NoticeLevel,
  type PlanView,
  type SessionView,
} from "../shared/app-bridge.js";

export type DemoScenario = "alle-zustaende" | "leer";

export interface DemoOptions {
  readonly scenario?: DemoScenario;
  /** Fester Demo-Zeitpunkt (Unix-Sekunden); Standard Do 28.01.2027 13:47:19 Wiener Zeit. */
  readonly now?: number;
}

/** Do 28.01.2027 13:47:19 in Wien (UTC+1). */
export const demoNow = Date.UTC(2027, 0, 28, 12, 47, 19) / 1000;

const minute = 60;
const activePhases: readonly JobPhase[] = ["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "RECOVERING"];
const editablePhases: readonly JobPhase[] = ["DRAFT", "READY", "NEEDS_ATTENTION", "MISSED"];
const terminalPhases: readonly JobPhase[] = [
  "REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED", "GAVE_UP", "UNCLEAR",
];

/** Ein erfundener LPIS-Hinweis für „unklar“ (AC-09); bewusst als Demo gekennzeichnet. */
export const demoAlert = "Demo-Text: Ihre Anfrage konnte nicht eindeutig verarbeitet werden.";

function demoPlan(now: number): PlanView {
  const opening = now + 12 * minute + 41;
  const tomorrow = opening + 20 * 60 * minute;
  return {
    fetchedAt: now - 45 * minute,
    planPoints: [
      { sppId: "900101", title: "Demo-Kurs A · Grundlagen", opensAt: opening, groups: [
        { lv: "9101", free: 50, capacity: 50, waitlist: 0 },
        { lv: "9102", free: 12, capacity: 50, waitlist: 0 },
        { lv: "9103", free: 0, capacity: 50, waitlist: 14 },
      ] },
      { sppId: "900102", title: "Demo-Kurs B · Methoden", opensAt: opening, groups: [
        { lv: "9111", free: 30, capacity: 30, waitlist: 0 },
        { lv: "9112", free: 30, capacity: 30, waitlist: 0 },
      ] },
      { sppId: "900103", title: "Demo-Kurs C · Vertiefung", opensAt: tomorrow, groups: [
        { lv: "9121", free: 25, capacity: 25, waitlist: 0 },
      ] },
      { sppId: "900104", title: "Demo-Kurs D · Seminar", opensAt: null, groups: [
        { lv: "9131", free: null, capacity: null, waitlist: null },
      ] },
    ],
  };
}

interface JobSeed {
  readonly id: string;
  readonly title: string;
  readonly phase: JobPhase;
  readonly opensAt: number | null;
  readonly groups?: readonly string[];
  readonly waitlist?: JobView["waitlist"];
  readonly immediate?: boolean;
  readonly attention?: JobView["attention"];
  readonly outcome?: JobView["outcome"];
  readonly notice?: JobView["lastNotice"];
  readonly hints?: readonly JobHint[];
}

function job(seed: JobSeed, index: number): JobView {
  return {
    id: seed.id,
    sppId: `9002${String(index).padStart(2, "0")}`,
    title: seed.title,
    groups: seed.groups ?? [`92${String(index).padStart(2, "0")}`, `93${String(index).padStart(2, "0")}`],
    waitlist: seed.waitlist ?? "firstChoice",
    opensAt: seed.opensAt,
    opensAtSource: seed.opensAt === null ? null : "page",
    phase: seed.phase,
    immediate: seed.immediate ?? false,
    attention: seed.attention ?? null,
    outcome: seed.outcome ?? null,
    lastNotice: seed.notice ?? null,
    hints: seed.hints ?? [],
  };
}

/** Alle Zustände der Karte (05 §3.5) plus die Fälle aus OR-UI1 §3 (Alarm, Warteliste x/y, zu spät, Fünfergrenze). */
function demoJobs(now: number): JobView[] {
  const opening = now + 12 * minute + 41;
  const past = now - 2 * minute - 19;
  const seeds: JobSeed[] = [
    { id: "demo-draft", title: "Demo-Kurs E · Entwurf", phase: "DRAFT", opensAt: null, groups: [] },
    { id: "demo-ready", title: "Demo-Kurs F · bereit", phase: "READY", opensAt: opening + 20 * 60 * minute },
    { id: "demo-armed-1", title: "Demo-Kurs G · scharf", phase: "ARMED", opensAt: opening },
    { id: "demo-armed-2", title: "Demo-Kurs H · Vorbereitung", phase: "PREFLIGHT", opensAt: opening },
    { id: "demo-armed-3", title: "Demo-Kurs I · wartet", phase: "HOLDING", opensAt: opening },
    { id: "demo-armed-4", title: "Demo-Kurs J · letzter Abgleich", phase: "FINAL_SYNC", opensAt: opening },
    { id: "demo-armed-5", title: "Demo-Kurs K · scharf", phase: "ARMED", opensAt: opening, waitlist: "none" },
    {
      id: "demo-full", title: "Demo-Kurs L · Grenze erreicht", phase: "READY", opensAt: opening,
      notice: { level: "alarm", code: "job.opening-full" }, hints: ["opening-full"],
    },
    { id: "demo-firing", title: "Demo-Kurs M · läuft", phase: "FIRING", opensAt: past },
    {
      id: "demo-registered", title: "Demo-Kurs N · Fixplatz", phase: "REGISTERED", opensAt: past,
      outcome: { outcome: "REGISTERED", lv: "9201", position: null, alert: null },
      notice: { level: "result", code: "job.outcome.REGISTERED" },
    },
    {
      id: "demo-waitlisted", title: "Demo-Kurs O · Warteliste", phase: "WAITLISTED", opensAt: past,
      outcome: { outcome: "WAITLISTED", lv: "9211", position: { position: 3, total: 14 }, alert: null },
      notice: { level: "result", code: "job.outcome.WAITLISTED" },
    },
    {
      id: "demo-unclear", title: "Demo-Kurs P · unklar", phase: "UNCLEAR", opensAt: past,
      outcome: { outcome: "UNCLEAR", lv: "9221", position: null, alert: demoAlert },
      notice: { level: "alarm", code: "job.outcome.UNCLEAR" },
    },
    {
      id: "demo-gave-up", title: "Demo-Kurs Q · kein Platz", phase: "GAVE_UP", opensAt: past,
      outcome: { outcome: "GAVE_UP", lv: null, position: null, alert: null, endReason: "no-place" },
      notice: { level: "result", code: "job.outcome.GAVE_UP" },
    },
    {
      // UI-REASON (D-240): ohne Platzantwort, letzter Feuer-Load scheiterte am Netz → „Nicht angemeldet“ + Grund.
      id: "demo-not-registered", title: "Demo-Kurs V · nicht angemeldet", phase: "GAVE_UP", opensAt: past,
      outcome: { outcome: "GAVE_UP", lv: null, position: null, alert: null, endReason: "network" },
      notice: { level: "result", code: "job.outcome.GAVE_UP" },
    },
    {
      id: "demo-too-late", title: "Demo-Kurs R · zu spät gestartet", phase: "NEEDS_ATTENTION", opensAt: now + 41,
      attention: { reason: "started-too-late", details: null },
      notice: { level: "alarm", code: "job.started-too-late" }, hints: ["too-close"],
    },
    {
      id: "demo-attention", title: "Demo-Kurs S · braucht dich", phase: "NEEDS_ATTENTION", opensAt: opening,
      attention: { reason: "login", details: null }, notice: { level: "alarm", code: "job.attention.login" },
    },
    {
      id: "demo-missed", title: "Demo-Kurs T · verpasst", phase: "MISSED", opensAt: past,
      notice: { level: "alarm", code: "job.missed" },
    },
  ];
  return seeds.map(job);
}

function limitsOf(jobs: readonly JobView[]): LimitsView {
  const counts = new Map<number, number>();
  for (const entry of jobs) {
    if (entry.opensAt !== null && activePhases.includes(entry.phase)) {
      counts.set(entry.opensAt, (counts.get(entry.opensAt) ?? 0) + 1);
    }
  }
  return {
    maxJobsPerOpening: maxJobsPerOpeningDefault,
    openings: [...counts].sort(([a], [b]) => a - b).map(([opensAt, count]) => ({ opensAt, jobs: count })),
  };
}

function fail<C extends AppCommandType>(error: AppCommandError): AppReply<C> {
  return { ok: false, error };
}

function ok<C extends AppCommandType>(value: AppCommands[C]["reply"]): AppReply<C> {
  return { ok: true, value };
}

export class DemoBridge implements AppBridge {
  private jobs: JobView[];
  private session: SessionView;
  private readonly clock: ClockView;
  private plan: PlanView | null;
  private readonly listeners = new Set<(event: AppEvent) => void>();
  private counter = 0;
  private readonly now: number;
  private readonly fullPlan: PlanView;

  constructor(options: DemoOptions = {}) {
    this.now = options.now ?? demoNow;
    this.fullPlan = demoPlan(this.now);
    const empty = options.scenario === "leer";
    this.jobs = empty ? [] : demoJobs(this.now);
    this.plan = empty ? null : this.fullPlan;
    this.session = empty
      ? { phase: "LOGGED_OUT", since: null }
      : { phase: "LOGGED_IN", since: this.now - 57 * minute };
    this.clock = empty
      ? { measuredAt: null, warnings: [], visible: [], alarm: false, serverOffset: null }
      : { measuredAt: this.now - 3 * minute, warnings: ["web-outliers"], visible: [], alarm: false, serverOffset: 0.42 };
  }

  subscribe(listener: (event: AppEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  invoke<C extends AppCommandType>(type: C, payload: AppCommands[C]["payload"]): Promise<AppReply<C>> {
    return Promise.resolve(this.handle(type, payload));
  }

  private handle<C extends AppCommandType>(type: C, payload: AppCommands[C]["payload"]): AppReply<C> {
    // Die Typprüfung bindet `payload` an `type`; zur Laufzeit wird nur gelesen, was der Befehl braucht.
    const input: { readonly id?: string; readonly draft?: JobDraft; readonly jobId?: string | null } = payload;
    switch (type) {
      case "app.snapshot":
        return ok<C>(this.snapshot());
      case "plan.load":
        this.plan = this.fullPlan;
        this.emit({ type: "plan.updated", plan: this.fullPlan });
        return ok<C>(this.fullPlan);
      case "session.openLogin":
        this.session = { phase: "LOGGED_IN", since: this.now };
        this.emit({ type: "session.changed", session: this.session });
        this.notice(null, "info", "session.hide-login-window", "session");
        return ok<C>(this.session);
      case "job.create":
        return input.draft ? this.create<C>(input.draft) : fail<C>({ code: "invalid-payload" });
      // T5 (UI-5b): Im Klickdummy nur der Ton; Benachrichtigung und Fenster nach vorn macht erst der Host.
      case "alarm.test":
        this.emit({ type: "alarm.sound", sound: "alarm" });
        return ok<C>({});
      case "alarm.acknowledge":
        this.emit({ type: "alarm.sound", sound: null });
        return ok<C>({});
      // LB-OBS1: Im Klickdummy gibt es keinen Log-Ordner.
      case "app.openLogFolder":
        return fail<C>({ code: "unavailable" });
    }
    const current = this.jobs.find((entry) => entry.id === input.id);
    if (!current) {
      return fail<C>(input.id === undefined ? { code: "invalid-payload" } : { code: "unknown-job", id: input.id });
    }
    switch (type) {
      case "job.update":
        return input.draft ? this.update<C>(current, input.draft) : fail<C>({ code: "invalid-payload" });
      case "job.delete":
        if (activePhases.includes(current.phase)) {
          return fail<C>({ code: "invalid-transition", phase: current.phase });
        }
        this.jobs = this.jobs.filter((entry) => entry.id !== current.id);
        this.emit({ type: "job.removed", id: current.id });
        this.emitLimits();
        return ok<C>({ id: current.id });
      case "job.arm":
        return this.arm<C>(current);
      case "job.disarm":
      case "job.stop":
        return this.disarm<C>(current, type === "job.stop");
      case "job.runNow":
        if (!["READY", "MISSED", "NEEDS_ATTENTION"].includes(current.phase)) {
          return fail<C>({ code: "invalid-transition", phase: current.phase });
        }
        {
          const firing = this.change(current, { phase: "FIRING", immediate: true, attention: null, hints: [] });
          this.emitLimits();
          return ok<C>(firing);
        }
    }
    return fail<C>({ code: "invalid-payload" });
  }

  private snapshot(): AppSnapshot {
    return { jobs: this.jobs, session: this.session, clock: this.clock, limits: limitsOf(this.jobs), plan: this.plan };
  }

  private problems(draft: JobDraft, except: string | null): ValidationProblem[] {
    const problems: ValidationProblem[] = [];
    const point = this.fullPlan.planPoints.find((entry) => entry.sppId === draft.sppId);
    if (!point) {
      problems.push("plan-point-missing");
    }
    if (draft.groups.length === 0 || new Set(draft.groups).size !== draft.groups.length) {
      problems.push("no-groups");
    }
    if (draft.opensAt === null && (point?.opensAt ?? null) === null) {
      problems.push("no-opening");
    }
    const conflict = this.jobs.some((entry) => entry.id !== except && entry.sppId === draft.sppId &&
      !terminalPhases.includes(entry.phase));
    if (conflict) {
      problems.push("plan-point-conflict");
    }
    return problems;
  }

  private fromDraft(id: string, draft: JobDraft): JobView {
    const point = this.fullPlan.planPoints.find((entry) => entry.sppId === draft.sppId);
    const opensAt = draft.opensAt ?? point?.opensAt ?? null;
    return {
      id, sppId: draft.sppId, title: point?.title ?? draft.sppId, groups: draft.groups, waitlist: draft.waitlist,
      opensAt, opensAtSource: draft.opensAt !== null ? "manual" : opensAt === null ? null : "page",
      phase: "READY", immediate: false, attention: null, outcome: null, lastNotice: null, hints: [],
    };
  }

  private create<C extends AppCommandType>(draft: JobDraft): AppReply<C> {
    const problems = this.problems(draft, null);
    if (problems.length > 0) {
      return fail<C>({ code: "guard-failed", problems });
    }
    this.counter += 1;
    const created = this.fromDraft(`demo-new-${this.counter}`, draft);
    this.jobs = [...this.jobs, created];
    this.emit({ type: "job.changed", job: created });
    return ok<C>(created);
  }

  private update<C extends AppCommandType>(current: JobView, draft: JobDraft): AppReply<C> {
    if (!editablePhases.includes(current.phase)) {
      return fail<C>({ code: "invalid-transition", phase: current.phase });
    }
    const problems = this.problems(draft, current.id);
    if (problems.length > 0) {
      return fail<C>({ code: "guard-failed", problems });
    }
    return ok<C>(this.replace(this.fromDraft(current.id, draft)));
  }

  private arm<C extends AppCommandType>(current: JobView): AppReply<C> {
    if (current.phase !== "READY" || current.opensAt === null) {
      return fail<C>({ code: "invalid-transition", phase: current.phase });
    }
    const opensAt = current.opensAt;
    const used = limitsOf(this.jobs).openings.find((entry) => entry.opensAt === opensAt)?.jobs ?? 0;
    if (used >= maxJobsPerOpeningDefault) {
      this.change(current, { hints: ["opening-full"], lastNotice: { level: "alarm", code: "job.opening-full" } });
      this.notice(current.id, "alarm", "job.opening-full");
      return fail<C>({ code: "opening-full", opensAt, limit: maxJobsPerOpeningDefault });
    }
    const hints: JobHint[] = opensAt - this.now < tooCloseSeconds ? ["too-close"] : [];
    const armed = this.change(current, { phase: "ARMED", hints });
    this.emitLimits();
    return ok<C>(armed);
  }

  private disarm<C extends AppCommandType>(current: JobView, stop: boolean): AppReply<C> {
    if (!activePhases.includes(current.phase) || (!stop && (current.phase === "FIRING" || current.phase === "RECOVERING"))) {
      return fail<C>({ code: "invalid-transition", phase: current.phase });
    }
    const code = stop && current.phase === "FIRING" ? "job.stopped-by-user" : "job.disarmed";
    const ready = this.change(current, { phase: "READY", immediate: false, hints: [], lastNotice: { level: "info", code } });
    this.notice(current.id, "info", code);
    this.emitLimits();
    return ok<C>(ready);
  }

  private change(current: JobView, patch: Partial<JobView>): JobView {
    return this.replace({ ...current, ...patch });
  }

  private replace(next: JobView): JobView {
    this.jobs = this.jobs.map((entry) => entry.id === next.id ? next : entry);
    this.emit({ type: "job.changed", job: next });
    return next;
  }

  private notice(jobId: string | null, level: NoticeLevel, code: string, source: "job" | "session" = "job"): void {
    this.emit({ type: "notify", notice: { source, jobId, level, code } });
  }

  private emitLimits(): void {
    this.emit({ type: "limits.changed", limits: limitsOf(this.jobs) });
  }

  private emit(event: AppEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        // Ein fehlerhafter Zuhörer darf die anderen nicht abschneiden; laut melden (L5).
        console.error(error);
      }
    }
  }
}

export function createDemoBridge(options: DemoOptions = {}): AppBridge {
  return new DemoBridge(options);
}
