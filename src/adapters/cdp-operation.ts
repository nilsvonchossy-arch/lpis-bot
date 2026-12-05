/**
 * Ein Vorgang je Adapteraufruf (OR-40d, D-184): ein Budget, eine Ressourcenliste, genau ein `finally`, Einstufung
 * nach erreichter Phase. Adapterunabhängig: Playwright (Hülle um `CDPSession`) und Electron (Hülle um
 * `webContents.debugger`, OR-SHELL H1) benutzen dieselbe Logik über die schmale Schnittstelle `CdpTransport`.
 *
 * Regel für dieses Modul (statisch geprüft in tests/unit/cdp-operation.test.ts, PR-32 A-G1): Jedes `await` im Modul
 * hat die Form `await op.race(…)`; ausgenommen ist nur `return await body(this)` in `Operation.run`.
 */

import type { RedirectHop } from "../core/lpis/session-evidence.js";
import { describeError } from "../core/engine/describe-error.js";
import type { ClickTiming } from "../core/ports.js";

/** Schmale CDP-Schnittstelle (OR-40d §1.6). `on` liefert die Abmeldung. */
export interface CdpTransport {
  send(method: string, params?: Readonly<Record<string, unknown>>): Promise<unknown>;
  on(event: string, handler: (params: unknown) => void): () => void;
  close(): Promise<void>;
}

/** Erreichte Phase eines Vorgangs (OR-40d §1.2). */
export type OperationPhase = "before-admit" | "sent" | "answered" | "loaded" | "bound" | "scanned" | "click-sent";

/** Ursache eines Abbruchs; die Einstufung entscheidet trotzdem nur die Phase (außer Absturz und Dokumentwechsel). */
export type AbortCause = "budget" | "closed" | "crashed" | "rejected" | "document-changed";

export class OperationAborted extends Error {
  constructor(readonly cause: AbortCause, readonly detail: string) {
    super(`Vorgang abgebrochen: ${cause}${detail ? ` (${detail})` : ""}`);
    this.name = "OperationAborted";
  }
}

/** Timer-Schnittstelle (für Tests austauschbar). */
export interface OperationTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: OperationTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};


function quietly(run: () => void): void {
  try {
    run();
  } catch {
    // Aufräumen wirft nie in den Ergebnisweg (OR-40d §1.1).
  }
}

/**
 * Ein Vorgang: Frist ab Start, Ressourcenliste, `race` für jede Wartestelle. Nach dem Ende sind alle Ressourcen
 * entsorgt (`openResources() === 0`), späte Ereignisse werden über `guard` ignoriert.
 */
export class Operation {
  phase: OperationPhase = "before-admit";
  private readonly resources: (() => void)[] = [];
  private readonly waiters = new Set<(reason: OperationAborted) => void>();
  private reason: OperationAborted | null = null;
  private ended = false;

  private timer: unknown;
  budgetMs: number;

  constructor(budgetMs: number, private readonly timers: OperationTimers = realTimers) {
    this.budgetMs = budgetMs;
    this.timer = timers.set(() => this.abort("budget", `${budgetMs} ms`), budgetMs);
    this.defer(() => timers.clear(this.timer));
  }

  /** Beim Klick wechselt die Zeitgrenze mit der Phase. Alle Ressourcen bleiben im selben Vorgang. */
  setBudget(budgetMs: number): void {
    this.timers.clear(this.timer);
    this.budgetMs = budgetMs;
    if (budgetMs <= 0) {
      this.abort("budget", "0 ms");
      return;
    }
    this.timer = this.timers.set(() => this.abort("budget", `${budgetMs} ms`), budgetMs);
  }

  get active(): boolean {
    return !this.ended;
  }

  get aborted(): OperationAborted | null {
    return this.reason;
  }

  /** Trägt eine Entsorgung ein; nach dem Ende wird sie sofort ausgeführt. */
  defer(dispose: () => void): void {
    if (this.ended) {
      quietly(dispose);
      return;
    }
    this.resources.push(dispose);
  }

  /** Offene Ressourcen und Warter (Invariante (b): nach dem Ende 0). */
  openResources(): number {
    return this.resources.length + this.waiters.size;
  }

  /** Bricht ab (erste Ursache zählt); alle laufenden `race` lehnen sofort ab. */
  abort(cause: AbortCause, detail = ""): void {
    if (this.ended || this.reason !== null) {
      return;
    }
    this.reason = new OperationAborted(cause, detail);
    for (const waiter of [...this.waiters]) {
      waiter(this.reason);
    }
  }

  /** Wartet auf `promise`, endet spätestens mit dem Abbruch des Vorgangs. Eine spätere Ablehnung bleibt beobachtet. */
  race<T>(promise: Promise<T>): Promise<T> {
    if (this.reason !== null) {
      promise.catch(() => undefined);
      return Promise.reject(this.reason);
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (reason: OperationAborted) => {
        this.waiters.delete(onAbort);
        reject(reason);
      };
      this.waiters.add(onAbort);
      promise.then(
        (value) => { this.waiters.delete(onAbort); resolve(value); },
        (error: unknown) => { this.waiters.delete(onAbort); reject(error); },
      );
    });
  }

  /** Handler, der nach dem Ende des Vorgangs nichts mehr tut (späte Ereignisse, OR-40d §1.1). */
  guard<A extends unknown[]>(handler: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      if (!this.ended) {
        handler(...args);
      }
    };
  }

  /** Führt den Vorgang aus; genau ein `finally` entsorgt alles in umgekehrter Reihenfolge. */
  async run<T>(body: (op: Operation) => Promise<T>): Promise<T> {
    try {
      return await body(this);
    } finally {
      this.ended = true;
      const list = this.resources.splice(0).reverse();
      for (const dispose of list) {
        quietly(dispose);
      }
      this.waiters.clear();
    }
  }
}

/** Ergebnisart eines abgebrochenen Ladevorgangs nach Phase (OR-40d §1.2, eine Tabelle). */
export type LoadAbortClass =
  | { readonly kind: "not-started" }
  | { readonly kind: "unclear-start" }
  | { readonly kind: "crashed" }
  | { readonly kind: "timeout"; readonly details: "domcontentloaded" | "scan" }
  | { readonly kind: "io"; readonly details: "document-changed" | "closed" };

/**
 * Einstufung eines abgebrochenen Ladevorgangs: nur die Phase entscheidet; Absturz bleibt `crashed` (Ersatz über das
 * Gate, AC-29), ein Dokumentwechsel nach dem Laden ist `document-changed`.
 */
export function classifyLoadAbort(phase: OperationPhase, cause: AbortCause | "exception"): LoadAbortClass {
  if (cause === "crashed") {
    return { kind: "crashed" };
  }
  switch (phase) {
    case "before-admit":
      return { kind: "not-started" };
    case "sent":
      // Abgeschickt, ohne Antwort oder mit abgelehnter Antwort: möglicherweise gestartet, Browserzustand ungeklärt
      // (LB-51 GP11/GP13): eigener Fehler, der Runner hält laut an.
      return { kind: "unclear-start" };
    case "answered":
    case "loaded":
    case "bound":
    case "scanned":
      // Navigation bestätigt (gebucht): Dokumentwechsel, Schließen oder Ablauf beim Laden bzw. Lesen (G1).
      if (cause === "document-changed") {
        return { kind: "io", details: "document-changed" };
      }
      if (cause === "closed") {
        return { kind: "io", details: "closed" };
      }
      return { kind: "timeout", details: phase === "answered" ? "domcontentloaded" : "scan" };
    case "click-sent":
      return { kind: "unclear-start" };
  }
}

/** Antwort von `Page.navigate`: Fehler stehen in `errorText`, nicht in einer Ausnahme. */
interface NavigateResponse {
  readonly frameId?: string;
  readonly loaderId?: string;
  readonly errorText?: string;
  readonly isDownload?: boolean;
}

interface FrameNavigated {
  readonly frame?: { readonly id?: string; readonly parentId?: string; readonly loaderId?: string; readonly url?: string };
}
interface LifecycleEvent {
  readonly frameId?: string;
  readonly loaderId?: string;
  readonly name?: string;
}
/** `Network.requestWillBeSent` (nur die Felder für die Zuordnung der Klickantwort, R3). */
interface RequestWillBeSent {
  readonly loaderId?: string;
  readonly frameId?: string;
  readonly type?: string;
  readonly request?: { readonly method?: string; readonly url?: string };
  /** OR-SESSION-D: Antwort der vorigen Station einer Weiterleitung des Dokuments (Status und Adresse). */
  readonly redirectResponse?: { readonly url?: string; readonly status?: number };
}
/** `Network.responseReceived` (nur Status des Hauptframe-Dokuments, OR-SESSION-C §2). */
interface ResponseReceived {
  readonly loaderId?: string;
  readonly frameId?: string;
  readonly type?: string;
  readonly response?: { readonly status?: number };
}
/**
 * Weiterleitungsstationen und Status eines Hauptframe-Dokuments, soweit gemeldet (OR-SESSION-C/-D). Die Adressen bleiben
 * im Adapterspeicher; der Adapter wandelt sie sofort in Klassen (`redirectStations`), nichts davon wird geloggt (P-003).
 */
export interface DocumentFacts {
  readonly hops: readonly RedirectHop[];
  readonly status: number | null;
}
interface ContextDestroyed {
  readonly executionContextId?: number;
}
interface FrameTree {
  readonly frameTree?: { readonly frame?: { readonly id?: string; readonly loaderId?: string; readonly url?: string } };
}

/** Bestätigtes Dokument des Hauptframes. */
export interface DocumentRef {
  readonly frameId: string;
  readonly loaderId: string;
}

/** Ergebnis eines Navigationsversuchs, bevor gelesen wird. */
export type NavigateOutcome =
  | { readonly kind: "loaded"; readonly document: DocumentRef }
  | { readonly kind: "refused" }
  | { readonly kind: "failed"; readonly details: string; readonly own: OwnLoader }
  /**
   * GP45 R2: eigene Navigation, aber ohne Ladeereignis abgebrochen. Der Adapter prüft die Stationen des bestätigten
   * Loaders (Beleg) bzw. der beobachteten (nur Verdacht) und wirft sonst `error` weiter (Einstufung wie bisher).
   */
  | { readonly kind: "unloaded"; readonly own: OwnLoader; readonly error: OperationAborted };

/**
 * OR-SESSION-E: Zuordnung im Fehlerausgang. `document` nur bei bestätigter Zuordnung (`loaderId` aus der Antwort von
 * `Page.navigate`); sonst `null`. `observed`: Hauptframe-Dokumentanfragen seit der Zulassung – nie Beleg, nur Verdacht.
 */
export interface OwnLoader {
  readonly document: DocumentRef | null;
  readonly observed: readonly string[];
}

/**
 * GP45 R4: `errorText` von `Page.navigate` nur als Klasse weitergeben (z. B. `net::ERR_BLOCKED_BY_CLIENT`), nie
 * freien Text mit möglichen Adresswerten (P-003).
 */
export function navigateErrorClass(errorText: string | undefined): string {
  if (!errorText) return "download";
  const match = /^net::ERR_[A-Z0-9_]+/.exec(errorText.trim());
  return match ? match[0] : "other";
}

/** Ergebnis eines Klickskripts. */
export type ClickScriptOutcome<T> =
  | { readonly kind: "stale" }
  | { readonly kind: "refused" }
  | { readonly kind: "done"; readonly value: T; readonly postMark: number; readonly engineTime?: (rendererMs: number) => number };

/**
 * Zustand eines Tabs über CDP (adapterunabhängig): aktives Dokument des Hauptframes, geladene Dokumente, eine isolierte
 * Welt je Dokument (Token und Klick im selben Kontext), Navigationszähler, Absturz und Schließen. Ein Tab gehört genau
 * einem Adapter; nach einem Abbruch ab `sent` wird er nicht wiederverwendet (OR-40d §1.4).
 */
export class CdpTab {
  private mainFrame: string | null = null;
  private activeLoader: string | null = null;
  private url = "";
  private readonly loaded = new Set<string>();
  private readonly contexts = new Map<string, number>();
  private readonly hooks = new Set<(event: TabEvent) => void>();
  private readonly unsubscribe: (() => void)[] = [];
  /**
   * R3 (OR-POST): Dokument-POSTs des Hauptframes, `loaderId` → laufende Nummer. Eine Klickantwort zählt nur, wenn ihr
   * Dokument zu einem POST nach dem Absenden des Klickskripts gehört.
   */
  private readonly posts = new Map<string, number>();
  private postSeq = 0;
  /** OR-SESSION-C/-D: `loaderId` → Weiterleitungsstationen und Status des Hauptframe-Dokuments. */
  private readonly documents = new Map<string, { hops: RedirectHop[]; status: number | null }>();
  /** Hauptframe-Navigationen seit dem Aktivieren (eigene und selbst ausgelöste). */
  navigations = 0;
  crashed = false;
  closed = false;

  constructor(readonly transport: CdpTransport, private readonly worldName = "platzhirsch") {
    const on = (event: string, handler: (params: unknown) => void) => this.unsubscribe.push(transport.on(event, handler));
    on("Page.frameNavigated", (params) => {
      const frame = (params as FrameNavigated).frame;
      if (!frame?.id || frame.parentId !== undefined) {
        return;
      }
      this.mainFrame = frame.id;
      this.navigations += 1;
      this.url = frame.url ?? "";
      this.switchTo(frame.loaderId ?? null);
    });
    on("Page.lifecycleEvent", (params) => {
      const event = params as LifecycleEvent;
      if (!event.frameId || !event.loaderId || event.frameId !== this.mainFrame) {
        return;
      }
      if (event.name === "init") {
        this.switchTo(event.loaderId);
      } else if (event.name === "DOMContentLoaded") {
        this.loaded.add(event.loaderId);
        if (this.loaded.size > 64) {
          this.loaded.delete(this.loaded.values().next().value ?? event.loaderId);
        }
        this.emit({ kind: "loaded", loaderId: event.loaderId });
      }
    });
    on("Network.requestWillBeSent", (params) => {
      const request = params as RequestWillBeSent;
      const facts = this.documentEntry(request);
      const redirect = request.redirectResponse;
      if (facts !== null && redirect?.url !== undefined && typeof redirect.status === "number" && request.request?.url !== undefined) {
        facts.hops.push({ from: redirect.url, status: redirect.status, to: request.request.url });
      }
      if (facts !== null && redirect === undefined && request.loaderId && request.request?.url !== undefined) {
        this.emit({ kind: "document-request", loaderId: request.loaderId, url: request.request.url });
      }
      if (request.type !== "Document" || request.request?.method !== "POST" || !request.loaderId) {
        return;
      }
      if (this.mainFrame !== null && request.frameId !== undefined && request.frameId !== this.mainFrame) {
        return;
      }
      this.posts.set(request.loaderId, ++this.postSeq);
      if (this.posts.size > 64) {
        this.posts.delete(this.posts.keys().next().value ?? request.loaderId);
      }
      this.emit({ kind: "post", loaderId: request.loaderId });
    });
    on("Network.responseReceived", (params) => {
      const response = params as ResponseReceived;
      const facts = this.documentEntry(response);
      if (facts !== null && typeof response.response?.status === "number") {
        facts.status = response.response.status;
      }
    });
    on("Runtime.executionContextDestroyed", (params) => {
      const id = (params as ContextDestroyed).executionContextId;
      for (const [loader, context] of this.contexts) {
        if (context === id) {
          this.contexts.delete(loader);
          this.emit({ kind: "context-destroyed", contextId: context });
        }
      }
    });
    on("Runtime.executionContextsCleared", () => {
      for (const context of this.contexts.values()) {
        this.emit({ kind: "context-destroyed", contextId: context });
      }
      this.contexts.clear();
    });
    on("Inspector.targetCrashed", () => {
      this.crashed = true;
      this.emit({ kind: "crashed" });
    });
    on("Inspector.detached", () => this.markClosed());
    on("close", () => this.markClosed());
  }

  /** Aktuelle Adresse des Hauptframes (aus `frameNavigated`). */
  get currentUrl(): string {
    return this.url;
  }

  /** Weiterleitungsstationen und Status eines Dokuments (leer bzw. null, wenn nicht gemeldet). */
  documentFacts(document: DocumentRef): DocumentFacts {
    const facts = this.documents.get(document.loaderId);
    return { hops: [...(facts?.hops ?? [])], status: facts?.status ?? null };
  }

  private documentEntry(event: { readonly type?: string; readonly loaderId?: string; readonly frameId?: string }): { hops: RedirectHop[]; status: number | null } | null {
    if (event.type !== "Document" || !event.loaderId) return null;
    // GP45 R3: nur bei bestätigter Hauptframe-Zuordnung (Hauptframe bekannt, `frameId` gemeldet und gleich).
    if (this.mainFrame === null || event.frameId === undefined || event.frameId !== this.mainFrame) return null;
    let facts = this.documents.get(event.loaderId);
    if (facts === undefined) {
      facts = { hops: [], status: null };
      this.documents.set(event.loaderId, facts);
      if (this.documents.size > 64) this.documents.delete(this.documents.keys().next().value ?? event.loaderId);
    }
    return facts;
  }

  /** Aktives Dokument des Hauptframes, falls bekannt. */
  get activeDocument(): DocumentRef | null {
    return this.mainFrame !== null && this.activeLoader !== null ? { frameId: this.mainFrame, loaderId: this.activeLoader } : null;
  }

  /** Einmal je Tab: Ereignisse einschalten, Hauptframe und Dokument lesen. */
  async enable(op: Operation): Promise<void> {
    await op.race(Promise.all([
      this.transport.send("Page.enable"),
      this.transport.send("Page.setLifecycleEventsEnabled", { enabled: true }),
      this.transport.send("Runtime.enable"),
      // R3: Dokument-Anfragen sehen (POST der Klicknavigation und ihr `loaderId`).
      this.transport.send("Network.enable"),
    ]));
    const tree = await op.race(this.transport.send("Page.getFrameTree")) as FrameTree;
    const frame = tree.frameTree?.frame;
    if (frame?.id && this.mainFrame === null) {
      this.mainFrame = frame.id;
      this.url = frame.url ?? "";
      this.switchTo(frame.loaderId ?? null);
    }
  }

  /**
   * Navigation über `Page.navigate` (L1, D-130): `admit` direkt davor, kein `await` zwischen Zulassung, Buchung
   * (`start`) und Absenden. Danach Antwort und Ladeereignis genau dieses Dokuments, beides im Vorgang.
   */
  async navigate(op: Operation, url: string, admit: () => boolean): Promise<NavigateOutcome> {
    const loadedNow = this.watch(op);
    if (op.aborted) {
      // Tab schon geschlossen oder abgestürzt: vor der Zulassung abbrechen (nichts gestartet).
      throw op.aborted;
    }
    // PR-32 A-G5: Wächter „loader-before-load“ schon vor dem Absenden anmelden. Ein Dokumentwechsel vor der Antwort
    // (Selbst-Navigation der alten Seite) wird gemerkt und geprüft, sobald der eigene `loaderId` bekannt ist.
    let own: string | null = null;
    const early: string[] = [];
    const foreign = (loaderId: string) => {
      if (own !== null && loaderId !== own && !this.loaded.has(own)) {
        op.abort("document-changed", "loader-before-load");
      }
    };
    // OR-SESSION-E: Hauptframe-Dokumentanfragen seit der Zulassung, nur für den Verdacht (`session-suspect`), nie als
    // Zuordnung. Bestätigt ist allein der `loaderId` aus der Antwort von `Page.navigate`.
    let admitted = false;
    const observed = new Set<string>();
    this.hook(op, (event) => {
      if (event.kind === "switched" && event.loaderId !== null) {
        if (own === null) {
          early.push(event.loaderId);
        } else {
          foreign(event.loaderId);
        }
      } else if (event.kind === "document-request" && admitted) {
        observed.add(event.loaderId);
      }
    });
    const ownLoader = (response?: NavigateResponse): OwnLoader => {
      const frameId = response?.frameId ?? this.mainFrame;
      const document = response?.loaderId && frameId ? { frameId, loaderId: response.loaderId } : null;
      return { document, observed: [...observed] };
    };
    if (!admit()) {
      return { kind: "refused" };
    }
    admitted = true;
    const sent = this.transport.send("Page.navigate", { url }) as Promise<NavigateResponse>;
    op.phase = "sent";
    let response: NavigateResponse;
    try {
      response = await op.race(sent);
    } catch (error) {
      if (error instanceof OperationAborted) {
        if (error.cause !== "crashed" && error.cause !== "closed") {
          return { kind: "unloaded", own: ownLoader(), error };
        }
        throw error;
      }
      // Ablehnung nach dem Absenden (Tab weg, Session geschlossen): möglicherweise gestartet, ungeklärt.
      throw new OperationAborted(this.crashed ? "crashed" : "rejected", describeError(error));
    }
    if (response.errorText || response.isDownload) {
      return {
        kind: "failed", details: `Page.navigate: ${navigateErrorClass(response.errorText)}`,
        own: response.isDownload ? { document: null, observed: [] } : ownLoader(response),
      };
    }
    if (!response.loaderId || !response.frameId) {
      // Same-Document-Navigation: kein neues Dokument; für eine Kurs-URL nie erwartet, also laut.
      return { kind: "failed", details: "Page.navigate: same-document", own: { document: null, observed: [] } };
    }
    const document = { frameId: response.frameId, loaderId: response.loaderId };
    op.phase = "answered";
    // Übernimmt ein anderes Dokument den Hauptframe, bevor das eigene geladen ist, ist das eigene verloren (Selbst-
    // Navigation, Chromium meldet dann kein DOMContentLoaded mehr; Vertragstest „Dokumentwechsel“). Wechsel vor der
    // Antwort zählen mit (A-G5), danach prüft derselbe Wächter jeden weiteren Wechsel.
    own = document.loaderId;
    for (const loaderId of early.splice(0)) {
      foreign(loaderId);
    }
    try {
      await op.race(loadedNow(document.loaderId));
    } catch (error) {
      if (error instanceof OperationAborted && error.cause !== "crashed" && error.cause !== "closed") {
        return { kind: "unloaded", own: { document, observed: [...observed] }, error };
      }
      throw error;
    }
    op.phase = "loaded";
    return { kind: "loaded", document };
  }

  /**
   * Liest das bestätigte Dokument (OR-40d §1.3): isolierte Welt des Hauptframes für genau diesen `loaderId`,
   * `Runtime.evaluate` im Vorgang. Ein fehlender oder veralteter Loader-Eintrag gilt nie als Treffer (fail closed).
   */
  async evaluate<T>(op: Operation, document: DocumentRef, expression: string, phaseOnSend?: OperationPhase): Promise<T> {
    this.watchDocument(op, document);
    const context = await op.race(this.contextFor(op, document));
    op.phase = phaseOnSend ?? "bound";
    this.watchContext(op, context);
    const result = await op.race(this.transport.send("Runtime.evaluate", {
      contextId: context, expression, returnByValue: true, awaitPromise: false, timeout: op.budgetMs,
    })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    this.ensureCurrent(op, document);
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Skriptfehler";
      throw new Error(`Runtime.evaluate: ${text}`);
    }
    return result.result?.value as T;
  }

  /**
   * Klickskript im Kontext des zuletzt gelesenen Dokuments. Ist der Kontext nicht mehr gültig, wird nicht geklickt
   * (`stale`, vor der Zulassung). `admit` direkt vor dem Absenden des Skripts.
   */
  async click<T>(
    op: Operation, document: DocumentRef, script: string | ((notAfterMs?: number) => string),
    admit: () => boolean, timing?: ClickTiming,
  ): Promise<ClickScriptOutcome<T>> {
    const context = this.contexts.get(document.loaderId);
    if (context === undefined || !this.isCurrent(document)) {
      return { kind: "stale" };
    }
    const offDocument = this.watchDocument(op, document);
    const offContext = this.watchContext(op, context);
    let rendererDeadline: number | undefined;
    let engineTime: ((rendererMs: number) => number) | undefined;
    if (timing) {
      // F4: Monotone Uhren derselben Seite per Hin-/Rücklauf koppeln. Die spätere Engine-Probe
      // setzt konservativ die Renderer-Startgrenze, die frühere begrenzt das Antwortbudget.
      const before = timing.now();
      const sample = await op.race(this.transport.send("Runtime.evaluate", {
        contextId: context, expression: "performance.now()", returnByValue: true, timeout: op.budgetMs,
      })) as { result?: { value?: unknown } };
      const after = timing.now();
      const rendererNow = sample.result?.value;
      if (typeof rendererNow !== "number" || !Number.isFinite(rendererNow)) {
        throw new Error("Runtime.evaluate: keine monotone Renderer-Zeit");
      }
      rendererDeadline = timing.startBy.at === Number.NEGATIVE_INFINITY
        ? rendererNow
        : rendererNow + (timing.startBy.at - after) * 1000;
      if (!Number.isFinite(rendererDeadline)) {
        throw new Error("Runtime.evaluate: keine endliche Klickfrist");
      }
      engineTime = (rendererMs) => before + (rendererMs - rendererNow) / 1000;
      this.ensureCurrent(op, document);
    }
    const expression = typeof script === "string" ? script : script(rendererDeadline);
    if (timing && timing.now() < timing.startBy.at) {
      // Das Skript kann rechtzeitig klicken, obwohl die CDP-Bestätigung noch unterwegs ist.
      op.setBudget(timing.awaitingConfirmation().budgetMs);
    }
    const aborted = op.aborted;
    if (aborted) {
      throw aborted;
    }
    if (!admit()) {
      return { kind: "refused" };
    }
    op.phase = "click-sent";
    const postMark = this.postSeq;
    const sent = this.transport.send("Runtime.evaluate", { contextId: context, expression, returnByValue: true, timeout: op.budgetMs });
    const result = await op.race(sent) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
    // Der Klick selbst wechselt das Dokument: ab hier ist ein neuer Loader bzw. ein zerstörter Kontext erwartet.
    offDocument();
    offContext();
    if (result.exceptionDetails) {
      throw new Error(`Runtime.evaluate: ${result.exceptionDetails.text ?? "Skriptfehler"}`);
    }
    return { kind: "done", value: result.result?.value as T, postMark, ...(engineTime ? { engineTime } : {}) };
  }

  /**
   * Wartet nach einem Klick auf ein neues Dokument des Hauptframes (anderer `loaderId`) und dessen Ladeereignis.
   * R3 (OR-POST): Mit `postMark` gilt nur ein Dokument, dessen `loaderId` zu einem Dokument-POST nach dem Absenden gehört;
   * ein anderes geladenes Dokument (konkurrierende Navigation ohne Zuordnung) bricht ab: Ausgang unklar, kein Klick mehr.
   */
  async nextDocument(op: Operation, previous: DocumentRef, postMark?: number): Promise<DocumentRef> {
    const document = await op.race(new Promise<DocumentRef>((resolve, reject) => {
      const check = () => {
        const active = this.activeDocument;
        if (active && active.loaderId !== previous.loaderId && this.loaded.has(active.loaderId)) {
          if (postMark !== undefined && !((this.posts.get(active.loaderId) ?? Number.NEGATIVE_INFINITY) > postMark)) {
            reject(new OperationAborted("document-changed", "click-foreign-document"));
            return true;
          }
          resolve(active);
          return true;
        }
        return false;
      };
      if (check()) {
        return;
      }
      const hook = op.guard((event: TabEvent) => {
        if (event.kind === "loaded" || event.kind === "switched") {
          if (check()) {
            this.hooks.delete(hook);
          }
        }
      });
      this.hooks.add(hook);
      op.defer(() => this.hooks.delete(hook));
    }));
    op.phase = "loaded";
    return document;
  }

  /** Angemeldete Tab-Hooks (PR-32 A-G2: nach jedem Vorgang 0, sonst wüchse die Menge mit jedem Keepalive). */
  get openHooks(): number {
    return this.hooks.size;
  }

  /** Entsorgt den Tab mit fester Zeitgrenze (nie im Vorgang selbst; Fehler nur protokolliert). */
  dispose(limitMs: number, onError: (error: unknown) => void): void {
    for (const off of this.unsubscribe.splice(0)) {
      quietly(off);
    }
    this.hooks.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, limitMs); });
    let closing: Promise<void>;
    try {
      closing = this.transport.close();
    } catch (error) {
      closing = Promise.reject(error);
    }
    void Promise.race([closing, limit]).then(() => clearTimeout(timer), (error: unknown) => {
      clearTimeout(timer);
      onError(error);
    });
  }

  isCurrent(document: DocumentRef): boolean {
    return this.mainFrame === document.frameId && this.activeLoader === document.loaderId;
  }

  private markClosed(): void {
    this.closed = true;
    this.emit({ kind: "closed" });
  }

  private switchTo(loaderId: string | null): void {
    if (loaderId === this.activeLoader) {
      return;
    }
    this.activeLoader = loaderId;
    // Kontexte gehören zu ihrem Dokument; ein neues Dokument braucht eine neue isolierte Welt.
    for (const loader of [...this.contexts.keys()]) {
      if (loader !== loaderId) {
        this.contexts.delete(loader);
      }
    }
    this.emit({ kind: "switched", loaderId });
  }

  private emit(event: TabEvent): void {
    for (const hook of [...this.hooks]) {
      quietly(() => hook(event));
    }
  }

  /** Absturz und Schließen brechen jeden laufenden Vorgang dieses Tabs ab. */
  private watch(op: Operation): (loaderId: string) => Promise<void> {
    if (this.crashed) {
      op.abort("crashed");
    } else if (this.closed) {
      op.abort("closed");
    }
    const hook = op.guard((event: TabEvent) => {
      if (event.kind === "crashed") {
        op.abort("crashed");
      } else if (event.kind === "closed") {
        op.abort("closed");
      }
    });
    this.hooks.add(hook);
    op.defer(() => this.hooks.delete(hook));
    return (loaderId) => new Promise<void>((resolve) => {
      if (this.loaded.has(loaderId)) {
        resolve();
        return;
      }
      const waiter = op.guard((event: TabEvent) => {
        if (event.kind === "loaded" && event.loaderId === loaderId) {
          this.hooks.delete(waiter);
          resolve();
        }
      });
      this.hooks.add(waiter);
      op.defer(() => this.hooks.delete(waiter));
    });
  }

  /** Ein anderer `loaderId` im Hauptframe nach dem bestätigten Laden = Dokumentwechsel (R3). */
  private watchDocument(op: Operation, document: DocumentRef): () => void {
    this.watch(op);
    this.ensureCurrent(op, document);
    return this.hook(op, (event) => {
      if (event.kind === "switched" && event.loaderId !== document.loaderId) {
        op.abort("document-changed", "loader");
      }
    });
  }

  private watchContext(op: Operation, context: number): () => void {
    return this.hook(op, (event) => {
      if (event.kind === "context-destroyed" && event.contextId === context) {
        op.abort("document-changed", "context");
      }
    });
  }

  /** Meldet einen Handler für die Dauer des Vorgangs an; liefert die vorzeitige Abmeldung. */
  private hook(op: Operation, handler: (event: TabEvent) => void): () => void {
    const hook = op.guard(handler);
    this.hooks.add(hook);
    const off = () => { this.hooks.delete(hook); };
    op.defer(off);
    return off;
  }

  private ensureCurrent(op: Operation, document: DocumentRef): void {
    if (!this.isCurrent(document)) {
      op.abort("document-changed", "loader");
    }
    if (op.aborted) {
      throw op.aborted;
    }
  }

  private async contextFor(op: Operation, document: DocumentRef): Promise<number> {
    const known = this.contexts.get(document.loaderId);
    if (known !== undefined) {
      return known;
    }
    const created = await op.race(this.transport.send("Page.createIsolatedWorld", {
      frameId: document.frameId, worldName: this.worldName, grantUniveralAccess: false,
    })) as { executionContextId?: number };
    this.ensureCurrent(op, document);
    if (typeof created.executionContextId !== "number") {
      throw new Error("Page.createIsolatedWorld: kein Kontext");
    }
    this.contexts.set(document.loaderId, created.executionContextId);
    return created.executionContextId;
  }
}

type TabEvent =
  | { readonly kind: "loaded"; readonly loaderId: string }
  | { readonly kind: "switched"; readonly loaderId: string | null }
  | { readonly kind: "post"; readonly loaderId: string }
  /** GP45 R2: Beginn einer Hauptframe-Dokumentanfrage (erste Station, ohne `redirectResponse`). */
  | { readonly kind: "document-request"; readonly loaderId: string; readonly url: string }
  | { readonly kind: "context-destroyed"; readonly contextId: number }
  | { readonly kind: "crashed" }
  | { readonly kind: "closed" };
