import { randomUUID } from "node:crypto";
import type { CDPSession, Dialog, Page } from "@playwright/test";
import { engineConfig } from "../core/config.js";
import { checkClick } from "../core/lpis/click-guard.js";
import type { ClickMode } from "../core/lpis/click-signatures.js";
import { courseClickScript, courseScanScript, snapshotFromScan, type ClickOutcome, type CourseScan } from "../core/lpis/course-page.js";
import type { ClickTarget, PageSnapshot } from "../core/lpis/model.js";
import { leftSession, sessionBaseOf } from "../core/lpis/session-path.js";
import { unclearStart } from "../core/engine/request-gate.js";
import { safeLogger } from "../core/engine/safe-logger.js";
import type { Logger, NavigationAdmission, PageAdapter, PortError, Result } from "../core/ports.js";

/** Antwort von `Page.navigate` (Chrome DevTools Protocol): Fehler stehen in `errorText`, nicht in einer Ausnahme. */
interface NavigateResponse {
  readonly frameId: string;
  readonly loaderId?: string;
  readonly errorText?: string;
  readonly isDownload?: boolean;
}

/** Ergebnis eines abgelaufenen Zeitbudgets. */
const TIMED_OUT: unique symbol = Symbol("timed-out");

/** Ein Zeitbudget für mehrere Wartestellen (GP13 F1): `within` endet spätestens mit dem Budget. */
function budget(ms: number): { within<T>(promise: Promise<T>): Promise<T | typeof TIMED_OUT>; clear(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); });
  return {
    within: (promise) => Promise.race([promise, expired]),
    clear: () => clearTimeout(timer),
  };
}

/** Playwright-Meldungen, wenn ein evaluate das Dokument wegen einer Navigation verliert. */
const NAVIGATION_IN_PROGRESS = /Execution context was destroyed|Cannot find context with specified id/;

/**
 * PageAdapter für Tests mit Playwright-Chromium (04 §2). Ein Tab, höchstens ein Aufruf zugleich (`busy`),
 * Klick nur nach `checkClick` auf dem aktuellen Dokument (L1/L2). Dialoge werden abgelehnt und gemeldet (L5).
 */
export class PlaywrightPageAdapter implements PageAdapter {
  private busy = false;
  private didCrash = false;
  private nextId = 1;
  private current: PageSnapshot | null = null;
  /** Token des Dokuments, zu dem `current` gehört (B2). */
  private currentToken: string | null = null;
  private lastClicked: number | null = null;
  /** Session-Pfad, zu dem das aktuelle Dokument gehören muss (LB-15: Ablauf und Fremd-Login erkennen). */
  private base: string | null = null;
  readonly dialogs: string[] = [];
  /** Navigationen des Hauptframes insgesamt bzw. durch Laden/Klick dieses Adapters (D-061 e). */
  private navigations = 0;
  private ownNavigations = 0;
  private reportedSelf = 0;
  /**
   * LB-40d (D-130, AC-10): vorbereitete CDP-Session des Tabs für `Page.navigate`. `undefined`: noch nicht versucht;
   * `null`: nicht verfügbar (dann `page.goto`, gleiche Navigation über die Playwright-Schicht).
   */
  private cdp: CDPSession | null | undefined;
  /** Die Session wurde geschlossen (Tab weg, `detach`): vor der nächsten Zulassung verwerfen und neu anlegen (GP13 F3). */
  private cdpClosed = false;
  /** GP13 F2: `DOMContentLoaded` je Dokument (`frameId/loaderId`) aus `Page.lifecycleEvent` der eigenen Session. */
  private readonly loadedDocuments = new Set<string>();
  /** Offene Warter je Dokument; jeder endet: geladen, mit Fehler bei Zeitablauf oder beim Verwerfen der Session (GP14 R1). */
  private readonly documentWaiters = new Map<string, { readonly resolve: () => void; readonly reject: (error: Error) => void }>();
  /** GP14 R3: zuletzt übernommenes Dokument (Loader) je Frame aus der eigenen Session (`frameNavigated`, Lebenszyklus `init`). */
  private readonly activeLoaders = new Map<string, string>();
  /** GP14 R2: Diagnose wirft nie in den Halt- oder Fehlerpfad. */
  private readonly logger: Logger | undefined;

  constructor(private readonly page: Page, logger?: Logger, private readonly mode: ClickMode = "live") {
    this.logger = safeLogger(logger);
    page.on("crash", () => { this.didCrash = true; });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        this.navigations += 1;
      }
    });
    page.on("dialog", (dialog: Dialog) => {
      this.dialogs.push(dialog.message());
      void dialog.dismiss().catch(() => undefined);
    });
  }

  loadAndScan(url: string, admit: NavigationAdmission): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      const timeout = engineConfig.navTimeout * 1000;
      if (this.cdpClosed) {
        // GP13 F3: nachweislich vor dem Versand geschlossen → verwerfen, vor der Zulassung neu anlegen (nichts gebucht).
        this.logger?.log("adapter.cdp-closed", {});
        this.dropSession();
      }
      if (this.cdp === undefined) {
        // Einmal je Tab beim ersten Load (lange vor FINAL_SYNC und Feuern), nie zwischen Zulassung und Navigation.
        await this.prepareNavigation(timeout);
      }
      const cdp = this.cdp ?? null;
      // D-128, OR-N3 §4.2: Zulassung (Frist, Bremse, Budget, Epoche) und Buchung unmittelbar vor der Navigation; von
      // hier bis zum Absenden kein await.
      const admitted = admit();
      if (!admitted.ok) {
        return { ok: false, error: admitted.error };
      }
      admitted.value.start();
      this.base = sessionBaseOf(url);
      this.ownNavigations += 1;
      if (cdp === null) {
        await this.page.goto(url, { waitUntil: "domcontentloaded", timeout });
        return this.read();
      }
      // L1: echte Top-Level-Navigation des Browsers (GET mit Cookies, Kopfzeilen, Routen); Playwright schickt bei goto
      // denselben Befehl, hier ohne die Schichten davor (Spike LB-40d-M).
      const sent = cdp.send("Page.navigate", { url }) as Promise<NavigateResponse>;
      // Der Lade-Warter wird nach dem Absenden angemeldet (nächster Mikrotask): Ereignisse des Browsers kommen erst
      // über I/O, also danach; der synchrone Teil bis zum Absenden bleibt so kurz wie möglich (AC-10).
      await null;
      // GP13 F1: Antwort und Laden unter einer gemeinsamen Zeitgrenze (navTimeout, D-052); `send` selbst hat keine.
      const limit = budget(timeout);
      try {
        const loaded = this.page.waitForEvent("domcontentloaded", { timeout });
        void loaded.catch(() => undefined);
        let response: NavigateResponse | typeof TIMED_OUT;
        try {
          response = await limit.within(sent);
        } catch (error) {
          if (this.didCrash) {
            throw error; // bekannter Absturz: crashed, Ersatz-Tab über das Gate (AC-29)
          }
          return this.unclear("send-rejected", error);
        }
        if (response === TIMED_OUT) {
          // Abgeschickt, aber ohne Antwort: möglicherweise gestartet, Browserzustand ungeklärt → laut anhalten (LB-51).
          void sent.catch(() => undefined);
          return this.unclear("no-response", null);
        }
        if (response.errorText || response.isDownload) {
          // L5: Page.navigate meldet Netzfehler nur in der Antwort; gestartet war die Navigation (gebucht), also io.
          return { ok: false, error: { code: "io", details: `Page.navigate: ${response.errorText || "download"}` } };
        }
        if (!response.loaderId) {
          // Same-Document-Navigation: kein neues Dokument, kein Request; für eine Kurs-URL nie erwartet, also laut.
          return { ok: false, error: { code: "io", details: "Page.navigate: same-document" } };
        }
        // GP13 F2: geladen ist erst das Dokument dieser Navigation (frameId/loaderId); dazu Playwrights eigenes
        // Ladeereignis, damit `read()` auf dem Dokument läuft, das Playwright schon kennt.
        const ready = await limit.within(Promise.all([this.documentLoaded(response.frameId, response.loaderId), loaded]));
        if (ready === TIMED_OUT) {
          // Navigation bestätigt, Dokument nicht rechtzeitig geladen: Zeitüberschreitung wie bei goto (gebucht).
          // GP14 R1: offenen Warter beenden und die Session verwerfen (vor der nächsten Zulassung neu angelegt).
          this.dropSession();
          return { ok: false, error: { code: "timeout", details: "Page.navigate: domcontentloaded" } };
        }
        return this.read({ frameId: response.frameId, loaderId: response.loaderId });
      } finally {
        limit.clear();
      }
    });
  }

  /**
   * GP13 F1/F3: Nach dem Absenden ist offen, ob der Browser navigiert. Der Start bleibt gebucht, das Gate erhält den
   * eigenen Fehler `unclear-start` (der Runner hält laut an), die Session wird verworfen.
   */
  private unclear(reason: "send-rejected" | "no-response" | "loader-replaced", error: unknown): Result<PageSnapshot> {
    // GP14 R2: erst Halt festlegen (Session verwerfen, Ergebnis), dann Diagnose; ein Logger kann daran nichts ändern.
    this.dropSession();
    const result: Result<PageSnapshot> = { ok: false, error: unclearStart };
    this.logger?.log("adapter.navigate-unclear", { reason, error: error instanceof Error ? error.message : error === null ? "" : String(error) });
    return result;
  }

  private dropSession(): void {
    const session = this.cdp;
    this.cdp = undefined;
    this.cdpClosed = false;
    this.loadedDocuments.clear();
    this.activeLoaders.clear();
    // GP14 R1: keine verwaisten Promises; jeder Warter endet mit Fehler.
    const waiters = [...this.documentWaiters.values()];
    this.documentWaiters.clear();
    for (const waiter of waiters) {
      waiter.reject(new Error("CDP-Session verworfen"));
    }
    if (session) {
      void session.detach().catch(() => undefined);
    }
  }

  /** Wartet auf `DOMContentLoaded` genau dieses Dokuments (auch wenn es schon vor dem Aufruf gemeldet wurde). */
  private documentLoaded(frameId: string, loaderId: string): Promise<void> {
    const key = `${frameId}/${loaderId}`;
    if (this.loadedDocuments.delete(key)) {
      return Promise.resolve();
    }
    const loaded = new Promise<void>((resolve, reject) => this.documentWaiters.set(key, { resolve, reject }));
    void loaded.catch(() => undefined);
    return loaded;
  }

  /**
   * Legt die CDP-Session des Tabs an, mit Lebenszyklus-Ereignissen; ohne CDP (z. B. anderer Browser) oder nach Ablauf
   * der Zeitgrenze bleibt es bei page.goto, laut protokolliert.
   */
  private async prepareNavigation(timeout: number): Promise<void> {
    const limit = budget(timeout);
    let pending: CDPSession | null = null;
    try {
      const creating = this.page.context().newCDPSession(this.page);
      const session = await limit.within(creating);
      if (session === TIMED_OUT) {
        // GP14 R1: eine später doch gelieferte Session sofort wieder abbauen.
        void creating.then((late) => late.detach(), () => undefined).catch(() => undefined);
        throw new Error("newCDPSession: Zeitgrenze");
      }
      pending = session;
      session.on("Page.frameNavigated", (event) => {
        if (this.cdp === session && event.frame.parentId === undefined && event.frame.loaderId) {
          this.activeLoaders.set(event.frame.id, event.frame.loaderId);
        }
      });
      session.on("Page.lifecycleEvent", (event) => {
        if (this.cdp !== session) {
          return;
        }
        if (event.name === "init") {
          this.activeLoaders.set(event.frameId, event.loaderId);
          return;
        }
        if (event.name !== "DOMContentLoaded") {
          return;
        }
        const key = `${event.frameId}/${event.loaderId}`;
        const waiter = this.documentWaiters.get(key);
        if (waiter) {
          this.documentWaiters.delete(key);
          waiter.resolve();
        } else if (this.loadedDocuments.add(key).size > 64) {
          this.loadedDocuments.delete(this.loadedDocuments.values().next().value ?? key);
        }
      });
      session.on("close", () => {
        if (this.cdp === session) {
          this.cdpClosed = true;
        }
      });
      this.cdp = session;
      const enabled = await limit.within(Promise.all([session.send("Page.enable"), session.send("Page.setLifecycleEventsEnabled", { enabled: true })]));
      if (enabled === TIMED_OUT) {
        throw new Error("Page.enable: Zeitgrenze");
      }
    } catch (error) {
      this.cdp = null;
      // GP14 R1: angelegte, aber nicht aktivierte Session abbauen.
      if (pending) {
        void pending.detach().catch(() => undefined);
      }
      this.logger?.log("adapter.cdp-unavailable", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      limit.clear();
    }
  }

  scan(): Promise<Result<PageSnapshot>> {
    return this.exclusive(() => this.read());
  }

  clickAndWait(target: ClickTarget, admit: NavigationAdmission): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      const allowed = checkClick(this.current, this.lastClicked, target);
      if (!allowed.ok) {
        return allowed;
      }
      const token = this.currentToken;
      if (token === null) {
        return { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } };
      }
      // D-128: Zulassung direkt vor dem Klick; gebucht wird nur ein ausgelöster oder unklarer Klick.
      const admitted = admit();
      if (!admitted.ok) {
        return { ok: false, error: admitted.error };
      }
      this.lastClicked = target.snapshotId;
      const navigation = this.page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: engineConfig.navTimeout * 1000 });
      void navigation.catch(() => undefined);
      const button = allowed.value.button;
      let clickResult: ClickOutcome;
      try {
        clickResult = await this.page.evaluate(
          courseClickScript(target.lv, target.action, token, button?.path ?? "", button?.facts ?? null, this.mode));
      } catch (error) {
        // Ausgang unklar (z. B. Absturz nach dem Klick): als Start buchen (lieber zu viel als zu wenig, L3).
        admitted.value.start();
        throw error;
      }
      const { outcome, diff } = clickResult;
      // Unterschied der Fakten zwischen Scan und Klick nur in die Timeline (D-061 b), nie als Klickhindernis.
      if (diff.length > 0) {
        this.logger?.log("adapter.click-facts-diff", { lv: target.lv, outcome, changed: diff.join(",") });
      }
      if (outcome !== "clicked") {
        // Das Dokument hat sich seit dem Scan geändert (eigenständige Navigation): Snapshot entwerten (B2, L1).
        if (outcome === "stale-snapshot") {
          this.current = null;
          this.currentToken = null;
        }
        const details = {
          "stale-snapshot": "stale-snapshot",
          "changed": "button-changed",
          "refused": "click-refused-in-page",
          "synthetic-signature": "synthetic-signature",
        }[outcome];
        return { ok: false, error: { code: "invalid-state", details } };
      }
      admitted.value.start();
      this.ownNavigations += 1;
      await navigation;
      return this.read();
    });
  }

  /** Navigationen, die der Browser selbst ausgelöst hat (meta refresh, Seiten-JS), seit dem letzten Aufruf. */
  takeSelfNavigations(): number {
    const self = Math.max(0, this.navigations - this.ownNavigations);
    const fresh = Math.max(0, self - this.reportedSelf);
    this.reportedSelf = Math.max(this.reportedSelf, self);
    return fresh;
  }

  /**
   * Liest das aktuelle Dokument. Ein Dokument ohne Token ist neu und bekommt eine neue Snapshot-Kennung; trägt es
   * das Token des bisherigen Snapshots, bleibt die Kennung (scan() auf demselben Dokument).
   */
  private async read(expected?: { readonly frameId: string; readonly loaderId: string }): Promise<Result<PageSnapshot>> {
    // Ausgeloggt, wenn das Dokument nicht mehr zur erwarteten Session gehört (Login-Kette, neue Session).
    if (leftSession(this.page.url(), this.base)) {
      this.current = { kind: "LOGGED_OUT" };
      this.currentToken = null;
      return { ok: true, value: this.current };
    }
    // GP14 R3: Nach Page.navigate gehört der Snapshot nur dann zur ausgelösten Navigation, wenn ihr Loader vor und nach
    // dem Lesen noch das aktive Dokument des Frames ist; sonst nichts verwerten, laut anhalten (gebuchter Start).
    const replaced = () => expected !== undefined && (this.activeLoaders.get(expected.frameId) ?? expected.loaderId) !== expected.loaderId;
    if (replaced()) {
      return this.unclear("loader-replaced", null);
    }
    const candidate = `pz-${this.nextId}-${randomUUID()}`;
    const { token, scan }: { token: string; scan: CourseScan } = await this.page.evaluate(courseScanScript(candidate));
    if (replaced()) {
      return this.unclear("loader-replaced", null);
    }
    const id = token !== candidate && token === this.currentToken && this.current?.kind === "GROUPS"
      ? this.current.snapshotId
      : this.nextId++;
    const snapshot: PageSnapshot = snapshotFromScan(scan, id);
    this.current = snapshot;
    this.currentToken = token;
    return { ok: true, value: snapshot };
  }

  private async exclusive(run: () => Promise<Result<PageSnapshot>>): Promise<Result<PageSnapshot>> {
    if (this.busy) {
      return { ok: false, error: { code: "busy" } };
    }
    this.busy = true;
    try {
      if (this.didCrash) {
        return { ok: false, error: { code: "crashed" } };
      }
      return await run();
    } catch (error) {
      const timeout = error instanceof Error && error.name === "TimeoutError";
      const code = this.didCrash ? "crashed" : timeout ? "timeout" : "io";
      const message = error instanceof Error ? error.message : String(error);
      // Kontextverlust, weil das Dokument gerade navigiert (meta refresh, Seiten-JS): eindeutig melden (LB-31, B1).
      const details = code === "io" && NAVIGATION_IN_PROGRESS.test(message) ? "navigation-in-progress" : message;
      if (details !== message) {
        this.logger?.log("adapter.navigation-in-progress", { error: message });
      }
      const failure: PortError = { code, details };
      return { ok: false, error: failure };
    } finally {
      this.busy = false;
    }
  }
}
