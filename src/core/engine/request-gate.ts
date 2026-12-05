import { safeLogger } from "./safe-logger.js";
import { engineConfig } from "../config.js";
import type { ClickTarget, PageSnapshot } from "../lpis/model.js";
import type { Clock, Logger, NavigationAdmission, PageAdapter, Result } from "../ports.js";
import type { OpeningAnchor } from "./fire-gate.js";
import { openingKey, type OpeningKey, type SessionBrake } from "./session-brake.js";

const burstEnd = engineConfig.retryPauses[0].until;
const burstLimit = engineConfig.openingLoadBudget - engineConfig.openingLoadReserve;
const unknownClick = { ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } } as const;

/** Backoff nach Zeit seit fireAt (L3, AC-08); nie unter `minRetryPause`. */
export function retryPause(sinceFire: number): number {
  const step = engineConfig.retryPauses.find(({ until }) => sinceFire < until);
  return Math.max(step?.pause ?? engineConfig.minRetryPause, engineConfig.minRetryPause);
}

/**
 * Zeitpunkt des nächsten Ladevorgangs (L3, AC-08). Grundtakt `retryPause` ab Start der letzten Navigation. In den
 * ersten `openingWindow` Sekunden gilt zusätzlich das Budget `openingLoadBudget` für alle Navigationen (Laden und
 * Absenden, L3.1): im Burst (bis zur ersten Pausenstufe, 2 s) höchstens Budget − Reserve, danach verteilen sich die
 * restlichen gleichmäßig bis zum Fensterende; ist das Budget verbraucht, erst nach dem Fenster wieder.
 */
export function nextLoadAt(fireAt: number, lastStarted: number, now: number, loadsInWindow: number): number {
  const since = now - fireAt;
  const paced = lastStarted + retryPause(since);
  const windowEnd = fireAt + engineConfig.openingWindow;
  if (now >= windowEnd) {
    return paced;
  }
  if (since < burstEnd && loadsInWindow < burstLimit) {
    return paced;
  }
  const remaining = engineConfig.openingLoadBudget - loadsInWindow;
  if (remaining <= 0) {
    return Math.max(paced, windowEnd);
  }
  return Math.max(paced, now + (windowEnd - now) / (remaining + 1));
}

/** Lesefehler, die während einer Warteseite nur eine Navigation des Browsers selbst bedeuten (D-061 e, LB-31 B1). */
const TRANSIENT_DURING_BUSY = new Set(["observe-failed", "navigation-in-progress"]);

/** Zähler des Gates (Timeline und Tests). */
export interface GateStats {
  readonly loads: number;
  readonly submits: number;
  /** Navigationen im Öffnungsfenster (Laden + Absenden), gegen `openingLoadBudget`. */
  readonly inWindow: number;
  /** Navigationen, die der Browser selbst ausgelöst hat (meta refresh, Seiten-JS): aufgezeichnet, nie blockiert (D-061 e). */
  readonly selfNavigations: number;
}

/**
 * Der einzige Netzweg eines Tabs (LB-22b, Skizze §3): Laden, Absenden und das Abwarten einer Warteseite laufen nur
 * hier, mit einem gemeinsamen L3-Budget und nie zwei Aufrufen zugleich. Feuer-Schleife und JobRunner sehen den
 * `PageAdapter` nicht; ein Statik-Test belegt, dass seine Methoden nur hier aufgerufen werden.
 *
 * Absenden zählt ins Budget (L3.1), wird aber nicht durch den Grundtakt verzögert (der Klick folgt dem Laden desselben
 * Versuchs sofort); der Burst und das gesamte Fenster begrenzen auch den Submit. Liefert Laden oder Absenden eine
 * Warteseite, liest das Gate dasselbe Dokument erneut, ohne neu zu laden (L3.2, B4). Ein abgestürzter Tab wird über
 * `onCrash` neu erzeugt (AC-29).
 */
/**
 * Bindung eines Gates an die Öffnung seines Auftrags (LB-40b-N3, N1/N2): sobald die Öffnung bekannt ist, geht jede
 * Navigation mit diesem OpeningKey durch die Zulassung; Anker und Session-Generation werden erst am Navigationspunkt
 * gelesen. Ohne Bindung (Erkundung, unbekannte Öffnung) gibt es kein Öffnungsfenster und keine Bremse.
 */
export interface GateBinding {
  readonly key: OpeningKey;
  /** Aktueller Anker der Öffnung (Register), am Navigationspunkt gelesen. */
  readonly anchor: () => Pick<OpeningAnchor, "key" | "start" | "fireDeadline"> | undefined;
  /** Spätester Start einer Vorbereitung, solange noch kein Anker feststeht (geschätzte Öffnung). */
  readonly prepUntil: () => number;
  /** Spätester Start jeder anderen Navigation, solange noch kein Anker feststeht (geschätzte Feuerfrist). */
  readonly fireUntil: () => number;
  /** Gehört die geladene bzw. zu ladende Kurs-URL noch zur aktuellen Session-Generation? */
  readonly current: () => boolean;
}

/** Zweck einer Navigation: Vorbereitung endet am Anker (D-128 Punkt 4), alles andere an der Feuerfrist. */
export type NavigationPurpose = "prep" | "page";

export class RequestGate {
  private fireAt: number | null = null;
  private opening: OpeningKey | null = null;
  private lastStarted = Number.NEGATIVE_INFINITY;
  private active = false;
  private counts = { loads: 0, submits: 0, inWindow: 0, selfNavigations: 0 };
  private busySettled = false;
  private binding: GateBinding | null = null;
  private readonly identity = Symbol("gate");
  /** Nie werfend (R4): Protokollierung unterbricht keinen Unknown-Pfad. */
  private readonly logger: Logger | undefined;

  constructor(
    private page: PageAdapter,
    private readonly clock: Clock,
    logger?: Logger,
    private readonly onCrash?: () => PageAdapter | null,
    /** Session-Fehlerbremse über alle Tabs (D-049 a); ohne sie gilt nur das Budget dieses Gates. */
    private readonly brake?: { readonly brake: SessionBrake; readonly jobId: string },
  ) {
    this.logger = safeLogger(logger);
  }

  get stats(): GateStats {
    return { ...this.counts };
  }

  /** Start der letzten Navigation (Engine-Uhr). */
  get lastStartedAt(): number {
    return this.lastStarted;
  }

  /** Ob das letzte Ergebnis von Laden/Absenden eine abgewartete Warteseite war (Kontext `after-busy`). */
  get lastSettledBusy(): boolean {
    return this.busySettled;
  }

  /**
   * Öffnungsfenster aus dem unveränderlichen Anker der Öffnung (D-128): ab `anchor.start` gelten Burst, festes
   * 10-s-Budget [start, start + 10 s), Backoff nach AC-08 und die Session-Bremse des OpeningKey, unabhängig davon, ob
   * schon eine Feuer-Schleife läuft. Einmal gesetzt, ändert sich das Fenster nicht mehr (auch nicht nach Erholung).
   */
  setWindow(anchor: Pick<OpeningAnchor, "key" | "start">): void {
    if (this.fireAt !== null) {
      if (this.fireAt !== anchor.start) {
        this.logger?.log("gate.window-fixed", { kept: this.fireAt, ignored: anchor.start });
      }
      return;
    }
    this.fireAt = anchor.start;
    if (this.brake) {
      this.opening = anchor.key;
      this.brake.brake.register(this.brake.jobId, this.identity, this.opening);
    }
    this.logger?.log("gate.window", { start: anchor.start });
  }

  /** Bindet das Gate an die Öffnung des Auftrags (N1); ab hier gilt die Bremse dieses OpeningKey. */
  bind(binding: GateBinding): void {
    this.binding = binding;
    if (this.brake && (this.opening === null || this.fireAt === null)) {
      this.opening = binding.key;
      this.brake.brake.register(this.brake.jobId, this.identity, binding.key);
    }
  }

  /** Feuer-Schleife ohne vorher gesetzten Anker (direkte Aufrufe, Tests): wie `setWindow`, sonst ohne Wirkung. */
  openWindow(fireAt: number, opening?: OpeningKey): void {
    this.setWindow({ start: fireAt, key: opening ?? openingKey(null, this.brake?.jobId ?? "") });
  }

  /** Frühester Start der nächsten Navigation. */
  nextAt(): number {
    const now = this.clock.now();
    return this.fireAt === null
      ? Math.max(now, this.lastStarted + engineConfig.minRetryPause)
      : Math.max(now, nextLoadAt(this.fireAt, this.lastStarted, now, this.counts.inWindow));
  }

  /** Lädt die Seite frisch, frühestens zu `nextAt()`; eine Warteseite wird ohne neues Laden abgewartet. */
  async load(url: string, busyUntil = Number.POSITIVE_INFINITY, purpose: NavigationPurpose = "page"): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      let result = await this.loadOnce(url, busyUntil, purpose);
      if (this.crashed(result)) {
        result = await this.loadOnce(url, busyUntil, purpose);
      }
      return this.settleBusy(result, busyUntil);
    });
  }

  /** Frist einer Navigation: eigene Frist und, bei Bindung, Anker bzw. Schätzung (am Navigationspunkt gelesen). */
  private deadlineOf(deadline: number, purpose: NavigationPurpose): number {
    const binding = this.binding;
    if (!binding) {
      return deadline;
    }
    const anchor = binding.anchor();
    const bound = purpose === "prep" ? anchor?.start ?? binding.prepUntil() : anchor?.fireDeadline ?? binding.fireUntil();
    return Math.min(deadline, bound);
  }

  private async loadOnce(url: string, deadline: number, purpose: NavigationPurpose): Promise<Result<PageSnapshot>> {
    for (;;) {
      const until = this.deadlineOf(deadline, purpose);
      await this.clock.sleepUntil(Math.min(this.nextAt(), until));
      if (this.clock.now() >= this.deadlineOf(deadline, purpose)) {
        return { ok: false, error: { code: "timeout" } };
      }
      // D-128: Zulassung und Buchung am Navigationsaufruf im Adapter (nach Tab-Bereitstellung), nie vorher.
      const admission = this.admission("load", deadline, purpose);
      const result = await this.page.loadAndScan(url, admission.admit);
      admission.settle(result);
      if (!result.ok && result.error.code === "invalid-state" && result.error.details === "budget") {
        // Budget erschöpft (still und weiter): nächster getakteter Versuch, nicht ohne Pause.
        await this.clock.sleepUntil(Math.max(this.nextAt(), this.clock.now() + engineConfig.minRetryPause));
        continue;
      }
      return result;
    }
  }

  /**
   * Zulassung einer Navigation (D-128, LB-40b-N3), atomar am Adapter: Anker lesen (Fenster setzen) → Frist →
   * Session-Generation → Bremse ausgelöst? → Fensterbudget → Platz reservieren (Gate-Zähler und Bremse, derselbe
   * Zeitpunkt). `start` bucht den Start mit dem Zeitpunkt der Zulassung. `settle` nach dem Adapter: Ein sicher
   * abgelehnter Klick gibt die Reservierung frei; ein möglicher Klick bleibt gebucht. Navigiert ein Adapter ohne
   * Zulassung, ist das ein Vertragsfehler (N4): gebucht und laut (Ausnahme), bei einem Klick ein unklarer Ausgang.
   */
  private admission(kind: "load" | "submit", deadline: number, purpose: NavigationPurpose = "page"): {
    readonly admit: NavigationAdmission;
    readonly settle: (result: Result<PageSnapshot>) => void;
  } {
    let asked = false;
    let admittedAt: number | null = null;
    let reserved: { readonly brake: SessionBrake | null; readonly key: OpeningKey | null } | null = null;
    let booked = false;
    const start = () => {
      if (!booked) {
        booked = true;
        this.started(kind, admittedAt ?? this.clock.now());
      }
    };
    const release = () => {
      if (reserved && !booked) {
        this.counts.inWindow = Math.max(0, this.counts.inWindow - 1);
        if (reserved.brake && reserved.key !== null) {
          reserved.brake.release(reserved.key);
        }
        reserved = null;
        this.logger?.log("gate.reservation-released", { kind });
      }
    };
    const admit: NavigationAdmission = () => {
      asked = true;
      const anchor = this.binding?.anchor();
      if (anchor) {
        this.setWindow(anchor);
      }
      const now = this.clock.now();
      const until = this.deadlineOf(deadline, purpose);
      if (now >= until) {
        this.logger?.log("gate.late-start", { kind, purpose, over: now - until });
        return { ok: false, error: { code: "timeout", details: "late-start" } };
      }
      if (this.binding && !this.binding.current()) {
        this.logger?.log("gate.session-changed", { kind });
        return { ok: false, error: { code: "invalid-state", details: "session-changed" } };
      }
      const key = this.opening;
      const brake = this.brake && key !== null ? this.brake.brake : null;
      if (brake && key !== null && brake.isTripped(key)) {
        return this.brakeRefusal(brake, key);
      }
      const inWindow = this.inOpeningWindow(now);
      if (inWindow) {
        const limit = this.fireAt !== null && now - this.fireAt < burstEnd ? burstLimit : engineConfig.openingLoadBudget;
        if (this.counts.inWindow >= limit) {
          this.logger?.log("gate.budget-exhausted", { kind, inWindow: this.counts.inWindow });
          return { ok: false, error: { code: "invalid-state", details: "budget" } };
        }
        if (brake && key !== null && !brake.admit(key)) {
          return this.brakeRefusal(brake, key);
        }
        this.counts.inWindow += 1;
        reserved = { brake, key };
      }
      admittedAt = now;
      return { ok: true, value: { start } };
    };
    const settle = (result: Result<PageSnapshot>) => {
      if (!asked && !booked) {
        // Ohne Zulassung kann der Adapter nur vor jeder Navigation abgebrochen haben (z. B. Tab schon abgestürzt).
        // Liefert er trotzdem eine Seite (bzw. bei einem Klick keinen sicheren Abbruch), hat er ohne Zulassung navigiert.
        const safe = !result.ok && (kind === "load" || result.error.code === "invalid-state" || result.error.code === "busy");
        if (!safe) {
          start();
          this.logger?.log("gate.admission-missing", { kind });
          throw new Error(`Port-Vertrag verletzt: ${kind} ohne Zulassung (D-128)`);
        }
        return;
      }
      if (!asked || admittedAt === null || booked) {
        return;
      }
      const safeRefusal = !result.ok && (result.error.code === "invalid-state" || result.error.code === "busy");
      if (kind === "submit" && safeRefusal) {
        release();
      } else {
        start();
      }
    };
    return { admit, settle };
  }

  private brakeRefusal(brake: SessionBrake, key: OpeningKey): { ok: false; error: { code: "invalid-state"; details: string } } {
    this.logger?.log("gate.session-brake", { count: brake.count(key), limit: brake.limit(key) });
    return { ok: false, error: { code: "invalid-state", details: "session-brake" } };
  }

  /** Echter Klick über den Adapter (dort `checkClick` und frisches Urteil); zählt ins Budget (L3.1). */
  async submit(target: ClickTarget, busyUntil = Number.POSITIVE_INFINITY): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      // D-128: Zulassung im Adapter direkt vor dem Klick; ein sicher abgelehnter Klick gibt seine Reservierung frei.
      const admission = this.admission("submit", Number.POSITIVE_INFINITY);
      // LB-INT3: B10 (worker-3) und N1 (worker-2) vereinigt. Eine Ausnahme, jeder Lesefehler nach einer BUSY-Antwort
      // und jeder Fehler außer invalid-state/busy (Adapter hat sicher nicht geklickt) gelten als unklarer Klickausgang.
      let result: Result<PageSnapshot>;
      try {
        result = await this.page.clickAndWait(target, admission.admit);
        admission.settle(result);
      } catch (error) {
        try {
          admission.settle({ ok: false, error: { code: "io" } });
        } catch {
          // Vertragsfehler schon gebucht; der Ausgang bleibt unklar.
        }
        this.logger?.log("gate.click-outcome-unknown", { code: "exception", details: error instanceof Error ? error.message : String(error) });
        return unknownClick;
      }
      // GP2 (LB-42): Das gesamte Abwarten nach einem möglichen Klick steht unter der Unknown-Regel. Es liest nur noch
      // lokal und erzeugt keinen neuen Tab (ein neuer Tab brächte keine Klarheit und könnte laden); auch eine Ausnahme
      // aus diesem Pfad ergibt einen unklaren Klickausgang statt eines allgemeinen Fehlers.
      let settled: Result<PageSnapshot>;
      try {
        settled = await this.settleBusy(result, busyUntil, false);
      } catch (error) {
        this.logger?.log("gate.click-outcome-unknown", { code: "exception", details: error instanceof Error ? error.message : String(error) });
        return unknownClick;
      }
      if (result.ok && !settled.ok) {
        // Nach einer BUSY-Antwort kann ein Lesefehler kein sicherer Klickabbruch mehr sein (B10).
        this.logger?.log("gate.click-outcome-unknown", { code: settled.error.code, details: settled.error.details ?? "after-busy" });
        return unknownClick;
      }
      return this.clickOutcome(settled);
    });
  }

  /**
   * B10/N1 (LB-27, LB-31): Nur invalid-state und busy belegen, dass der Adapter nicht geklickt hat. Jeder andere Fehler
   * (crashed, io, timeout …, auch beim Abwarten einer Warteseite danach) kann nach einem ausgelösten Klick kommen:
   * dann unklar statt eines zweiten Klicks. Der Submit bleibt im Budget, der Tab wird hier nicht neu erzeugt.
   */
  private clickOutcome(result: Result<PageSnapshot>): Result<PageSnapshot> {
    if (result.ok || result.error.code === "invalid-state" || result.error.code === "busy") {
      return result;
    }
    this.logger?.log("gate.click-outcome-unknown", { code: result.error.code, details: result.error.details ?? "" });
    return unknownClick;
  }

  /** Liest das aktuelle Dokument erneut, ohne Netz (kein Budget). */
  async observe(): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => this.observeNow());
  }

  /** Lokales Lesen; `recreate`: ein abgestürzter Tab wird über `onCrash` ersetzt (nie nach einem möglichen Klick, GP2). */
  private async observeNow(recreate = true): Promise<Result<PageSnapshot>> {
    let result: Result<PageSnapshot>;
    try {
      result = await this.page.scan();
    } catch (error) {
      // Lesen genau während einer Selbst-Navigation des Browsers (meta refresh): kein Abbruch, später erneut lesen.
      this.logger?.log("gate.observe-failed", { error: error instanceof Error ? error.message : String(error) });
      return { ok: false, error: { code: "io", details: "observe-failed" } };
    }
    if (recreate && this.crashed(result)) {
      return { ok: false, error: { code: "io", details: "tab-recreated" } };
    }
    return result;
  }

  /** Warteseite: dasselbe Dokument erneut lesen, bis die Tabelle steht oder `busyTimeout`/Frist abläuft (L3.2). */
  private async settleBusy(first: Result<PageSnapshot>, busyUntil: number, recreate = true): Promise<Result<PageSnapshot>> {
    this.busySettled = first.ok && first.value.kind === "BUSY";
    if (!first.ok || first.value.kind !== "BUSY") {
      return first;
    }
    const until = Math.min(this.clock.now() + engineConfig.busyTimeout, busyUntil);
    let current: Result<PageSnapshot> = first;
    while (current.ok && current.value.kind === "BUSY" && this.clock.now() < until) {
      await this.clock.sleepUntil(Math.min(this.clock.now() + engineConfig.busyPoll, until));
      const observed = await this.observeNow(recreate);
      // Lesen während einer Selbst-Navigation (observe-failed, navigation-in-progress): bis zur Frist erneut lesen (B1).
      current = !observed.ok && TRANSIENT_DURING_BUSY.has(observed.error.details ?? "") ? first : observed;
      this.recordSelfNavigations();
    }
    this.logger?.log("gate.busy-ended", { kind: current.ok ? current.value.kind : current.error.code, loads: this.counts.loads });
    return current;
  }

  /** Bucht einen Start zum Zeitpunkt der Zulassung (`at`); der Fensterplatz ist dann schon reserviert (N3). */
  private started(kind: "load" | "submit", at: number): void {
    this.recordSelfNavigations();
    this.lastStarted = at;
    this.counts[kind === "load" ? "loads" : "submits"] += 1;
    this.logger?.log("gate.navigate", { kind, inWindow: this.counts.inWindow });
  }

  private inOpeningWindow(at: number): boolean {
    return this.fireAt !== null && at >= this.fireAt && at < this.fireAt + engineConfig.openingWindow;
  }

  /** Navigationen des Browsers selbst nur zählen und in die Timeline schreiben (D-061 e). */
  private recordSelfNavigations(): void {
    const seen = this.page.takeSelfNavigations?.() ?? 0;
    if (seen > 0) {
      this.counts.selfNavigations += seen;
      this.logger?.log("gate.self-navigation", { count: seen, total: this.counts.selfNavigations });
    }
  }

  private crashed(result: Result<PageSnapshot>): boolean {
    if (result.ok || result.error.code !== "crashed" || !this.onCrash) {
      return false;
    }
    const next = this.onCrash();
    if (!next) {
      return false;
    }
    this.page = next;
    return true;
  }

  private async exclusive(run: () => Promise<Result<PageSnapshot>>): Promise<Result<PageSnapshot>> {
    if (this.active) {
      return { ok: false, error: { code: "busy" } };
    }
    this.active = true;
    try {
      return await run();
    } finally {
      this.active = false;
    }
  }
}
