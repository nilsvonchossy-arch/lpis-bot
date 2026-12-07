import { randomUUID } from "node:crypto";
import { engineConfig } from "../core/config.js";
import { checkClick } from "../core/lpis/click-guard.js";
import type { ClickMode } from "../core/lpis/click-signatures.js";
import { courseClickScript, courseScanScript, type ClickOutcome, type CourseScan } from "../core/lpis/course-page.js";
import { classifyDocument, evidenceFromRedirects, lpisRejectedSession, redirectStations, sessionSuspect } from "../core/lpis/session-evidence.js";
import type { ClickTarget, PageSnapshot } from "../core/lpis/model.js";
import { sessionBaseOf } from "../core/lpis/session-path.js";
import { unclearStart } from "../core/engine/request-gate.js";
import { describeError } from "../core/engine/describe-error.js";
import { safeLogger } from "../core/engine/safe-logger.js";
import type { ClickTiming, Logger, NavigationAdmission, OperationLimit, PageAdapter, PortError, Result } from "../core/ports.js";
import type { SubmitPermitter } from "../shared/submit-permit.js";
import {
  CdpTab, classifyLoadAbort, Operation, OperationAborted, type CdpTransport, type DocumentRef, type OperationTimers, type OwnLoader,
} from "./cdp-operation.js";

/**
 * Electron-Seitenadapter (UI-3-H1, OR-SHELL §1/§7.1, OR-40d §1.6): derselbe Vorgang wie der Playwright-Adapter
 * (`cdp-operation`), nur der Transport ist `webContents.debugger`. Ein Auftrag = ein verstecktes Fenster in
 * `persist:wu` (sandbox, contextIsolation, ohne nodeIntegration, ohne Hintergrund-Drosselung). Kein Electron-Import zur
 * Laufzeit: Main übergibt die Objekte (Tests mit Fakes, Electron nur in CI, P-008). Erreichbar nur über `src/host`
 * (Riegel D-069/D-191, Sperrtest).
 */

/** Feste Zeitgrenze für das Entsorgen eines Tabs, außerhalb jedes Vorgangs (OR-40d §1.1). */
const DISPOSE_LIMIT_MS = 5_000;
/** CDP-Protokollversion für `debugger.attach`. */
const PROTOCOL_VERSION = "1.3";

/** Ausschnitt aus Electrons `webContents.debugger`. */
export interface ElectronDebugger {
  attach(protocolVersion?: string): void;
  isAttached(): boolean;
  detach(): void;
  sendCommand(method: string, commandParams?: object): Promise<unknown>;
  on(event: "message", listener: (event: unknown, method: string, params: unknown) => void): unknown;
  on(event: "detach", listener: (event: unknown, reason: string) => void): unknown;
  removeListener(event: "message" | "detach", listener: (...args: never[]) => void): unknown;
}

/** Ausschnitt aus Electrons `WebContents` eines Auftragsfensters. */
export interface ElectronTab {
  /** `webContents.id`, Schlüssel der Klick-Erlaubnis im Netzfilter (OR-POST §2). */
  readonly id: number;
  readonly debugger: ElectronDebugger;
  on(event: "render-process-gone", listener: (event: unknown, details: { readonly reason: string }) => void): unknown;
  isDestroyed(): boolean;
  /** Adresse des geladenen Dokuments; `""`, solange das Fenster noch nie etwas geladen hat. */
  getURL(): string;
  loadURL(url: string): Promise<void>;
}

/** Fenster je Auftrag: erster Tab, Ersatz nach einem Abbruch (OR-40d §1.4) und Schließen. */
export interface ElectronTabs {
  replace(old: ElectronTab): Promise<ElectronTab>;
  close(tab: ElectronTab): Promise<void>;
}

/** webPreferences des versteckten Auftragsfensters (OR-SHELL §1; `backgroundThrottling: false` für pünktliche Timer). */
export const jobWebPreferences = {
  partition: "persist:wu",
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  backgroundThrottling: false,
} as const;

/** Ausschnitt aus `BrowserWindow`, den der Main-Prozess für `hiddenJobWindows` übergibt. */
export interface JobWindow {
  readonly webContents: ElectronTab;
  destroy(): void;
  isDestroyed(): boolean;
}
export type JobWindowFactory = (options: { readonly show: false; readonly webPreferences: typeof jobWebPreferences }) => JobWindow;

/**
 * Versteckte Fenster je Auftrag über eine Fabrik von Main (`(o) => new BrowserWindow(o)`). Liefert den ersten Tab und
 * die Ersatz-/Schließlogik für den Adapter.
 */
export function hiddenJobWindows(create: JobWindowFactory): { readonly first: ElectronTab; readonly tabs: ElectronTabs } {
  const windows = new Map<ElectronTab, JobWindow>();
  const open = (): ElectronTab => {
    const window = create({ show: false, webPreferences: jobWebPreferences });
    windows.set(window.webContents, window);
    return window.webContents;
  };
  const first = open();
  return {
    first,
    tabs: {
      replace: () => Promise.resolve(open()),
      close: (tab) => {
        const window = windows.get(tab);
        windows.delete(tab);
        if (window && !window.isDestroyed()) {
          window.destroy();
        }
        return Promise.resolve();
      },
    },
  };
}

/**
 * Hülle um `webContents.debugger` (OR-40d §1.6): `attach` beim Anlegen, Ereignisse aus `message` je Methode,
 * `detach` des Debuggers als Pseudo-Ereignis `close` (wie eine geschlossene CDP-Session).
 */
export function debuggerTransport(tab: ElectronTab): CdpTransport {
  const dbg = tab.debugger;
  if (!dbg.isAttached()) {
    dbg.attach(PROTOCOL_VERSION);
  }
  return {
    send: (method, params) => dbg.sendCommand(method, params ?? {}),
    on: (event, handler) => {
      if (event === "close") {
        const onDetach = () => handler({});
        dbg.on("detach", onDetach);
        return () => { dbg.removeListener("detach", onDetach); };
      }
      const onMessage = (_event: unknown, method: string, params: unknown) => {
        if (method === event) {
          handler(params);
        }
      };
      dbg.on("message", onMessage);
      return () => { dbg.removeListener("message", onMessage); };
    },
    close: () => {
      if (!tab.isDestroyed() && dbg.isAttached()) {
        dbg.detach();
      }
      return Promise.resolve();
    },
  };
}

/**
 * LB-ESPEC3: Ein frisch erzeugtes Auftragsfenster hat noch kein Dokument und keinen Renderer. Echtes Electron beantwortet
 * die CDP-Befehle von `CdpTab.enable` (Page/Runtime/Network.enable, Page.getFrameTree) dann nicht; jeder Vorgang endete
 * nach seinem vollen Budget, bevor `Page.navigate` gesendet wurde (CI 47709596878, Helfer-Lauf 1). Deshalb lädt der
 * Standardtransport vorher `about:blank`: lokales Dokument ohne Netzanfrage (kein LPIS, L1/P-001 unberührt), nur wenn das
 * Fenster noch nie etwas geladen hat. Die Wartezeit liegt im Vorgang (`op.race` in `ready`), ist also budgetiert.
 */
export async function attachedTransport(tab: ElectronTab): Promise<CdpTransport> {
  if (tab.getURL() === "") {
    await tab.loadURL("about:blank");
  }
  return debuggerTransport(tab);
}

/** R3: Nach dem Klick lud ein Dokument ohne Zuordnung zum Klick-POST (konkurrierende Navigation). */
const foreignAnswer = (error: unknown): boolean => error instanceof OperationAborted && error.detail === "click-foreign-document";

/** Klick-Erlaubnis für den Adapter (Typ `SubmitPermitter` aus `src/shared/submit-permit.ts`, D-198): Netzfilter und Feuerfrist der Bindung (Engine-Uhr in ms, vom Host aus dem Runner). */
export interface SubmitPermission {
  readonly permitter: SubmitPermitter;
  /**
   * Feuerfrist der Bindung auf der monotonen Engine-Uhr (`Clock.now`, Sekunden) in Millisekunden, also
   * Feuerfrist × 1000 (PR-32 C-1, P-009). Nicht `performance.now` und nicht `Date.now`; der Netzfilter rechnet auf
   * derselben Engine-Uhr.
   */
  readonly untilMonoMs: () => number;
}

export interface ElectronAdapterOptions {
  /** Transport je Tab (Standard: `attachedTransport`); Tests setzen einen Fake. */
  readonly transportFor?: (tab: ElectronTab) => Promise<CdpTransport>;
  /** Budget je Vorgang (Standard `navTimeout`); nur Tests verkürzen es. */
  readonly budgetMs?: number;
  readonly timers?: OperationTimers;
}

type CallKind = "load" | "scan" | "click";

/**
 * PageAdapter für die App (Electron), aufgebaut auf `cdp-operation` wie der Playwright-Adapter: ein Vorgang je Aufruf,
 * Einstufung nach Phase, Lesen/Klick in der isolierten Welt des bestätigten Dokuments, Tab-Ersatz nach jedem Abbruch
 * ab dem Absenden, kein zweiter Ladeweg. `render-process-gone` → crashed; Dialoge nur ablehnen (CDP, L5).
 */
export class ElectronPageAdapter implements PageAdapter {
  private busy = false;
  private didCrash = false;
  /** Wie oft `crashed` gemeldet wurde; ab dem zweiten Mal hat niemand den Adapter ersetzt (PR-32 B-G3). */
  private crashReports = 0;
  private nextId = 1;
  private current: PageSnapshot | null = null;
  private currentToken: string | null = null;
  private currentDocument: DocumentRef | null = null;
  private lastClicked: number | null = null;
  private base: string | null = null;
  /** GP45 R1: Loader der zuletzt zugelassenen eigenen Navigation bzw. Klick-POST; nur er kann belegen. */
  private admittedLoader: string | null = null;
  /** OR-SESSION-E Messauftrag: Fehlerausgänge ohne `loaderId` (Zähler `navigation.no-loader-id`). */
  private noLoaderId = 0;
  readonly dialogs: string[] = [];
  private earlierNavigations = 0;
  private ownNavigations = 0;
  private reportedSelf = 0;
  private tab: CdpTab | null = null;
  private dialogWatch: (() => void) | null = null;
  private poisoned = false;
  /** PR-32 A-G4: frisch ersetzter Tab ohne eigenes Dokument; erst ein eigenes Laden setzt das zurück. */
  /**
   * Tab ohne eigenes Dokument (PR-32 A-G4): `scan()` liefert „kein Dokument“, nie LOGGED_OUT. LB-ESPEC3: gilt auch für
   * den ersten Tab, denn dort steht vor dem ersten eigenen Load nur das lokale `about:blank` aus `attachedTransport`.
   */
  private blank = true;
  /** OR-GP18 R1: vergifteter Tab ist schon entsorgt; der nächste Aufruf braucht nur den Ersatz. */
  private retired = false;
  private replacements = 0;
  /** Zuletzt beendeter Vorgang (nur für Tests). */
  lastOperation: Operation | null = null;
  private readonly logger: Logger | undefined;

  constructor(
    private contents: ElectronTab,
    private readonly tabs: ElectronTabs,
    private readonly submit: SubmitPermission,
    logger?: Logger,
    private readonly mode: ClickMode = "live",
    private readonly options: ElectronAdapterOptions = {},
  ) {
    this.logger = safeLogger(logger);
    this.watchContents(contents);
  }

  get state(): { readonly poisoned: boolean; readonly replacements: number } {
    return { poisoned: this.poisoned, replacements: this.replacements };
  }

  loadAndScan(url: string, admit: NavigationAdmission, limit?: OperationLimit): Promise<Result<PageSnapshot>> {
    return this.exclusive("load", async (op) => {
      let tab: CdpTab;
      try {
        tab = await this.ready(op);
      } catch (error) {
        if (error instanceof OperationAborted && error.cause === "crashed") {
          throw error;
        }
        this.logger?.log("adapter.cdp-unavailable", { error: describeError(error) });
        return { ok: false, error: { code: "timeout", details: "not-started" } };
      }
      let refusal: PortError | null = null;
      const outcome = await tab.navigate(op, url, () => {
        // D-128: Zulassung und Buchung unmittelbar vor `Page.navigate`, ohne await dazwischen.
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
      if (outcome.kind === "failed" || outcome.kind === "unloaded") {
        const settled = this.settleFailedNavigation(tab, outcome);
        if (settled !== null) {
          if (outcome.kind === "unloaded") this.poisoned = true;
          this.current = settled;
          this.currentToken = null;
          this.currentDocument = null;
          return { ok: true, value: settled };
        }
        if (outcome.kind === "unloaded") throw outcome.error;
        // L5: Page.navigate meldet Netzfehler nur in der Antwort; gestartet war die Navigation (gebucht), also io.
        return { ok: false, error: { code: "io", details: outcome.details } };
      }
      this.admittedLoader = outcome.document.loaderId;
      return this.read(op, tab, outcome.document, true);
    }, limit);
  }

  scan(limit?: OperationLimit): Promise<Result<PageSnapshot>> {
    return this.exclusive("scan", async (op) => {
      const tab = await this.ready(op);
      // PR-32 A-G4 (wie Playwright-Adapter): frisch ersetzter Tab ohne eigenes Dokument → kein Dokument, nie LOGGED_OUT.
      if (this.blank) {
        return { ok: false, error: { code: "invalid-state", details: "no-document" } };
      }
      const document = tab.activeDocument;
      if (document === null) {
        return { ok: false, error: { code: "io", details: "navigation-in-progress" } };
      }
      op.phase = "loaded";
      // GP45 R1: Hat der Hauptframe seit der zugelassenen Anfrage den Loader gewechselt, erbt das neue Dokument nichts.
      return this.read(op, tab, document, document.loaderId === this.admittedLoader);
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
      // Tab, für den eine Erlaubnis offen ist; bei sicher abgelehntem Klickskript widerrufen (D-198).
      let permitContents: ElectronTab | null = null;
      const revoke = () => {
        if (permitContents !== null) {
          const id = permitContents.id;
          permitContents = null;
          try {
            this.submit.permitter.revokeSubmit(id);
          } catch (error) {
            this.logger?.log("adapter.submit-revoke-failed", { error: describeError(error) });
          }
        }
      };
      // F4 (LB-40c-A-N8): Der Renderer prüft direkt vor dem DOM-Klick gegen `notAfterMs`; zusätzlich begrenzt der
      // SubmitPermitter den POST mit `untilMonoMs` auf die Feuerfrist (D-198).
      const script = (notAfterMs?: number) =>
        courseClickScript(target.lv, target.action, token, button?.path ?? "", button?.facts ?? null, this.mode, notAfterMs);
      const clicked = await tab.click<ClickOutcome>(op, document, script, () => {
        const admitted = admit();
        if (!admitted.ok) {
          booking.refusal = admitted.error;
          return false;
        }
        // OR-POST §2 (D-197): Erlaubnis genau einmal je Klick, nach `admit` und nach positivem click-guard (oben),
        // unmittelbar vor dem Klickskript. Abgelehnt oder Fehler → kein Klick, nichts gebucht, laut.
        let permit: Result<void>;
        try {
          permit = this.submit.permitter.permitSubmit(this.contents.id, this.permitUntil(timing));
        } catch (error) {
          permit = { ok: false, error: { code: "io", details: describeError(error) } };
        }
        if (!permit.ok) {
          booking.refusal = { code: "invalid-state", details: "submit-permit-refused" };
          this.logger?.log("adapter.submit-permit-refused", { lv: target.lv, code: permit.error.code, details: permit.error.details ?? "" });
          return false;
        }
        permitContents = this.contents;
        booking.start = admitted.value.start;
        this.lastClicked = target.snapshotId;
        return true;
      }, timing).catch((error: unknown) => {
        // Klickskript gesendet, danach jeder Abbruch: Ausgang unklar, Klick gebucht (D-122, B10).
        booking.start?.();
        throw error;
      });
      if (clicked.kind === "stale") {
        revoke();
        this.current = null;
        this.currentToken = null;
        return { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } };
      }
      if (clicked.kind === "refused") {
        return { ok: false, error: booking.refusal ?? { code: "invalid-state", details: "refused" } };
      }
      const { outcome, diff, clickedAtMs } = clicked.value;
      if (diff.length > 0) {
        this.logger?.log("adapter.click-facts-diff", { lv: target.lv, outcome, changed: diff.join(",") });
      }
      if (outcome !== "clicked") {
        // Klickskript hat sicher nicht abgesendet: Erlaubnis widerrufen, damit der nächste frische Versuch eine neue
        // bekommt (D-198). Bei unklarem Ausgang (Abbruch nach dem Senden) wird nicht widerrufen.
        revoke();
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
      // R3 (OR-POST, LB-40e-N1): Klickantwort ist nur das Dokument der POST-Navigation, die dieser Klick ausgelöst hat.
      const next = await tab.nextDocument(op, document, clicked.postMark);
      this.admittedLoader = next.loaderId;
      return this.read(op, tab, next, true);
    }, limit);
  }

  /**
   * D-198: Erlaubnis höchstens bis zur Feuerfrist (Engine-Uhr in ms). Der Host liefert die Feuerfrist der Bindung; mit
   * Klick-Zeitvertrag des Gates gilt zusätzlich dessen `startBy` – die Frist wird nur verkürzt, nie verlängert.
   */
  private permitUntil(timing?: ClickTiming): number {
    const host = this.submit.untilMonoMs();
    const gate = timing !== undefined && Number.isFinite(timing.startBy.at) ? timing.startBy.at * 1000 : Number.POSITIVE_INFINITY;
    return Math.min(host, gate);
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

  private watchContents(contents: ElectronTab): void {
    contents.on("render-process-gone", (_event, details) => {
      if (contents === this.contents && !this.didCrash) {
        this.didCrash = true;
        this.logger?.log("adapter.render-process-gone", { reason: details?.reason ?? "" });
        // PR-32 B-G2: Der Adapter lädt auf diesem Tab nie wieder (Ersatz nur über das Gate, `onCrash`). Deshalb
        // schließt er das abgestürzte versteckte Fenster selbst, sonst bliebe je Absturz eines offen. Schließen ist
        // keine Navigation (L1/L3 unberührt).
        this.disposeTab();
        void Promise.resolve()
          .then(() => this.tabs.close(contents))
          .catch((error: unknown) => this.logger?.log("adapter.tab-close-failed", { error: describeError(error) }));
      }
    });
  }

  private async ready(op: Operation): Promise<CdpTab> {
    if (this.poisoned) {
      const old = this.contents;
      this.retire();
      const creating = Promise.resolve().then(() => this.tabs.replace(old));
      let delivered = false;
      // R1 (wie Playwright-Adapter): Ein erst nach dem Vorgang gelieferter Ersatz-Tab schließt sich selbst.
      op.defer(() => {
        if (!delivered) {
          void creating.then((late) => this.closeContents(late, "late-replacement"), () => undefined);
        }
      });
      const fresh = await op.race(creating);
      delivered = true;
      this.retired = false;
      this.contents = fresh;
      this.watchContents(fresh);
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
      this.logger?.log("adapter.cdp-closed", {});
      this.disposeTab();
    }
    if (this.tab === null) {
      const contents = this.contents;
      const create = this.options.transportFor ?? attachedTransport;
      const creating = Promise.resolve().then(() => create(contents));
      let delivered = false;
      op.defer(() => {
        if (!delivered) {
          void creating.then((late) => late.close(), () => undefined).catch(() => undefined);
        }
      });
      const transport = await op.race(creating);
      delivered = true;
      const tab = new CdpTab(transport);
      this.tab = tab;
      this.dialogWatch = this.dismissDialogs(transport);
      try {
        await tab.enable(op);
      } catch (error) {
        this.disposeTab();
        throw error;
      }
    }
    return this.tab;
  }

  /** L5: Dialoge (alert/confirm/prompt) nie bestätigen; über CDP ablehnen, Text nur für die Timeline merken. */
  private dismissDialogs(transport: CdpTransport): () => void {
    return transport.on("Page.javascriptDialogOpening", (params) => {
      this.dialogs.push(String((params as { message?: unknown }).message ?? ""));
      void Promise.resolve()
        .then(() => transport.send("Page.handleJavaScriptDialog", { accept: false }))
        .catch((error: unknown) => this.logger?.log("adapter.dialog-dismiss-failed", { error: describeError(error) }));
    });
  }

  private disposeTab(): void {
    const tab = this.tab;
    if (tab === null) {
      return;
    }
    this.earlierNavigations += tab.navigations;
    this.tab = null;
    this.admittedLoader = null;
    try {
      this.dialogWatch?.();
    } catch {
      // Abmelden wirft nie in den Ergebnisweg.
    }
    this.dialogWatch = null;
    tab.dispose(DISPOSE_LIMIT_MS, (error) => this.logger?.log("adapter.cdp-dispose-failed", { error: describeError(error) }));
  }

  /**
   * GP45 R2, OR-SESSION-E: Fehlerausgang einer eigenen Navigation. Belegen können nur die Stationen des bestätigt
   * zugeordneten Loaders (`loaderId` aus der Antwort); fehlt er, zeigen Stationen einer seit der Zulassung beobachteten
   * Hauptframe-Anfrage nur einen Verdacht (`session-suspect`, planmäßige Erneuerung über die Lease). Sonst `null`.
   */
  private settleFailedNavigation(tab: CdpTab, outcome: { readonly kind: "failed" | "unloaded"; readonly own: OwnLoader; readonly details?: string }): PageSnapshot | null {
    const stationsOf = (loaderId: string) => redirectStations(tab.documentFacts({ frameId: "", loaderId }).hops, this.base);
    if (outcome.own.document !== null) {
      const evidence = evidenceFromRedirects(stationsOf(outcome.own.document.loaderId), true);
      if (evidence !== null) this.logger?.log("adapter.evidence-without-document", { outcome: outcome.kind });
      return evidence;
    }
    if (outcome.details === "Page.navigate: same-document") return null;
    // Messauftrag OR-SESSION-E: wie oft fehlt der `loaderId` im Fehlerausgang (nur Anzahl und Klasse, P-003).
    this.noLoaderId += 1;
    this.logger?.log("navigation.no-loader-id", { outcome: outcome.kind, error: outcome.kind === "failed" ? outcome.details ?? "" : "aborted", count: this.noLoaderId });
    return outcome.own.observed.some((loaderId) => lpisRejectedSession(stationsOf(loaderId))) ? sessionSuspect : null;
  }

  private async read(op: Operation, tab: CdpTab, document: DocumentRef, admitted: boolean): Promise<Result<PageSnapshot>> {
    const candidate = `pz-${this.nextId}-${randomUUID()}`;
    let read: { token: string; scan: CourseScan };
    try {
      read = await tab.evaluate<{ token: string; scan: CourseScan }>(op, document, courseScanScript(candidate));
    } catch (error) {
      // GP46 R2-Rest: Scheitert der DOM-Scan, belegen die schon erfassten Stationen des zugelassenen Loaders trotzdem.
      const evidence = evidenceFromRedirects(redirectStations(tab.documentFacts(document).hops, this.base), admitted);
      if (evidence === null) throw error;
      this.logger?.log("adapter.evidence-without-document", { outcome: "scan-failed" });
      this.poisoned = true;
      this.current = evidence;
      this.currentToken = null;
      this.currentDocument = null;
      return { ok: true, value: evidence };
    }
    const { token, scan } = read;
    op.phase = "scanned";
    // OR-SESSION-C §2: erst scannen, dann einordnen; eine Pfadabweichung allein ist nie „ausgeloggt“.
    const id = token !== candidate && token === this.currentToken && this.current?.kind === "GROUPS"
      ? this.current.snapshotId
      : this.nextId++;
    const facts = tab.documentFacts(document);
    const snapshot: PageSnapshot = classifyDocument({ url: tab.currentUrl, stations: redirectStations(facts.hops, this.base), status: facts.status, expectedBase: this.base, scan, admitted }, id);
    if (snapshot.kind !== "GROUPS") {
      this.current = snapshot;
      this.currentToken = null;
      this.currentDocument = null;
      return { ok: true, value: snapshot };
    }
    this.current = snapshot;
    this.currentToken = token;
    this.currentDocument = document;
    return { ok: true, value: snapshot };
  }

  private async exclusive(kind: CallKind, run: (op: Operation) => Promise<Result<PageSnapshot>>, limit?: OperationLimit): Promise<Result<PageSnapshot>> {
    if (this.busy) {
      return { ok: false, error: { code: "busy" } };
    }
    this.busy = true;
    try {
      if (this.didCrash) {
        return this.crashed();
      }
      // OR-FS §3.2, OR-GP18 §2.2: Aufrufer-Frist verkürzt das Budget, nie verlängert (über den Port Pflicht).
      const budget = limit !== undefined ? Math.min(this.budgetMs, Math.max(0, limit.budgetMs)) : this.budgetMs;
      const op = new Operation(budget, this.options.timers);
      this.lastOperation = op;
      const result = await op.run(async () => {
        try {
          return await run(op);
        } catch (error) {
          return this.failure(op, error, kind);
        }
      });
      // R1 (OR-GP18, LB-40e-N1): Ergebnis steht fest → vergifteten Tab sofort entsorgen (Ersatz erst beim nächsten Aufruf).
      if (this.poisoned) {
        this.retire();
      }
      return result;
    } finally {
      this.busy = false;
    }
  }

  /**
   * PR-32 B-G3: Nach einem Absturz bleibt der Adapter `crashed`; ersetzt wird er über das Gate (`onCrash` →
   * `recreatePage`). Wird er trotzdem erneut aufgerufen, fehlt dieser Ersatz: laut melden (einmal), Ergebnis mit
   * `details: "not-replaced"`, statt still dauerhaft `crashed`.
   */
  private crashed(): Result<PageSnapshot> {
    this.crashReports += 1;
    if (this.crashReports === 1) {
      return { ok: false, error: { code: "crashed" } };
    }
    if (this.crashReports === 2) {
      this.logger?.log("adapter.crashed-not-replaced", { reports: this.crashReports });
    }
    return { ok: false, error: { code: "crashed", details: "not-replaced" } };
  }

  /** R1: vergifteten Tab einmal je Vergiftung entsorgen (CDP-Sitzung abmelden, Fenster schließen). */
  private retire(): void {
    if (this.retired) {
      return;
    }
    this.retired = true;
    // B-G2: Nach einem Renderer-Absturz hat `render-process-gone` Sitzung und Fenster schon geräumt; nicht doppelt schließen.
    if (this.didCrash) {
      return;
    }
    this.disposeTab();
    this.closeContents(this.contents, "poisoned");
  }

  /**
   * Fenster schließen mit eigener Zeitgrenze (wie `closePage` im Playwright-Adapter, PR-47 H2): nicht bestätigt oder
   * abgelehnt → laut `tab.close-unconfirmed`, nie still. Synchroner Wurf zählt wie eine Ablehnung.
   */
  private closeContents(contents: ElectronTab, reason: string): void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closing: Promise<unknown>;
    try {
      closing = Promise.resolve(this.tabs.close(contents));
    } catch (error) {
      closing = Promise.reject(error);
    }
    void Promise.race([
      closing.then(() => "closed" as const),
      new Promise<"limit">((resolve) => { timer = setTimeout(() => resolve("limit"), DISPOSE_LIMIT_MS); }),
    ]).then((outcome) => {
      clearTimeout(timer);
      if (outcome === "limit") this.logger?.log("tab.close-unconfirmed", { reason, detail: "limit" });
    }, (error: unknown) => {
      clearTimeout(timer);
      this.logger?.log("tab.close-unconfirmed", { reason, detail: describeError(error) });
    });
  }

  /** Einstufung nach Phase (OR-40d §1.2), identisch zum Playwright-Adapter; Diagnose erst nach dem Ergebnis. */
  private failure(op: Operation, error: unknown, kind: CallKind): Result<PageSnapshot> {
    const cause = this.didCrash ? "crashed" : error instanceof OperationAborted ? error.cause : op.aborted?.cause ?? "exception";
    const phase = op.phase;
    let result: Result<PageSnapshot>;
    if (cause === "crashed") {
      result = this.crashed();
    } else if (kind === "click") {
      result = phase === "before-admit"
        ? { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } }
        : { ok: false, error: { code: cause === "budget" ? "timeout" : "io", details: foreignAnswer(error) ? "click-foreign-document" : `click-${cause}` } };
    } else if (kind === "scan") {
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
            ? this.crashed()
            : { ok: false, error: { code: verdict.kind, details: verdict.details } };
    }
    if (phase !== "before-admit" && cause !== "document-changed") {
      this.poisoned = true;
    }
    this.logger?.log("adapter.operation-aborted", { kind, phase, cause, error: describeError(error) });
    return result;
  }
}
