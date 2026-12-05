import { randomUUID } from "node:crypto";
import type { CDPSession, Dialog, Page } from "@playwright/test";
import { engineConfig } from "../core/config.js";
import { describeError } from "../core/engine/describe-error.js";
import { checkClick } from "../core/lpis/click-guard.js";
import type { ClickMode } from "../core/lpis/click-signatures.js";
import { courseClickScript, courseScanScript, snapshotFromScan, type ClickOutcome, type CourseScan } from "../core/lpis/course-page.js";
import type { ClickTarget, PageSnapshot } from "../core/lpis/model.js";
import { leftSession, sessionBaseOf } from "../core/lpis/session-path.js";
import { unclearStart } from "../core/engine/request-gate.js";
import { safeLogger } from "../core/engine/safe-logger.js";
import type { ClickTiming, Logger, OperationLimit, NavigationAdmission, PageAdapter, PortError, Result } from "../core/ports.js";
import {
  CdpTab, classifyLoadAbort, Operation, OperationAborted, type CdpTransport, type DocumentRef, type OperationTimers,
} from "./cdp-operation.js";

/** Feste Zeitgrenze für das Entsorgen eines Tabs (Schließen, `detach`), außerhalb jedes Vorgangs (OR-40d §1.1). */
const DISPOSE_LIMIT_MS = 5_000;

/** Hülle um eine Playwright-`CDPSession` (OR-40d §1.6). */
export function playwrightTransport(session: CDPSession): CdpTransport {
  const raw = session as unknown as {
    send(method: string, params?: object): Promise<unknown>;
    on(event: string, listener: (params: unknown) => void): void;
    off(event: string, listener: (params: unknown) => void): void;
    detach(): Promise<void>;
  };
  return {
    send: (method, params) => raw.send(method, params),
    on: (event, handler) => {
      raw.on(event, handler);
      return () => raw.off(event, handler);
    },
    close: () => raw.detach(),
  };
}

export interface PlaywrightAdapterOptions {
  /** CDP-Transport für einen Tab (Standard: `newCDPSession`); Tests setzen einen Fake. */
  readonly transportFor?: (page: Page) => Promise<CdpTransport>;
  /** Neuer Tab nach einem Abbruch (Standard: im selben Browser-Kontext, OR-40d §1.4). */
  readonly replaceTab?: (old: Page) => Promise<Page>;
  /** Budget je Vorgang (Standard `navTimeout`); nur Tests verkürzen es. */
  readonly budgetMs?: number;
  readonly timers?: OperationTimers;
}

type CallKind = "load" | "scan" | "click";

/**
 * PageAdapter für Tests mit Playwright-Chromium (04 §2), aufgebaut auf `cdp-operation` (OR-40d, D-184): ein Vorgang
 * je Aufruf mit einem Budget und einem `finally`, Einstufung nach erreichter Phase, Lesen und Klick in der isolierten
 * Welt des bestätigten Dokuments, Tab-Ersatz nach jedem Abbruch ab dem Absenden, kein zweiter Ladeweg. Ein Tab,
 * höchstens ein Aufruf zugleich (`busy`), Klick nur nach `checkClick` (L1/L2). Dialoge werden abgelehnt (L5).
 */
export class PlaywrightPageAdapter implements PageAdapter {
  private busy = false;
  private didCrash = false;
  private nextId = 1;
  private current: PageSnapshot | null = null;
  /** Token und Dokument, zu denen `current` gehört (B2). */
  private currentToken: string | null = null;
  private currentDocument: DocumentRef | null = null;
  private lastClicked: number | null = null;
  /** Session-Pfad, zu dem das aktuelle Dokument gehören muss (LB-15). */
  private base: string | null = null;
  readonly dialogs: string[] = [];
  /** Navigationen früherer Tabs bzw. durch Laden/Klick dieses Adapters (D-061 e). */
  private earlierNavigations = 0;
  private ownNavigations = 0;
  private reportedSelf = 0;
  private tab: CdpTab | null = null;
  /** OR-40d §1.4: Nach einem Abbruch ab dem Absenden wird der Tab vor dem nächsten Aufruf ersetzt. */
  private poisoned = false;
  private replacements = 0;
  /**
   * PR-32 A-G4: Frisch ersetzter Tab ohne eigenes Dokument (about:blank). `scan()` liefert dann „kein Dokument“
   * (`invalid-state/no-document`), nie LOGGED_OUT; erst ein eigenes Laden setzt das zurück.
   */
  private blank = false;
  /** Zuletzt beendeter Vorgang (nur für Tests: offene Ressourcen, Phase). */
  lastOperation: Operation | null = null;
  private readonly logger: Logger | undefined;

  constructor(private page: Page, logger?: Logger, private readonly mode: ClickMode = "live", private readonly options: PlaywrightAdapterOptions = {}) {
    this.logger = safeLogger(logger);
    this.watchPage(page);
  }

  /** Zustand für Tests und Timeline. */
  get state(): { readonly poisoned: boolean; readonly replacements: number } {
    return { poisoned: this.poisoned, replacements: this.replacements };
  }

  /** Nur für Tests (PR-32 A-G2): angemeldete Hooks des aktuellen Tabs. */
  get openTabHooks(): number {
    return this.tab?.openHooks ?? 0;
  }

  loadAndScan(url: string, admit: NavigationAdmission, limit?: OperationLimit): Promise<Result<PageSnapshot>> {
    return this.exclusive("load", async (op) => {
      let tab: CdpTab;
      try {
        tab = await this.ready(op);
      } catch (error) {
        // Vor der Zulassung: nichts gestartet, nichts gebucht. Kein zweiter Ladeweg (OR-40d §1.5).
        if (error instanceof OperationAborted && error.cause === "crashed") {
          throw error;
        }
        this.logger?.log("adapter.cdp-unavailable", { error: describeError(error) });
        return { ok: false, error: { code: "timeout", details: "not-started" } };
      }
      let refusal: PortError | null = null;
      const outcome = await tab.navigate(op, url, () => {
        // D-128, OR-N3 §4.2: Zulassung und Buchung unmittelbar vor dem Absenden, ohne await dazwischen.
        const admitted = admit();
        if (!admitted.ok) {
          refusal = admitted.error;
          return false;
        }
        admitted.value.start();
        this.base = sessionBaseOf(url);
        this.ownNavigations += 1;
        this.blank = false;
        return true;
      });
      if (outcome.kind === "refused") {
        return { ok: false, error: refusal ?? { code: "invalid-state", details: "refused" } };
      }
      if (outcome.kind === "failed") {
        // L5: Page.navigate meldet Netzfehler nur in der Antwort; gestartet war die Navigation (gebucht), also io.
        return { ok: false, error: { code: "io", details: outcome.details } };
      }
      return this.read(op, tab, outcome.document);
    }, limit);
  }

  scan(limit?: OperationLimit): Promise<Result<PageSnapshot>> {
    return this.exclusive("scan", async (op) => {
      const tab = await this.ready(op);
      if (this.blank) {
        return { ok: false, error: { code: "invalid-state", details: "no-document" } };
      }
      const document = tab.activeDocument;
      if (document === null) {
        return { ok: false, error: { code: "io", details: "navigation-in-progress" } };
      }
      op.phase = "loaded";
      return this.read(op, tab, document);
    }, limit);
  }

  clickAndWait(target: ClickTarget, admit: NavigationAdmission, limit?: OperationLimit, timing?: ClickTiming): Promise<Result<PageSnapshot>> {
    return this.exclusive("click", async (op) => {
      const allowed = checkClick(this.current, this.lastClicked, target);
      if (!allowed.ok) {
        return allowed;
      }
      const token = this.currentToken;
      const document = this.currentDocument;
      const tab = this.tab;
      if (token === null || document === null || tab === null || this.poisoned) {
        return { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } };
      }
      const button = allowed.value.button;
      const booking: { start: (() => void) | null; refusal: PortError | null } = { start: null, refusal: null };
      // F4: Der Renderer prüft direkt vor dem DOM-Klick. In Electron begrenzt zusätzlich der
      // SubmitPermitter den POST mit untilMonoMs auf die Feuerfrist (D-198).
      const script = (notAfterMs?: number) =>
        courseClickScript(target.lv, target.action, token, button?.path ?? "", button?.facts ?? null, this.mode, notAfterMs);
      const clicked = await tab.click<ClickOutcome>(op, document, script, () => {
        // D-128: Zulassung direkt vor dem Klickskript; gebucht wird nur ein ausgelöster oder unklarer Klick.
        const admitted = admit();
        if (!admitted.ok) {
          booking.refusal = admitted.error;
          return false;
        }
        booking.start = admitted.value.start;
        this.lastClicked = target.snapshotId;
        return true;
      }, timing).catch((error: unknown) => {
        // Klickskript gesendet, danach jeder Abbruch: Ausgang unklar, Klick gebucht (D-122, B10).
        booking.start?.();
        throw error;
      });
      if (clicked.kind === "stale") {
        this.current = null;
        this.currentToken = null;
        return { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } };
      }
      if (clicked.kind === "refused") {
        return { ok: false, error: booking.refusal ?? { code: "invalid-state", details: "refused" } };
      }
      const { outcome, diff, clickedAtMs } = clicked.value;
      // Unterschied der Fakten zwischen Scan und Klick nur in die Timeline (D-061 b), nie als Klickhindernis.
      if (diff.length > 0) {
        this.logger?.log("adapter.click-facts-diff", { lv: target.lv, outcome, changed: diff.join(",") });
      }
      if (outcome !== "clicked") {
        if (outcome === "stale-snapshot") {
          this.current = null;
          this.currentToken = null;
        }
        const details = {
          "stale-snapshot": "stale-snapshot",
          "changed": "button-changed",
          "refused": "click-refused-in-page",
          "synthetic-signature": "synthetic-signature",
          "late-start": "late-start",
        }[outcome];
        return { ok: false, error: { code: "invalid-state", details } };
      }
      booking.start?.();
      this.ownNavigations += 1;
      if (timing) {
        if (clickedAtMs === undefined || !Number.isFinite(clickedAtMs) || !clicked.engineTime) {
          throw new Error("Klick bestätigt ohne monotone Startzeit");
        }
        const outcomeLimit = timing.clicked(clicked.engineTime(clickedAtMs));
        op.setBudget(Math.min(this.budgetMs, outcomeLimit.budgetMs));
      }
      const next = await tab.nextDocument(op, document);
      return this.read(op, tab, next);
    }, limit);
  }

  /** Navigationen, die der Browser selbst ausgelöst hat (meta refresh, Seiten-JS), seit dem letzten Aufruf. */
  takeSelfNavigations(): number {
    const total = this.earlierNavigations + (this.tab?.navigations ?? 0);
    const self = Math.max(0, total - this.ownNavigations);
    const fresh = Math.max(0, self - this.reportedSelf);
    this.reportedSelf = Math.max(this.reportedSelf, self);
    return fresh;
  }

  private get budgetMs(): number {
    return this.options.budgetMs ?? engineConfig.navTimeout * 1000;
  }

  private watchPage(page: Page): void {
    page.on("crash", () => {
      if (page === this.page) {
        this.didCrash = true;
      }
    });
    page.on("dialog", (dialog: Dialog) => {
      this.dialogs.push(dialog.message());
      void dialog.dismiss().catch(() => undefined);
    });
  }

  /**
   * Tab bereitstellen, vor jeder Zulassung und im Vorgang: vergifteten Tab ersetzen, CDP-Session anlegen und aktivieren.
   * Scheitert das, ist nichts gestartet.
   */
  private async ready(op: Operation): Promise<CdpTab> {
    if (this.poisoned) {
      const old = this.page;
      this.disposeTab();
      let timer: ReturnType<typeof setTimeout> | undefined;
      void Promise.race([old.close(), new Promise((resolve) => { timer = setTimeout(resolve, DISPOSE_LIMIT_MS); })])
        .then(() => clearTimeout(timer), (error: unknown) => {
          clearTimeout(timer);
          this.logger?.log("adapter.tab-close-failed", { error: describeError(error) });
        });
      const replace = this.options.replaceTab ?? ((page: Page) => page.context().newPage());
      const fresh = await op.race(Promise.resolve().then(() => replace(old)));
      this.page = fresh;
      this.watchPage(fresh);
      this.didCrash = false;
      this.poisoned = false;
      this.blank = true;
      this.replacements += 1;
      this.current = null;
      this.currentToken = null;
      this.currentDocument = null;
      this.logger?.log("adapter.tab-replaced", { replacements: this.replacements });
    }
    if (this.tab !== null && this.tab.closed) {
      // GP13 F3: Session vor dem Versand geschlossen → vor der Zulassung neu anlegen (nichts gebucht).
      this.logger?.log("adapter.cdp-closed", {});
      this.disposeTab();
    }
    if (this.tab === null) {
      const page = this.page;
      const create = this.options.transportFor ?? (async (target: Page) => playwrightTransport(await target.context().newCDPSession(target)));
      const creating = Promise.resolve().then(() => create(page));
      let delivered = false;
      // Eine erst nach dem Vorgang gelieferte Session wird sofort wieder abgebaut.
      op.defer(() => {
        if (!delivered) {
          void creating.then((late) => late.close(), () => undefined).catch(() => undefined);
        }
      });
      const transport = await op.race(creating);
      delivered = true;
      const tab = new CdpTab(transport);
      this.tab = tab;
      try {
        await tab.enable(op);
      } catch (error) {
        this.disposeTab();
        throw error;
      }
    }
    return this.tab;
  }

  private disposeTab(): void {
    const tab = this.tab;
    if (tab === null) {
      return;
    }
    this.earlierNavigations += tab.navigations;
    this.tab = null;
    tab.dispose(DISPOSE_LIMIT_MS, (error) => this.logger?.log("adapter.cdp-dispose-failed", { error: describeError(error) }));
  }

  /**
   * Liest das bestätigte Dokument. Ein Dokument ohne Token ist neu und bekommt eine neue Snapshot-Kennung; trägt es
   * das Token des bisherigen Snapshots, bleibt die Kennung (scan() auf demselben Dokument).
   */
  private async read(op: Operation, tab: CdpTab, document: DocumentRef): Promise<Result<PageSnapshot>> {
    // Ausgeloggt, wenn das Dokument nicht mehr zur erwarteten Session gehört (Login-Kette, neue Session).
    if (leftSession(tab.currentUrl, this.base)) {
      this.current = { kind: "LOGGED_OUT" };
      this.currentToken = null;
      this.currentDocument = null;
      return { ok: true, value: this.current };
    }
    const candidate = `pz-${this.nextId}-${randomUUID()}`;
    const { token, scan } = await tab.evaluate<{ token: string; scan: CourseScan }>(op, document, courseScanScript(candidate));
    op.phase = "scanned";
    const id = token !== candidate && token === this.currentToken && this.current?.kind === "GROUPS"
      ? this.current.snapshotId
      : this.nextId++;
    const snapshot: PageSnapshot = snapshotFromScan(scan, id);
    this.current = snapshot;
    this.currentToken = token;
    this.currentDocument = document;
    return { ok: true, value: snapshot };
  }

  /**
   * Ein Vorgang je Aufruf: Budget, ein `finally` (in `Operation.run`), Einstufung nach Phase. Nach einem Abbruch ab
   * dem Absenden (oder beim Lesen) ist der Tab vergiftet und wird vor dem nächsten Aufruf ersetzt.
   */
  private async exclusive(kind: CallKind, run: (op: Operation) => Promise<Result<PageSnapshot>>, limit?: OperationLimit): Promise<Result<PageSnapshot>> {
    if (this.busy) {
      return { ok: false, error: { code: "busy" } };
    }
    this.busy = true;
    try {
      if (this.didCrash) {
        return { ok: false, error: { code: "crashed" } };
      }
      // OR-FS §3.2, OR-GP18 §2.2: Aufrufer-Frist verkürzt das Budget jedes Vorgangs, nie verlängert. Die Klasse nimmt sie
      // optional (direkte Testaufrufe); über den Port (`PageAdapter`) ist sie Pflicht.
      const budget = limit !== undefined ? Math.min(this.budgetMs, Math.max(0, limit.budgetMs)) : this.budgetMs;
      const op = new Operation(budget, this.options.timers);
      this.lastOperation = op;
      return await op.run(async () => {
        try {
          return await run(op);
        } catch (error) {
          return this.failure(op, error, kind);
        }
      });
    } finally {
      this.busy = false;
    }
  }

  /** Einstufung nach Phase (OR-40d §1.2); Diagnose erst nach festgelegtem Ergebnis (GP14 R2). */
  private failure(op: Operation, error: unknown, kind: CallKind): Result<PageSnapshot> {
    const cause = this.didCrash ? "crashed" : error instanceof OperationAborted ? error.cause : op.aborted?.cause ?? "exception";
    const phase = op.phase;
    let result: Result<PageSnapshot>;
    if (cause === "crashed") {
      result = { ok: false, error: { code: "crashed" } };
    } else if (kind === "click") {
      // Klickskript gesendet: Ausgang unklar, das Gate meldet click-outcome-unknown (D-122). Davor: sicherer Abbruch.
      result = phase === "before-admit"
        ? { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } }
        : { ok: false, error: { code: cause === "budget" ? "timeout" : "io", details: `click-${cause}` } };
    } else if (kind === "scan") {
      // Lesen ohne Navigation: Dokumentwechsel = Selbst-Navigation in Arbeit (B1, das Gate liest weiter).
      result = cause === "document-changed" || phase === "before-admit"
        ? { ok: false, error: { code: "io", details: "navigation-in-progress" } }
        : { ok: false, error: { code: "timeout", details: "scan" } };
    } else {
      const verdict = classifyLoadAbort(phase, cause);
      result = verdict.kind === "not-started"
        ? { ok: false, error: { code: "timeout", details: "not-started" } }
        : verdict.kind === "unclear-start"
          ? { ok: false, error: unclearStart }
          : verdict.kind === "crashed"
            ? { ok: false, error: { code: "crashed" } }
            : { ok: false, error: { code: verdict.kind, details: verdict.details } };
    }
    // OR-40d §1.4: Abbruch ab dem Absenden bzw. hängendes Lesen → Tab nie wiederverwenden. Ein Dokumentwechsel ist
    // eine Selbst-Navigation des Tabs (kein Defekt): der Tab bleibt.
    if (phase !== "before-admit" && cause !== "document-changed") {
      this.poisoned = true;
    }
    this.logger?.log("adapter.operation-aborted", { kind, phase, cause, error: describeError(error) });
    return result;
  }
}
