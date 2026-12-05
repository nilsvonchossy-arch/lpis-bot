import { safeLogger } from "./safe-logger.js";
import type { ClockService, MeasuredSync } from "../clock/clock-service.js";
import { engineConfig } from "../config.js";
import type { PageSnapshot } from "../lpis/model.js";
import type { ExactInstant, Opening } from "../lpis/opening.js";
import type { Clock, EngineEventSink, Logger, PageAdapter, Result } from "../ports.js";
import { evaluateDocument } from "./evaluate-document.js";
import { OpeningAnchors, type FireGateHandle, type FireRelease, type OpeningAnchor } from "./fire-gate.js";
import { runFireLoop, type FireReport } from "./fire-loop.js";
import { RequestGate } from "./request-gate.js";
import { openingKey, type OpeningKey, type SessionBrake } from "./session-brake.js";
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
  /** Exakte Öffnung (manuell oder Test, nur über `exactInstant`, D-047); sonst der minutengenaue Seitenwert. */
  readonly opensAt?: ExactInstant | null;
}

/** Zeitplan eines Laufs in Sekunden (04 §5, §10); Standard aus `engineConfig`, kürzer nur in Tests. */
export interface JobTimeline {
  readonly preflightBefore: number;
  readonly keepaliveEvery: number;
  readonly finalSyncBefore: number;
  /** Angenommene Session-Lebensdauer (Standard `engineConfig.sessionTtl`), für die Prüfung bei FINAL_SYNC (D-048). */
  readonly sessionTtl?: number;
}

/** Was der JobRunner von der Uhr braucht; der Scheduler reicht eine geteilte Messung für alle Aufträge durch. */
export type JobClock = Pick<ClockService, "measure" | "current" | "fireAt" | "waitPrecisely">;

export interface JobRunnerDeps {
  readonly clock: Clock;
  readonly page: PageAdapter;
  readonly session: SessionManager;
  readonly clockService: JobClock;
  readonly sink?: EngineEventSink;
  readonly logger?: Logger;
  readonly timeline?: JobTimeline;
  /** Andere aktive Aufträge desselben Planpunkts (L6); der Scheduler liefert sie, Standard: keine. */
  readonly conflicts?: () => readonly string[];
  /**
   * Versatz des gesamten Fristankers in Sekunden (nur Tests). Er verschiebt Freigabe, Gate-Fenster, Feuer-Schleife und
   * Erholung gemeinsam (R2); die Auslösereihenfolge bei gleicher Öffnung ordnet der Wartepunkt (`fireGate`, D-109).
   */
  readonly fireOffset?: number;
  /** Gemeinsamer Wartepunkt je Öffnung (D-109, AC-10), vom Scheduler; ohne ihn wartet der Auftrag allein präzise. */
  readonly fireGate?: FireGateHandle;
  /**
   * Unveränderliche Öffnungsanker je OpeningKey (D-128), vom Scheduler für alle Aufträge der Session geteilt; ohne ihn
   * ein eigenes Register für diesen Auftrag.
   */
  readonly anchors?: OpeningAnchors;
  /** Stopp durch den Nutzer (Scheduler.stop); direkt nach der Freigabe geprüft, dann kein Request (A3). */
  readonly stopRequested?: () => boolean;
  /** Wird bei jedem Zustandswechsel gerufen (Scheduler: Belegung der Planpunkte für L6). */
  readonly onPhase?: (phase: JobPhase) => void;
  /** Erzeugt nach einem Tab-Absturz einen neuen Tab (AC-29); ohne diese Funktion bleibt der Fehler bestehen. */
  readonly recreatePage?: () => PageAdapter;
  /** Session-Fehlerbremse über alle Tabs (D-049 a), vom Scheduler geteilt. */
  readonly brake?: SessionBrake;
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
      // Die Einstufung stammt aus der einzigen Auswertung `evaluateDocument` (K1.2); hier nur Abbildung.
      const { classification } = result;
      const outcome: JobOutcome = classification.kind === "NOT_REGISTERED_RETRY" ? "UNCLEAR" : classification.kind;
      return { outcome, lv: result.lv, alert: classification.alert };
    }
    case "NEVER_OPENED":
    case "GAVE_UP":
      return { outcome: result.kind, lv: null, alert: last?.snapshot.alert ?? null };
    case "LAYOUT":
      return { outcome: "UNCLEAR", lv: null, alert: null };
    case "CLICK_REFUSED":
      return { outcome: "UNCLEAR", lv: result.lv, alert: last?.snapshot.alert ?? null };
    case "SESSION_BRAKE":
      // Wird vom JobRunner vorher als NEEDS_ATTENTION behandelt; hier nur als letzter Ausweg laut.
      return { outcome: "UNCLEAR", lv: null, alert: null };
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
  const { clock, session, clockService } = deps;
  const logger = safeLogger(deps.logger);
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
    // Der Klickzähler ist kein Phasenwechsel (FIRING bleibt FIRING); nur echte Übergänge in die Historie.
    if (event.type !== "clicked") {
      phases.push(state.phase);
    }
    deps.onPhase?.(state.phase);
    for (const effect of result.effects) {
      if (effect.type === "notify") {
        notify(effect.level, effect.code);
      }
    }
    return true;
  };
  const done = (): JobRunReport => ({ state, phases, fire });

  // Tab-Absturz beim Laden (AC-29): neuen Tab erzeugen und über das Gate fortsetzen. Ein möglicher Klick beim
  // Absturz zählt und beendet den Lauf unklar (B10). Jede Navigation dieses
  // Auftrags läuft über ein einziges RequestGate (L3.1/L3.2); den PageAdapter selbst ruft der JobRunner nie auf.
  const gate = new RequestGate(deps.page, clock, logger, () => {
    if (!deps.recreatePage) {
      return null;
    }
    if (!step({ type: "tabCrashed" })) {
      notify("info", "job.tab-recreated");
    }
    return deps.recreatePage();
  }, deps.brake ? { brake: deps.brake, jobId: spec.id } : undefined);

  /** Generation der Session, zu der `url` gehört (D-128 Punkt 5). */
  let urlGeneration = -1;
  /**
   * Session-Pfad holen bzw. erneuern und die Kurs-URL neu auflösen (04 §9). N2: Pfad und Generation werden als ein
   * Stand gelesen (nach dem Warten auf `ensure`), damit die URL nie einer neueren Generation zugeschrieben wird.
   */
  const resolve = async (): Promise<boolean> => {
    const base = await session.ensure(spec.id);
    if (base.ok) {
      const now = session.snapshot();
      url = courseUrl(now.baseUrl ?? base.value, spec.sppId);
      urlGeneration = now.baseUrl === null ? -1 : now.generation;
    }
    return base.ok;
  };
  const anchors = deps.anchors ?? new OpeningAnchors(logger);
  /**
   * Geschätzter Öffnungszeitpunkt auf der Engine-Uhr, solange noch kein Anker feststeht: zuerst die LPIS-Zeit des
   * Auftrags (Offset noch unbekannt, wenige Sekunden), nach der ersten Uhrmessung umgerechnet.
   */
  let estimatedStart = Number.POSITIVE_INFINITY;
  let bound = false;
  /**
   * N1 (LB-40b-N3): Bindet das Gate an die Öffnung, sobald sie bekannt ist (aus `spec.opensAt` schon vor dem ersten
   * Load, sonst nach der ersten Seite). Danach geht jede Navigation dieses Auftrags, auch Initial-Load und
   * Login-Rücksprünge, mit diesem OpeningKey durch die Zulassung; Anker und Generation liest das Gate am Navigationspunkt.
   * Unbekannte Öffnung (Erkundung): ungebunden, ohne Fenster und Bremse, bis die Öffnung bekannt ist.
   */
  const bindOpening = (key: OpeningKey, estimate: number): void => {
    estimatedStart = estimate;
    if (bound) {
      return;
    }
    bound = true;
    gate.bind({
      key,
      anchor: () => anchors.get(key),
      prepUntil: () => estimatedStart,
      fireUntil: () => estimatedStart + engineConfig.giveUpAfter,
      current: () => urlGeneration >= 0 && session.generation === urlGeneration,
    });
  };
  /** Session wurde erneuert (N2): laut und weiter, neue URL (die alte wird nie geladen). */
  const rebaseUrl = async (): Promise<boolean> => {
    logger?.log("job.session-changed", { from: urlGeneration, to: session.generation });
    notify("info", "job.session-changed");
    return resolve();
  };
  const changed = (loaded: Result<PageSnapshot>): boolean =>
    !loaded.ok && loaded.error.code === "invalid-state" && loaded.error.details === "session-changed";
  /**
   * Vorbereitungs-Load (Preflight, Keepalive, FINAL_SYNC; D-128 Punkt 4): startet nur vor dem Anker (bzw. vor der
   * geschätzten Öffnung); beides liest das Gate erst am Navigationspunkt. Zu spät: kein Load, Info-Log, der erste
   * Fire-Load ersetzt ihn („suppressed“, still und weiter). Session erneuert: neue URL, ein weiterer Versuch.
   */
  const prepLoad = async (): Promise<Result<PageSnapshot> | "suppressed"> => {
    for (let attempt = 0; ; attempt++) {
      const loaded = await gate.load(url, Number.POSITIVE_INFINITY, "prep");
      if (!loaded.ok && loaded.error.code === "timeout") {
        logger?.log("job.prep-suppressed", { phase: state.phase });
        return "suppressed";
      }
      if (changed(loaded) && attempt === 0 && (await rebaseUrl())) {
        continue;
      }
      return loaded;
    }
  };
  /** Laden mit einmaliger Session-Erholung, falls die Seite ausgeloggt ist (vor ARMED, ohne Zustandswechsel). */
  const loadFresh = async (): Promise<Result<PageSnapshot>> => {
    let first = await gate.load(url);
    if (changed(first) && (await rebaseUrl())) {
      first = await gate.load(url);
    }
    if (!first.ok || first.value.kind !== "LOGGED_OUT") {
      return first;
    }
    session.reportExpired(urlGeneration);
    return (await resolve()) ? gate.load(url) : first;
  };
  /**
   * Session-Erholung aus einer aktiven Phase (AC-11): NEEDS_ATTENTION mit Alarm, Re-Login über den SessionManager
   * (bei interaktivem Login wartet er auf den Nutzer), neue Kurs-URL, dann `resume` zurück (PREFLIGHT bzw. FIRING).
   */
  const recover = async (reason: AttentionReason): Promise<boolean> => {
    if (!step({ type: "problem", reason })) {
      return false;
    }
    // N2: Die ausgeloggte Seite gehört zur Generation der URL; ist die Session schon erneuert, bleibt sie gültig.
    session.reportExpired(urlGeneration);
    if (!(await resolve())) {
      return false;
    }
    return step({ type: "resume" });
  };
  /** Endzustand setzen und melden (Feuer-Schleife oder Mini-Vorprüfung). */
  const finish = (outcome: JobOutcome, lv: string | null, alert: string | null, clockWarnings: FireReport["clockWarnings"]): void => {
    step({ type: "finished", outcome, lv, alert });
    try {
      deps.sink?.report({ kind: "job-finished", jobId: spec.id, outcome, lv, alert, clockWarnings });
    } catch (error) {
      logger?.log("job.sink-failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  /**
   * D-056: Mini-Vorprüfung in RECOVERING (nach Unterbrechung in FIRING). Session ist erneuert, die URL neu aufgelöst;
   * die Seite geht über das Gate und `evaluateDocument` („recovering“). Zeigt die Zielzeile schon Fixplatz oder
   * Warteliste (der Klick ging vor dem Logout durch), wird der Endzustand übernommen, ohne zweiten Klick. Die Klicks je
   * Gruppe zählen weiter (`clicksByGroup`). Ergebnis: weiter feuern, fertig oder gescheitert (laut).
   * GP5 (LB-42): Die absolute Feuerfrist gilt auch hier. Sie wird vor jedem Versuch geprüft (also nach jeder
   * Session-Erholung, die z. B. auf einen interaktiven Login warten kann) und bis ins Gate gereicht. Ist sie abgelaufen,
   * endet der Auftrag laut, ohne weitere Kursnavigation (L3, L5, AC-08): ohne bisherigen Klick GAVE_UP mit eigenem Hinweis
   * `job.recovery-deadline` (K2, D-120); nach einem Klick UNCLEAR mit Alarm (K1, PR-17), weil der Klick durchgegangen
   * sein kann und ohne Nachsehen kein sicheres „kein Platz“ gilt.
   */
  const recoveryCheck = async (clockWarnings: FireReport["clockWarnings"], deadline: number): Promise<"fire" | "done" | "failed"> => {
    // T1 (D-128): Die Bremse der Öffnung gilt auch hier (Fenster ab dem Anker aktiv): laut anhalten, keine Navigation.
    const braked = (loaded: Result<PageSnapshot>): boolean => {
      if (loaded.ok || loaded.error.code !== "invalid-state" || loaded.error.details !== "session-brake") {
        return false;
      }
      logger?.log("job.session-brake", { phase: state.phase });
      step({ type: "problem", reason: "load-brake" });
      return true;
    };
    const expired = (): boolean => {
      if (clock.now() < deadline) {
        return false;
      }
      const clicked = Object.values(state.clicksByGroup).some((count) => count > 0);
      logger?.log("job.recovery-deadline", { over: clock.now() - deadline, clicked });
      if (clicked) {
        notify("alarm", "job.click-outcome-unknown");
        finish("UNCLEAR", null, null, clockWarnings);
      } else {
        notify("alarm", "job.recovery-deadline");
        finish("GAVE_UP", null, null, clockWarnings);
      }
      return true;
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (expired()) {
        return "done";
      }
      const loaded = await gate.load(url, deadline);
      if (!loaded.ok && loaded.error.code === "timeout" && expired()) {
        return "done";
      }
      if (braked(loaded)) {
        return "failed";
      }
      if (changed(loaded)) {
        if (!(await rebaseUrl())) {
          step({ type: "problem", reason: "login" });
          return "failed";
        }
        continue;
      }
      if (!loaded.ok) {
        step({ type: "problem", reason: "network", details: loaded.error.code });
        return "failed";
      }
      const clicked = Object.values(state.clicksByGroup).some((count) => count > 0);
      const verdict = evaluateDocument(loaded.value, spec, new Map(Object.entries(state.clicksByGroup)), "recovering", clicked);
      logger?.log("job.recovery-check", { kind: verdict.kind, attempt });
      switch (verdict.kind) {
        case "logged-out":
          if (!(await recover("login"))) {
            return "failed";
          }
          continue;
        case "layout":
          step({ type: "problem", reason: "layout" });
          return "failed";
        case "settled": {
          const outcome: JobOutcome = verdict.classification.kind === "NOT_REGISTERED_RETRY" ? "UNCLEAR" : verdict.classification.kind;
          finish(outcome, verdict.lv, verdict.classification.alert, clockWarnings);
          return "done";
        }
        case "refused":
          logger?.log("job.click-refused", { lv: verdict.lv, reason: verdict.reason });
          notify("alarm", "job.click-refused");
          finish("UNCLEAR", verdict.lv, null, clockWarnings);
          return "done";
        default: {
          // B11: „recovered“ nur mit gefundener Zielzeile, sonst laut wie in der regulären Vorprüfung (lv-missing).
          const page = loaded.value;
          if (page.kind !== "GROUPS" || !spec.groups.some((lv) => page.rowsByLv[lv])) {
            step({ type: "problem", reason: "lv-missing", details: page.kind === "GROUPS" ? null : page.kind });
            return "failed";
          }
          // Mini-Vorprüfung ohne Unterbrechung (Generationswechsel in FIRING): direkt weiter feuern.
          return state.phase !== "RECOVERING" || step({ type: "recovered" }) ? "fire" : "failed";
        }
      }
    }
    step({ type: "problem", reason: "login" });
    return "failed";
  };
  /**
   * Prüfung einer schon geladenen Seite vor dem Feuern (Preflight, Keepalive, FINAL_SYNC; 04 §9, L5): Netzfehler,
   * Layout, fehlende Wunsch-LV und verschobene Öffnung → NEEDS_ATTENTION (laut). Lädt selbst nichts (L3).
   * Liefert die Seite, „logged-out“ (Erholung beim Aufrufer) oder null (Problem gemeldet).
   */
  const checkPage = (loaded: Result<PageSnapshot> | "suppressed", opensAt: Opening | null): Groups | "logged-out" | "suppressed" | null => {
    if (loaded === "suppressed") {
      return loaded;
    }
    if (!loaded.ok && loaded.error.code === "invalid-state" && loaded.error.details === "session-brake") {
      step({ type: "problem", reason: "load-brake" });
      return null;
    }
    if (!loaded.ok) {
      step({ type: "problem", reason: "network", details: loaded.error.code });
      return null;
    }
    const snapshot = loaded.value;
    if (snapshot.kind === "LOGGED_OUT") {
      return "logged-out";
    }
    if (snapshot.kind !== "GROUPS") {
      step({ type: "problem", reason: "layout", details: snapshot.kind });
      return null;
    }
    if (!spec.groups.some((lv) => snapshot.rowsByLv[lv])) {
      step({ type: "problem", reason: "lv-missing" });
      return null;
    }
    if (opensAt !== null && snapshot.opensAt !== null && snapshot.opensAt !== opensAt) {
      step({ type: "problem", reason: "opening-changed" });
      return null;
    }
    return snapshot;
  };
  /** Preflight-Prüfung der Seite; nach Erholung erneut. Liefert die Seite oder null (dann NEEDS_ATTENTION). */
  const preflight = async (opensAt: Opening | null): Promise<Groups | "suppressed" | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const checked = checkPage(await prepLoad(), opensAt);
      if (checked === "logged-out") {
        if (!(await recover("login"))) {
          return null;
        }
        continue;
      }
      return checked;
    }
    step({ type: "problem", reason: "login" });
    return null;
  };

  /** Ablauf des Auftrags; eine unerwartete Ausnahme setzt nur diesen Auftrag auf NEEDS_ATTENTION (AC-29). */
  const body = async (): Promise<void> => {
    // N1: Öffnung aus dem Auftrag bekannt → Bindung vor dem ersten Load (auch Login-Rücksprünge laufen darüber).
    if (spec.opensAt !== undefined && spec.opensAt !== null) {
      bindOpening(openingKey(spec.opensAt, spec.id), spec.opensAt);
    }
    // 1. Session, Seite, Validierung (READY verlangt keine Kollision im Planpunkt, L6).
    if (!(await resolve())) {
      notify("alarm", "job.session-unavailable");
      return;
    }
    const scanned = await loadFresh();
    const snapshot = scanned.ok && scanned.value.kind === "GROUPS" ? scanned.value : null;
    // „Jetzt anmelden“ nur, wenn die einzige Auswertung ein Klickziel findet (K1.2): offen, erlaubte aktive Bedienung.
    const openNow = snapshot !== null && snapshot.opensAt === null &&
      evaluateDocument(snapshot, spec, new Map(), "initial").kind === "target";
    if (snapshot?.openingRejected && (spec.opensAt ?? null) === null) {
      // D-047/L5: Ein nicht minutengenauer „ab …“-Wert wird nie gerundet, sondern laut gemeldet.
      logger?.log("job.opening-rejected", { text: snapshot.openingRejected });
      notify("alarm", "job.opening-rejected");
      return;
    }
    const opensAt: Opening | null = spec.opensAt ?? snapshot?.opensAt ?? null;
    const conflicts = deps.conflicts?.() ?? [];
    if (!step({
      type: "validate",
      check: {
        planPointFound: snapshot !== null && spec.groups.some((lv) => snapshot.rowsByLv[lv]),
        groups: spec.groups.length, opensAt: openNow ? null : opensAt, openNow, conflicts,
      },
    })) {
      return;
    }

    let sync: MeasuredSync;
    let fireAt: number;
    // B12: Die Öffnung für die Session-Bremse kommt aus opensAt des Auftrags, nicht aus dem gestaffelten fireAt.
    const opening = openingKey(openNow ? null : opensAt, spec.id);
    if (!openNow && opensAt !== null) {
      bindOpening(opening, opensAt);
    }
    let anchor: OpeningAnchor;
    if (openNow) {
      // „Jetzt anmelden“ (AC-26): offen ohne „ab …“-Zeitstempel, Button aktiv → PREFLIGHT → FIRING sofort.
      if (!step({ type: "fireNow", opensAt: snapshot.opensAt, buttonActive: true, conflicts })) {
        return;
      }
      sync = await clockService.current();
      if (!step({ type: "preflightOk" })) {
        return;
      }
      fireAt = clock.now();
      anchor = anchors.fix(opening, fireAt + (deps.fireOffset ?? 0));
      bindOpening(opening, anchor.start);
      gate.setWindow(anchor);
    } else {
      if (opensAt === null || !step({ type: "arm", conflicts })) {
        return;
      }
      // 2. Zeitplan auf der Engine-Uhr (P-009): LPIS-Zeit − Offset.
      sync = await clockService.measure();
      const engineAt = (lpis: number) => lpis - sync.offset;
      bindOpening(opening, engineAt(opensAt));
      await clock.sleepUntil(engineAt(opensAt - timeline.preflightBefore));
      if (!step({ type: "preflightDue" }) || !(await preflight(opensAt))) {
        return;
      }
      if (!step({ type: "preflightOk" })) {
        return;
      }
      // 3. HOLDING: Keepalive-Reload; dabei Login, Tabelle, Wunsch-LV, Öffnungszeit und Netz prüfen (04 §9, N-2).
      const finalSyncAt = () => engineAt(opensAt - timeline.finalSyncBefore);
      // N5: Das Raster folgt dem tatsächlichen letzten Start (auch nach Erholung, verspätetem Keepalive oder Ersatz-Load).
      for (let next = gate.lastStartedAt + timeline.keepaliveEvery; next < finalSyncAt(); next = gate.lastStartedAt + timeline.keepaliveEvery) {
        await clock.sleepUntil(next);
        const kept = checkPage(await prepLoad(), opensAt);
        if (kept === null) {
          return;
        }
        if (kept === "suppressed") {
          break;
        }
        if (kept === "logged-out") {
          if (!(await recover("login")) || !(await preflight(opensAt)) || !step({ type: "preflightOk" })) {
            return;
          }
        }
      }
      // 4. FINAL_SYNC: Uhr neu messen, fireAt neu berechnen, letzter Reload mit Session-Prüfung.
      await clock.sleepUntil(finalSyncAt());
      if (!step({ type: "finalSyncDue" })) {
        return;
      }
      // D-048: kostenlose Prüfung ohne Request. Ist die Session älter als TTL − Marge (gemessen ab dem Login, also
      // auch für absolute Abläufe sicher), erneuern wir sie jetzt, damit die Erholung nicht erst in FIRING nötig wird.
      const current = session.current;
      const ttl = timeline.sessionTtl ?? engineConfig.sessionTtl;
      if (current.phase === "LOGGED_IN" && current.since !== null && clock.now() - current.since > ttl - engineConfig.sessionRenewMargin) {
        logger?.log("job.session-renew", { age: clock.now() - current.since, ttl });
        session.reportExpired(urlGeneration);
        if (!(await resolve())) {
          step({ type: "problem", reason: "login" });
          return;
        }
      }
      sync = await clockService.measure();
      // D-128: Der Anker der Öffnung steht ab hier fest (der erste Auftrag legt ihn fest, alle weiteren übernehmen ihn,
      // auch mit abweichender Uhrschätzung); sein festes Fenster gilt sofort im Gate.
      fireAt = clockService.fireAt(opensAt, sync, url);
      anchor = anchors.fix(opening, fireAt + (deps.fireOffset ?? 0));
      gate.setWindow(anchor);
      // Letzter Reload mit derselben Prüfung wie Preflight und Keepalive (N-2), nur vor dem Anker (sonst ersetzt ihn der
      // erste Fire-Load).
      const last = checkPage(await prepLoad(), opensAt);
      if (last === null) {
        return;
      }
      if (last === "logged-out") {
        if (!(await recover("login")) || !(await preflight(opensAt)) || !step({ type: "preflightOk" }) || !step({ type: "finalSyncDue" })) {
          return;
        }
      }
      if (!step({ type: "fireDue" })) {
        return;
      }
    }

    // 5. FIRING. Ein unveränderlicher Anker je Öffnung (D-128): Gate-Fenster, Bremse, `nextLoadAt`, Feuer-Schleife und
    // Erholung benutzen dieselben Werte; die individuelle Wartezeit (`release.deadline`) bestimmt nur das Warten.
    if (deps.fireGate && !openNow && opensAt !== null) {
      let release: FireRelease;
      try {
        release = await deps.fireGate.join(opensAt, anchor.start);
      } catch (error) {
        // A4: Fehler des Wartepunkts laut, dann der bestehende Ausnahmeweg (NEEDS_ATTENTION) ohne Request.
        logger?.log("fire.gate-error", { error: error instanceof Error ? error.message : String(error) });
        notify("alarm", "fire.gate-error");
        throw error;
      }
      // Kein Timer zwischen Freigabe und Dispatch: nur synchrone Prüfungen bis zum ersten gate.load.
      if (!release.shared) {
        // A4: verspäteter Beitritt, einzeln gefeuert (laut und weiter).
        notify("info", "fire.late-join");
      }
      // A3: entschärft/gestoppt zwischen Beitritt und Freigabe → kein Request (laut über job.stopped-by-user).
      if (deps.stopRequested?.()) {
        logger?.log("fire.stopped-before-release", { rank: release.rank });
        step({ type: "stop" });
        return;
      }
      if (state.phase !== "FIRING") {
        logger?.log("fire.not-firing-after-release", { phase: state.phase });
        return;
      }
    } else {
      await clockService.waitPrecisely(anchor.start);
      // D-128 Punkt 7: Stopp auch im Einzel-Wartepfad (ohne Wartepunkt) vor dem ersten Request.
      if (deps.stopRequested?.()) {
        logger?.log("fire.stopped-before-release", { rank: null });
        step({ type: "stop" });
        return;
      }
    }
    const deadline = anchor.fireDeadline;
    // A3: Session schon verloren gemeldet (anderer Auftrag sah den Logout) → nicht mit der alten Session feuern,
    // sondern laut über die Erholung mit Mini-Vorprüfung (AC-11, D-056).
    let lostBeforeFire = session.current.phase !== "LOGGED_IN";
    if (lostBeforeFire) {
      logger?.log("fire.session-lost-before-release", { phase: session.current.phase });
    } else if (session.generation !== urlGeneration) {
      // D-128 Punkt 5 (T6): Die Session wurde während des Wartens erneuert (anderer Auftrag, Nutzer). Die alte Kurs-URL
      // wird nie geladen: laut (Warnung), URL neu auflösen, Mini-Vorprüfung, dann weiter feuern.
      logger?.log("fire.session-changed", { from: urlGeneration, to: session.generation });
      if (!(await rebaseUrl())) {
        step({ type: "problem", reason: "login" });
        return;
      }
      const checked = await recoveryCheck(sync.warnings, deadline);
      if (checked !== "fire") {
        return;
      }
    }
    // Feuer-Schleife; ausgeloggt → Erholung und weiter mit derselben Frist (S14–S16).
    for (;;) {
      if (!lostBeforeFire) {
        const previous: FireReport | null = fire;
        const report: FireReport = await runFireLoop(
          {
            url, groups: spec.groups, fireAt: anchor.start, opening, waitlist: spec.waitlist, clockWarnings: sync.warnings,
            clicksByGroup: state.clicksByGroup, onClick: (lv) => void step({ type: "clicked", lv }),
          },
          gate, clock, () => Promise.resolve(), logger,
        );
        // Ohne neue Beobachtung (das Gate durfte vor der Frist nicht mehr laden) bleibt die letzte stehen: ausgeloggt.
        fire = report.loads === 0 && previous?.result.kind === "LOGGED_OUT" ? { ...report, result: previous.result } : report;
        if (fire.result.kind !== "LOGGED_OUT" || clock.now() >= deadline) {
          break;
        }
      }
      const renewed = !lostBeforeFire && session.current.phase === "LOGGED_IN" && session.generation !== urlGeneration;
      lostBeforeFire = false;
      if (renewed) {
        // N2: Die Seite (bzw. die abgelehnte Navigation) gehörte zur alten Generation; die neue Session bleibt gültig.
        if (!(await rebaseUrl())) {
          step({ type: "problem", reason: "login" });
          return;
        }
      } else if (!(await recover("login"))) {
        // D-056: nach der Erholung nie direkt feuern, sondern über RECOVERING mit Mini-Vorprüfung.
        return;
      }
      const next = await recoveryCheck(fire?.clockWarnings ?? sync.warnings, deadline);
      if (next !== "fire") {
        return;
      }
    }
    if (fire === null) {
      return;
    }
    if (fire.result.kind === "SESSION_BRAKE") {
      // D-049 a: Fehlerbremse der Session — laut anhalten, keine weiteren Aufrufe (L3, L5).
      logger?.log("job.session-brake", { loads: fire.loads, clicks: fire.clicks });
      step({ type: "problem", reason: "load-brake" });
      return;
    }
    if (fire.result.kind === "CLICK_REFUSED") {
      logger?.log("job.click-refused", { lv: fire.result.lv, reason: fire.result.reason });
      switch (fire.result.reason) {
        case "synthetic-signature":
          notify("alarm", "job.click-synthetic-signature");
          break;
        case "click-outcome-unknown":
          notify("alarm", "job.click-outcome-unknown");
          break;
        default:
          notify("alarm", "job.click-refused");
      }
    }
    const { outcome, lv, alert } = outcomeOf(fire);
    finish(outcome, lv, alert, fire.clockWarnings);
  };

  try {
    await body();
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    logger?.log("job.exception", { details });
    if (!step({ type: "problem", reason: "exception", details })) {
      notify("alarm", "job.attention.exception");
    }
  }
  return done();
}
