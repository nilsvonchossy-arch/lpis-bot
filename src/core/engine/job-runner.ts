import type { ClockService, MeasuredSync } from "../clock/clock-service.js";
import { engineConfig } from "../config.js";
import { classify, type Classification } from "../lpis/classify.js";
import type { PageSnapshot } from "../lpis/model.js";
import type { Clock, EngineEventSink, Logger, PageAdapter, Result } from "../ports.js";
import { runFireLoop, type FireReport } from "./fire-loop.js";
import {
  initialJobState, transitionJob, type AttentionReason, type JobEvent, type JobOutcome, type JobPhase, type JobState,
} from "./job-machine.js";
import type { SessionManager } from "./session-manager.js";

/** Ein Auftrag (04 §1): Planpunkt, Wunschgruppen in Reihenfolge, Wartelistenregel, Öffnung (LPIS-Zeit, optional). */
export interface JobSpec {
  readonly id: string;
  readonly sppId: string;
  readonly groups: readonly string[];
  readonly waitlist: "firstChoice" | "none";
  /** Öffnung in LPIS-Serverzeit (Unix-Sekunden), z. B. manuell; sonst aus dem „ab …“-Zeitstempel der Seite. */
  readonly opensAt?: number | null;
}

/** Zeitplan eines Laufs in Sekunden (04 §5, §10); Standard aus `engineConfig`, kürzer nur in Tests. */
export interface JobTimeline {
  readonly preflightBefore: number;
  readonly keepaliveEvery: number;
  readonly finalSyncBefore: number;
}

export interface JobRunnerDeps {
  readonly clock: Clock;
  readonly page: PageAdapter;
  readonly session: SessionManager;
  readonly clockService: ClockService;
  readonly sink?: EngineEventSink;
  readonly logger?: Logger;
  readonly timeline?: JobTimeline;
  /** Andere aktive Aufträge desselben Planpunkts (L6); der Scheduler liefert sie, Standard: keine. */
  readonly conflicts?: () => readonly string[];
}

export interface JobRunReport {
  readonly state: JobState;
  readonly phases: readonly JobPhase[];
  readonly fire: FireReport | null;
}

/** Kurs-URL eines Planpunkts im aktuellen Session-Pfad (LpisNavigator, vereinfacht). */
export const courseUrl = (baseUrl: string, sppId: string) => `${baseUrl}DLVO?SPP=${encodeURIComponent(sppId)}`;

type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;

/** Endzustand aus Feuer-Schleife und Klassifikation der Zielzeile (K7-3, AC-09). */
export function outcomeOf(fire: FireReport): { outcome: JobOutcome; lv: string | null; alert: string | null } {
  const { result, last } = fire;
  switch (result.kind) {
    case "REGISTERED":
    case "WAITLISTED": {
      const row = last?.snapshot.rowsByLv[result.lv];
      const classified: Classification = classify({
        alert: last?.snapshot.alert ?? null,
        button: row?.button ? { action: row.button.action, enabled: row.button.enabled } : null,
        status: null,
        pageChanged: last?.afterClick ?? false,
      });
      const outcome: JobOutcome = classified.kind === "NOT_REGISTERED_RETRY" ? "UNCLEAR" : classified.kind;
      return { outcome, lv: result.lv, alert: classified.alert };
    }
    case "NEVER_OPENED":
    case "GAVE_UP":
      return { outcome: result.kind, lv: null, alert: last?.snapshot.alert ?? null };
    case "LAYOUT":
      return { outcome: "UNCLEAR", lv: null, alert: null };
    case "CLICK_REFUSED":
      return { outcome: "UNCLEAR", lv: result.lv, alert: last?.snapshot.alert ?? null };
    case "LOGGED_OUT":
      // Wird vom JobRunner vorher über die Session-Erholung behandelt; hier nur als letzter Ausweg laut.
      return { outcome: "UNCLEAR", lv: null, alert: null };
  }
}

/**
 * JobRunner (04 §5, §6, §9): führt einen Auftrag durch die Zustände des Auftragsautomaten. Jeder Übergang geht durch
 * `transitionJob`; abgelehnte Übergänge werden laut gemeldet (L5). Bei ausgeloggter Seite: Session-Erholung über den
 * SessionManager (stiller Re-Login, neuer Session-Pfad, Kurs-URL neu), dann weiter. Der JobRunner löst nie selbst
 * einen Login aus und meldet nie ab (L2/L4).
 */
export async function runJob(spec: JobSpec, deps: JobRunnerDeps): Promise<JobRunReport> {
  const { clock, page, session, clockService, logger } = deps;
  const timeline = deps.timeline ?? engineConfig;
  let state = initialJobState;
  const phases: JobPhase[] = [];
  let fire: FireReport | null = null;
  let url = "";

  const notify = (level: "info" | "result" | "alarm", code: string) => {
    try {
      deps.sink?.report({ kind: "notify", source: "job", jobId: spec.id, level, code });
    } catch (error) {
      logger?.log("job.sink-failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  const step = (event: JobEvent): boolean => {
    const result = transitionJob(state, event);
    if (!result.ok) {
      logger?.log("job.rejected", { ...result.error, problems: "problems" in result.error ? result.error.problems.join(",") : "" });
      notify("alarm", result.error.code === "guard-failed" ? "job.guard-failed" : "job.invalid-transition");
      return false;
    }
    state = result.state;
    phases.push(state.phase);
    for (const effect of result.effects) {
      if (effect.type === "notify") {
        notify(effect.level, effect.code);
      }
    }
    return true;
  };
  const done = (): JobRunReport => ({ state, phases, fire });

  /** Session-Pfad holen bzw. erneuern und die Kurs-URL neu auflösen (04 §9). */
  const resolve = async (): Promise<boolean> => {
    const base = await session.ensure(spec.id);
    if (base.ok) {
      url = courseUrl(base.value, spec.sppId);
    }
    return base.ok;
  };
  /** Laden mit einmaliger Session-Erholung, falls die Seite ausgeloggt ist (vor ARMED, ohne Zustandswechsel). */
  const loadFresh = async (): Promise<Result<PageSnapshot>> => {
    const first = await page.loadAndScan(url);
    if (!first.ok || first.value.kind !== "LOGGED_OUT") {
      return first;
    }
    session.reportExpired();
    return (await resolve()) ? page.loadAndScan(url) : first;
  };
  /**
   * Session-Erholung aus einer aktiven Phase (AC-11): NEEDS_ATTENTION mit Alarm, Re-Login über den SessionManager
   * (bei interaktivem Login wartet er auf den Nutzer), neue Kurs-URL, dann `resume` zurück (PREFLIGHT bzw. FIRING).
   */
  const recover = async (reason: AttentionReason): Promise<boolean> => {
    if (!step({ type: "problem", reason })) {
      return false;
    }
    session.reportExpired();
    if (!(await resolve())) {
      return false;
    }
    return step({ type: "resume" });
  };
  /** Preflight-Prüfung der Seite; nach Erholung erneut. Liefert die Seite oder null (dann NEEDS_ATTENTION). */
  const preflight = async (opensAt: number | null): Promise<Groups | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const loaded = await page.loadAndScan(url);
      if (loaded.ok && loaded.value.kind === "LOGGED_OUT") {
        if (!(await recover("login"))) {
          return null;
        }
        continue;
      }
      if (!loaded.ok || loaded.value.kind !== "GROUPS") {
        step({ type: "problem", reason: "layout" });
        return null;
      }
      const snapshot = loaded.value;
      if (!spec.groups.some((lv) => snapshot.rowsByLv[lv])) {
        step({ type: "problem", reason: "lv-missing" });
        return null;
      }
      if (opensAt !== null && snapshot.opensAt !== null && snapshot.opensAt !== opensAt) {
        step({ type: "problem", reason: "opening-changed" });
        return null;
      }
      return snapshot;
    }
    step({ type: "problem", reason: "login" });
    return null;
  };

  // 1. Session, Seite, Validierung (READY verlangt keine Kollision im Planpunkt, L6).
  if (!(await resolve())) {
    notify("alarm", "job.session-unavailable");
    return done();
  }
  const scanned = await loadFresh();
  const snapshot = scanned.ok && scanned.value.kind === "GROUPS" ? scanned.value : null;
  const openNow = snapshot !== null && snapshot.opensAt === null &&
    spec.groups.some((lv) => snapshot.rowsByLv[lv]?.button?.enabled === true &&
      (snapshot.rowsByLv[lv]?.button?.action === "register" || snapshot.rowsByLv[lv]?.button?.action === "waitlist"));
  const opensAt = spec.opensAt ?? snapshot?.opensAt ?? null;
  const conflicts = deps.conflicts?.() ?? [];
  if (!step({
    type: "validate",
    check: {
      planPointFound: snapshot !== null && spec.groups.some((lv) => snapshot.rowsByLv[lv]),
      groups: spec.groups.length, opensAt: openNow ? null : opensAt, openNow, conflicts,
    },
  })) {
    return done();
  }

  let sync: MeasuredSync;
  let fireAt: number;
  if (openNow) {
    // „Jetzt anmelden“ (AC-26): offen ohne „ab …“-Zeitstempel, Button aktiv → PREFLIGHT → FIRING sofort.
    if (!step({ type: "fireNow", opensAt: snapshot.opensAt, buttonActive: true, conflicts })) {
      return done();
    }
    sync = await clockService.current();
    if (!step({ type: "preflightOk" })) {
      return done();
    }
    fireAt = clock.now();
  } else {
    if (opensAt === null || !step({ type: "arm", conflicts })) {
      return done();
    }
    // 2. Zeitplan auf der Engine-Uhr (P-009): LPIS-Zeit − Offset.
    sync = await clockService.measure();
    const engineAt = (lpis: number) => lpis - sync.offset;
    await clock.sleepUntil(engineAt(opensAt - timeline.preflightBefore));
    if (!step({ type: "preflightDue" }) || !(await preflight(opensAt))) {
      return done();
    }
    if (!step({ type: "preflightOk" })) {
      return done();
    }
    // 3. HOLDING: Keepalive-Reload; dabei Login, Tabelle und Öffnungszeit prüfen (04 §9).
    const finalSyncAt = () => engineAt(opensAt - timeline.finalSyncBefore);
    for (let next = clock.now() + timeline.keepaliveEvery; next < finalSyncAt(); next += timeline.keepaliveEvery) {
      await clock.sleepUntil(next);
      const kept = await page.loadAndScan(url);
      if (kept.ok && kept.value.kind === "LOGGED_OUT") {
        if (!(await recover("login")) || !(await preflight(opensAt)) || !step({ type: "preflightOk" })) {
          return done();
        }
      }
    }
    // 4. FINAL_SYNC: Uhr neu messen, fireAt neu berechnen, letzter Reload mit Session-Prüfung.
    await clock.sleepUntil(finalSyncAt());
    if (!step({ type: "finalSyncDue" })) {
      return done();
    }
    sync = await clockService.measure();
    const last = await page.loadAndScan(url);
    if (last.ok && last.value.kind === "LOGGED_OUT") {
      if (!(await recover("login")) || !(await preflight(opensAt)) || !step({ type: "preflightOk" }) || !step({ type: "finalSyncDue" })) {
        return done();
      }
    }
    fireAt = clockService.fireAt(opensAt, sync, url);
    if (!step({ type: "fireDue" })) {
      return done();
    }
  }

  // 5. FIRING: Feuer-Schleife; ausgeloggt → Erholung und weiter mit derselben Frist (S14–S16).
  for (;;) {
    fire = await runFireLoop(
      { url, groups: spec.groups, fireAt, waitlist: spec.waitlist, clockWarnings: sync.warnings },
      page, clock, (deadline) => clockService.waitPrecisely(deadline), logger,
    );
    if (fire.result.kind !== "LOGGED_OUT" || clock.now() >= fireAt + engineConfig.giveUpAfter) {
      break;
    }
    if (!(await recover("login"))) {
      return done();
    }
  }
  if (fire.result.kind === "CLICK_REFUSED") {
    logger?.log("job.click-refused", { lv: fire.result.lv, reason: fire.result.reason });
    notify("alarm", "job.click-refused");
  }
  const { outcome, lv, alert } = outcomeOf(fire);
  step({ type: "finished", outcome, lv, alert });
  try {
    deps.sink?.report({ kind: "job-finished", jobId: spec.id, outcome, lv, alert, clockWarnings: fire.clockWarnings });
  } catch (error) {
    logger?.log("job.sink-failed", { error: error instanceof Error ? error.message : String(error) });
  }
  return done();
}
