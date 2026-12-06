/**
 * UI-3-H2 (OR-SHELL §2, AC-02, AC-03, AC-11, AC-17): Session der App in der Partition `persist:wu`.
 *
 * - `port.check()` / `port.silentLogin()` (SessionPort für den SessionManager) laufen in einem versteckten Fenster
 *   derselben Partition. Es folgt nur den Weiterleitungen, die die Login-Policy zulässt, höchstens 12 Hauptschritte und
 *   mit Zeitgrenze. Es wird nichts in Login-Seiten injiziert (kein Skript, kein Preload); gelesen werden nur Ziel-URL
 *   und Status.
 * - `openLogin()` zeigt ein sichtbares Fenster mit dem Host im Titel, lauter Hinweis bei gesperrter Weiterleitung und
 *   nach dem Ruhe-Zeitlimit (OR-ERK1 §3).
 * - Ein Netzfilter für die ganze Partition: Login-Fenster nach `canLoadLoginRequest`, die Uhr-Stichprobe genau `HEAD /`
 *   ohne Fenster (PR-26 I2), alle anderen Fenster (Kurs-Tabs) nach `canLoadCourseRequest`. Alles andere wird gesperrt
 *   und gezählt, nur als Klasse (nie eine Adresse; `code`/`state` gelangen nie in Logs).
 *
 * Riegel D-191 R1: Importiert nur die Login-Policy, Typen aus `ports.ts` und Electron. Texte kommen vom Aufrufer
 * (P-004: sie stehen in `texte.ts`).
 */
import { BrowserWindow, session as electronSession, WebContentsView, dialog, type Session, type WebContents } from "electron";
import type { Clock, Deadline, Logger, Result, SessionPort, SessionStatus } from "../core/ports.js";
import type { SubmitPermitter } from "../shared/submit-permit.js";
import {
  appSession, canLoadCourseRequest, canLoadLoginRequest, canNavigateLogin, chromeUserAgent, courseSubmitCheck, getSessionRoot,
  hasForbiddenAction, isClockProbeRequest, isLoginOidcError, canLoadLoginChain, canNavigateLoginChain, isLpisChainTarget,
  isLpisLoginChain, locationHeaderValues, loginChainRoot, resolveLoginLocation, lpisEntry, lpisOrigin, requestClass, type SubmitBlockReason,
} from "./login-policy.js";

/** Texte des sichtbaren Login-Fensters; der Aufrufer liefert sie aus `texte.ts`. */
export interface LoginTexts {
  readonly title: string;
  readonly halted: string;
  readonly blocked: string;
  readonly idle: string;
  /** LB-ERK3-INT (OR-ERK3 §2 Bedingung 9): geladene OIDC-Fehlerantwort im sichtbaren Login-Fenster. */
  readonly oidcError: string;
  readonly ok: string;
  readonly failed: string;
}

export type InteractiveLoginResult =
  | { readonly kind: "LOGGED_IN"; readonly baseUrl: string; readonly since: number }
  | { readonly kind: "blocked-redirect" | "idle-timeout" | "closed-by-user" | "busy" | "oidc-error" | "session-root-failed" };

export interface BlockedCount {
  readonly target: ReturnType<typeof requestClass>;
  readonly method: string;
  readonly resourceType: string;
  readonly count: number;
}

export interface ElectronSessionOptions {
  readonly texts: LoginTexts;
  /**
   * Monotone Engine-Uhr in Sekunden (P-009): für `since` und, in Millisekunden umgerechnet, für die Klick-Erlaubnis
   * (`untilMonoMs` liegt auf derselben Uhr, D-198).
   */
  readonly now: () => number;
  readonly logger?: Logger;
  readonly parent?: BrowserWindow;
  /**
   * Gesperrter POST (oder andere Methode außer GET) in einem Kurs-Tab (OR-POST §2): laut an den Host
   * (`session.submit-blocked`). Nur Tab-Kennung und Grund, nie Adresse oder Formularfelder.
   */
  readonly onSubmitBlocked?: (event: { readonly webContentsId: number; readonly reason: SubmitBlockReason }) => void;

  /** Nur Tests: Partition statt `persist:wu`. */
  readonly session?: Session;
}

/**
 * Session der App. Als `SubmitPermitter` (D-198): Erlaubnis gültig bis `min(jetzt + submitPermitWindowMs, untilMonoMs)`
 * für genau einen POST dieses Tabs; je Tab höchstens eine offene Erlaubnis, eine zweite wird laut abgelehnt; jeder neue
 * Hauptrahmen-GET des Tabs widerruft sie.
 */
export interface ElectronSession extends SubmitPermitter {
  readonly port: SessionPort;
  openLogin(): Promise<InteractiveLoginResult>;
  blocked(): readonly BlockedCount[];
}

interface UploadData {
  readonly bytes?: Uint8Array;
  readonly file?: string;
  readonly blobUUID?: string;
}

interface RequestDetails {
  /** Request-ID; bleibt in Chromium über Weiterleitungen gleich (LB-ERK3-INT, OR-ERK3 §2). */
  readonly id?: number;
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly webContentsId?: number;
  readonly uploadData?: readonly UploadData[];
}

/** Formularinhalt nur auf Verbotsmuster prüfen (L2), nie speichern oder ausgeben; Dateien/Blobs → verdächtig. */
function bodyForbidden(uploadData: readonly UploadData[] | undefined): boolean {
  if (!uploadData) return false;
  let text = "";
  for (const part of uploadData) {
    if (part.file !== undefined || part.blobUUID !== undefined) return true;
    if (part.bytes) text += Array.from(part.bytes, (byte) => String.fromCharCode(byte)).join("");
  }
  return hasForbiddenAction(text);
}

interface GuardEvent {
  readonly url: string;
  readonly isMainFrame?: boolean;
  preventDefault(): void;
}

type Mode = "check" | "silent";
/** `stop`: Ergebnis steht fest, Anfrage abbrechen, ohne sie als gesperrt zu zählen (z. B. `check` vor dem Login-Host). */
type MainStep = (allowed: boolean, url: string) => "continue" | "cancel" | "stop";

const knownMethods = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"]);
const knownTypes = new Set([
  "mainFrame", "subFrame", "stylesheet", "script", "image", "font", "object", "xhr", "ping", "cspReport", "media", "webSocket", "other",
]);
const ok = <T,>(value: T): Result<T> => ({ ok: true, value });
const err = (code: "timeout" | "unavailable" | "busy", details: string): Result<never> => ({ ok: false, error: { code, details } });

export function createElectronSession(options: ElectronSessionOptions): ElectronSession {
  const browser = options.session ?? electronSession.fromPartition(appSession.partition);
  const log = (event: string, fields?: Readonly<Record<string, string | number | boolean | null>>) => {
    try {
      options.logger?.log(event, fields);
    } catch {
      // Ein werfender Logger darf die Session nicht stören.
    }
  };
  browser.setUserAgent(chromeUserAgent(browser.getUserAgent()));
  browser.setPermissionCheckHandler(() => false);
  browser.setPermissionRequestHandler((_contents: unknown, _permission: unknown, respond: (allow: boolean) => void) => respond(false));
  browser.on("will-download", (event: { preventDefault(): void }) => event.preventDefault());

  /** Login-Fenster (versteckt oder sichtbar): je WebContents-ID der Rückruf für Hauptschritte. */
  const loginSteps = new Map<number, MainStep>();
  /**
   * LB-ERK5-INT (OR-ERK5, D-234/D-239, dieselbe Regel wie die Erkundung): Auf `/kdcs/` entscheidet ausschließlich die
   * Login-Kette (`isLpisLoginChain`), nur im Hauptrahmen eines Login-Fensters, nur GET, solange dessen Login läuft. Sie
   * ersetzt die Rückleitung mit Request-ID (ERK3) und die einmalige Weiterleitung danach (ERK4). Gelandete Fenster
   * (Wurzel gebildet) lassen keinen weiteren Kettenschritt zu. Kurs-Tabs und Engine bleiben streng (Kurs-Zweig).
   */
  const landed = new Set<number>();
  const loginRunning = (id: number) => loginSteps.has(id) && !stopped.has(id) && !landed.has(id);
  const stopped = new Set<number>();
  const counts = new Map<string, BlockedCount>();
  const nowMs = () => options.now() * 1000;
  /** Offene Klick-Erlaubnis je Kurs-Tab (Ablauf auf `nowMs`) und Tabs, deren Erlaubnis schon verbraucht ist. */
  const permits = new Map<number, number>();
  const consumed = new Set<number>();

  function submitBlocked(webContentsId: number, reason: SubmitBlockReason): "block" {
    log("session.submit-blocked", { reason });
    try {
      options.onSubmitBlocked?.({ webContentsId, reason });
    } catch {
      // Der Empfänger darf den Filter nicht stören; gesperrt bleibt gesperrt.
    }
    return "block";
  }

  /** OR-POST §2: POST nur mit offener Erlaubnis genau dieses Tabs; die Erlaubnis wird beim ersten passenden POST verbraucht. */
  function submitVerdict(id: number, details: RequestDetails): "allow" | "block" {
    if (details.method !== "POST") return submitBlocked(id, "method");
    const check = courseSubmitCheck(details.url, details.resourceType);
    if (check !== "ok") return submitBlocked(id, check);
    if (bodyForbidden(details.uploadData)) return submitBlocked(id, "body");
    const until = permits.get(id);
    if (until === undefined) return submitBlocked(id, consumed.has(id) ? "consumed" : "no-permit");
    permits.delete(id);
    if (nowMs() > until) return submitBlocked(id, "expired");
    consumed.add(id);
    log("session.submit-allowed");
    return "allow";
  }

  function revokeSubmit(webContentsId: number): void {
    if (permits.delete(webContentsId)) log("session.permit-revoked");
  }

  function permitSubmit(webContentsId: number, untilMs: number): Result<void> {
    const now = nowMs();
    const open = permits.get(webContentsId);
    if (open !== undefined && now <= open) {
      log("session.permit-refused", { reason: "permit-open" });
      return err("busy", "permit-open");
    }
    if (!Number.isInteger(webContentsId) || !Number.isFinite(untilMs) || untilMs <= now) {
      log("session.permit-refused", { reason: "invalid" });
      return err("unavailable", "permit-invalid");
    }
    permits.set(webContentsId, Math.min(now + appSession.submitPermitWindowMs, untilMs));
    consumed.delete(webContentsId);
    return ok(undefined);
  }

  function count(details: RequestDetails): void {
    const method = knownMethods.has(details.method) ? details.method : "other";
    const resourceType = knownTypes.has(details.resourceType) ? details.resourceType : "other";
    const target = requestClass(details.url);
    const key = `${target}|${method}|${resourceType}`;
    const previous = counts.get(key);
    counts.set(key, { target, method, resourceType, count: Math.min((previous?.count ?? 0) + 1, 999) });
    log("session.request-blocked", { target, method, resourceType });
  }

  function decide(details: RequestDetails): "allow" | "block" | "stop" {
    const verdict = (allowed: boolean) => allowed ? "allow" as const : "block" as const;
    const id = details.webContentsId;
    // N14 (GP66 F2), LB-HOST1: ein beendetes, aber (noch) nicht nachweislich zerstörtes verstecktes Fenster lädt nichts
    // mehr, auch nicht nach den Kurs-Regeln.
    if (id !== undefined && retiredHidden.has(id)) return details.resourceType === "mainFrame" ? "stop" : "block";
    const step = id === undefined ? undefined : loginSteps.get(id);
    if (step && id !== undefined) {
      // N14 (GP66 F1), LB-HOST1: Grenzen des stillen Logins (Port-Frist, Erneuerungsfrist) synchron je Anfrage auf der
      // monotonen Engine-Uhr, vor jeder Freigabe, auch für Unterressourcen; ab der Grenze schließt das Fenster.
      if (hiddenLimits.get(id)?.() === true) return details.resourceType === "mainFrame" ? "stop" : "block";
      const mainFrame = details.resourceType === "mainFrame";
      const open = !(mainFrame && stopped.has(id));
      const chainTarget = isLpisChainTarget(details.url);
      const base = !chainTarget && open && resolveLoginLocation(details.url) !== undefined &&
        canLoadLoginRequest(details.url, details.method, details.resourceType);
      const viaChain = chainTarget && canLoadLoginChain(details.url, details.method, details.resourceType, loginRunning(id));
      const allowed = base || viaChain;
      if (!mainFrame) return verdict(allowed);
      const next = step(allowed, details.url);
      return next === "stop" ? "stop" : verdict(allowed && next === "continue");
    }
    if (id === undefined) return verdict(isClockProbeRequest(details.url, details.method));
    if (details.method !== "GET") return submitVerdict(id, details);
    // D-198: Ein neuer Hauptrahmen-GET ist ein neuer Versuch; eine noch offene Erlaubnis gilt nicht für ihn.
    if (details.resourceType === "mainFrame") revokeSubmit(id);
    return verdict(canLoadCourseRequest(details.url, details.method, details.resourceType));
  }

  // LB-ERK5-INT (D-236 G1, wie die Erkundung): der einzige `onHeadersReceived`-Listener dieser Session. Eine
  // Hauptrahmen-Weiterleitung eines Login-Fensters auf `/kdcs/` braucht genau einen Location-Header in sauberer Rohform;
  // sonst wird die Antwort abgebrochen (der Guard sähe nur die normalisierte Adresse). Laut über den Login-Schritt.
  browser.webRequest.onHeadersReceived((details: {
    url: string; method: string; resourceType: string; webContentsId?: number; statusCode: number;
    responseHeaders?: Record<string, string[]>;
  }, decide: (result: { cancel?: boolean }) => void) => {
    let cancel = false;
    try {
      const id = details.webContentsId;
      const step = id === undefined ? undefined : loginSteps.get(id);
      if (step && details.resourceType === "mainFrame" && details.statusCode >= 300 && details.statusCode < 400) {
        const locations = locationHeaderValues(details.responseHeaders);
        const target = locations.map((value) => URL.parse(value, details.url)?.href)
          .find((value) => value !== undefined && isLpisChainTarget(value));
        cancel = target !== undefined && (locations.length !== 1 || resolveLoginLocation(locations[0] ?? "", details.url) === undefined);
        if (cancel && target !== undefined) {
          count({ url: target, method: details.method, resourceType: details.resourceType, webContentsId: id });
          step(false, target);
        }
      }
    } catch {
      // Unlesbare Header geben nichts frei: der Folge-GET läuft ohnehin durch `decide`.
    }
    decide(cancel ? { cancel: true } : {});
  });

  browser.webRequest.onBeforeRequest((details: RequestDetails, respond: (result: { cancel: boolean }) => void) => {
    let verdict: "allow" | "block" | "stop" = "block";
    try {
      verdict = decide(details);
    } catch {
      verdict = "block";
    }
    if (verdict === "block") {
      try {
        count(details);
      } catch {
        // Auch eine unlesbare Anfrage bleibt gesperrt; die Zählung darf den Filter nicht stören.
      }
    }
    respond({ cancel: verdict !== "allow" });
  });

  function guardNavigation(contents: WebContents, onBlocked: () => void): void {
    const guard = (event: GuardEvent) => {
      const mainFrame = event.isMainFrame === true;
      // LB-ERK5-INT (D-236): Für /kdcs/ entscheidet ausschließlich die Login-Kette (GET prüft der Filter).
      const allowed = isLpisChainTarget(event.url)
        ? canNavigateLoginChain(event.url, mainFrame, loginRunning(contents.id))
        : resolveLoginLocation(event.url) !== undefined && canNavigateLogin(event.url, mainFrame);
      if (!allowed || (mainFrame && stopped.has(contents.id))) {
        event.preventDefault();
        if (mainFrame) onBlocked();
      }
    };
    contents.on("will-frame-navigate", guard);
    contents.on("will-redirect", guard);
    contents.setWindowOpenHandler(() => {
      onBlocked();
      return { action: "deny" };
    });
  }

  let hiddenBusy = false;
  /** GP66 F1 (wie N14 5701f43): Grenzprüfung je verstecktem Fenster (true = Grenze erreicht, Fenster wird geschlossen). */
  const hiddenLimits = new Map<number, () => boolean>();
  /** GP66 F2 (wie N14 5701f43): beendete versteckte Fenster bis zum Ereignis `closed`; der Netzfilter sperrt sie vollständig. */
  const retiredHidden = new Set<number>();

  /**
   * LB-HOST1 (D-294/D-297): `run` trägt die Port-Frist des stillen Logins (jede Art, auch `fire-deadline`; bei einer Lease
   * höchstens deren Ende, siehe SessionManager). Sie ist hier die harte Grenze des Fensters (in N14: `min(hardEnd, notAfter)`).
   */
  function navigateHidden(
    mode: Mode, renewal?: { deadline: Deadline; clock: Pick<Clock, "now"> }, signal?: AbortSignal,
    run?: { clock: Pick<Clock, "now">; notAfter: Deadline },
  ): Promise<Result<SessionStatus>> {
    const pastRenewal = () => renewal !== undefined && renewal.clock.now() >= renewal.deadline.at;
    // N14 (GP66 F1): Port-Frist (auch `fire-deadline`) auf derselben Uhr wie im Manager; eine werfende Uhr gilt als
    // „Grenze erreicht“ (sicher: nichts mehr laden).
    const limitAt = run === undefined ? Number.POSITIVE_INFINITY : run.notAfter.at;
    const pastLimit = (): boolean => {
      if (run === undefined) return false;
      try {
        return run.clock.now() >= limitAt;
      } catch {
        return true;
      }
    };
    const expiredResult = (): Result<SessionStatus> => (pastRenewal() ? err("timeout", "early-renewal-deadline") : err("timeout", "hard-end"));
    const expiredReason = (): string => (pastRenewal() ? "early-renewal-deadline" : "hard-end");
    const expired = (): boolean => {
      try {
        return pastRenewal() || pastLimit();
      } catch {
        return true;
      }
    };
    const timeout = () => err("timeout", "early-renewal-deadline");
    // LB-34-AUDIT-N3 (OR-SESSION §3.2): eine schon abgebrochene Lease öffnet kein Fenster und sendet nichts (L3).
    if (signal?.aborted === true) return Promise.resolve(err("timeout", "login-aborted"));
    if (hiddenBusy) return Promise.resolve(err("busy", "session-busy"));
    hiddenBusy = true;
    return new Promise<Result<SessionStatus>>((resolve) => {
      const window = new BrowserWindow({
        show: false, width: 900, height: 720,
        webPreferences: { session: browser, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const contents = window.webContents;
      const id = contents.id;
      const notLoggedIn: SessionStatus = { kind: mode === "check" ? "LOGGED_OUT" : "INTERACTIVE_REQUIRED" };
      let steps = 0;
      let done = false;
      let released = false;
      let pending: Result<SessionStatus> = err("unavailable", "window-closed");
      /** GP66 F2: Sperre erst nach nachgewiesener Zerstörung frei; dann erst endet der Port. */
      const release = () => {
        if (released) return;
        released = true;
        hiddenBusy = false;
        hiddenLimits.delete(id);
        resolve(pending);
      };
      const tryDestroy = (): boolean => {
        if (released) return true;
        let destroyed = false;
        try {
          if (!window.isDestroyed()) window.destroy();
          // GP68 G1: auch nach einem Aufruf ohne Wurf nur mit Nachweis freigeben (wie 096da88).
          destroyed = window.isDestroyed();
        } catch {
          destroyed = false;
        }
        if (!destroyed) {
          log("session.hidden-destroy-failed", { mode });
          return false;
        }
        release();
        return true;
      };
      let settle: ReturnType<typeof setTimeout> | undefined;
      // OR-SESSION §3.2: Abbruch der Lease schließt das Fenster sofort; `finish` räumt den Listener in jedem Fall
      // (Muster `finally` aus cdp-operation), spätere Ereignisse treffen auf `done` und ändern nichts mehr.
      const onAbort = () => finish(err("timeout", "login-aborted"), "aborted");
      const finish = (result: Result<SessionStatus>, reason: string) => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(settle);
        clearTimeout(total);
        loginSteps.delete(id);
        landed.delete(id);
        stopped.delete(id);
        retiredHidden.add(id);
        pending = result;
        log("session.hidden-result", { mode, reason, steps, status: result.ok ? result.value.kind : result.error.code });
        // GP66 F2: Wirft das Zerstören, bleiben `hiddenBusy` und die Port-Promise offen (kein Nachweis, kein zweiter
        // Port); das Ereignis `closed` bestätigt es später.
        tryDestroy();
      };
      // LB-HOST1: das Fenster endet spätestens an der Port-Frist (gleiche monotone Uhr), nie nach dem Lease-Ende.
      const hardMs = run === undefined ? Number.POSITIVE_INFINITY : Math.max(0, (limitAt - run.clock.now()) * 1000);
      const budget = Math.min(hardMs, renewal === undefined ? appSession.hiddenTimeoutMs
        : Math.min(appSession.hiddenTimeoutMs, Math.max(0, (renewal.deadline.at - renewal.clock.now()) * 1000)));
      const total = setTimeout(() => finish(pastRenewal() ? timeout() : pastLimit() ? err("timeout", "hard-end") : err("timeout", "hidden-timeout"), "timeout"), budget);
      // GP23 G2: auch ein vorzeitig geschlossenes verstecktes Fenster räumt sofort auf (Zähler, Bestätigungen, Sperren,
      // `hiddenBusy`); `finish` ist idempotent, das reguläre Zerstören nach `finish` ändert nichts mehr.
      window.on("closed", () => {
        retiredHidden.delete(id);
        if (!done) finish(err("unavailable", "window-closed"), "window-closed");
        // Das Fenster ist nachweislich weg (auch nach einem zuvor fehlgeschlagenen Zerstören).
        release();
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      hiddenLimits.set(id, () => {
        if (done) return true;
        if (!expired()) return false;
        finish(expiredResult(), expiredReason());
        return true;
      });
      loginSteps.set(id, (allowed, url) => {
        clearTimeout(settle);
        if (done) return "stop";
        if (expired()) {
          finish(expiredResult(), expiredReason());
          return "stop";
        }
        if (!allowed) {
          // L5: gesperrte Weiterleitung im versteckten Fenster → laut, kein weiterer Schritt.
          stopped.add(id);
          finish(err("unavailable", "blocked-redirect"), "blocked-redirect");
          return "cancel";
        }
        if (mode === "check" && URL.parse(url)?.origin !== lpisOrigin) {
          // `check` fragt nur LPIS: eine Weiterleitung zum Login heißt „abgemeldet“, ohne den Login-Host zu laden.
          finish(ok(notLoggedIn), "login-redirect");
          return "stop";
        }
        steps += 1;
        if (steps > appSession.maxSteps) {
          finish(err("unavailable", "step-limit"), "step-limit");
          return "stop";
        }
        return "continue";
      });
      guardNavigation(contents, () => {
        stopped.add(id);
        finish(err("unavailable", "blocked-redirect"), "blocked-redirect");
      });
      contents.on("did-navigate", (_event: unknown, url: string, status: number) => {
        if (done) return;
        if (expired()) {
          finish(expiredResult(), expiredReason());
          return;
        }
        const root = status === 200 && loginRunning(id) ? loginChainRoot(url) : undefined;
        if (root) landed.add(id);
        // OR-ERK5 Landung: die gebildete Wurzel muss streng gültig sein, sonst laut `session-root-failed`.
        if (root && getSessionRoot(root) === undefined) finish(err("unavailable", "session-root-failed"), "session-root-failed");
        else if (root) finish(ok({ kind: "LOGGED_IN", baseUrl: root, since: options.now() }), "landing");
      });
      contents.on("did-stop-loading", () => {
        // GP41 G1: nach `finish` (Abbruch, Ergebnis) kein neuer Timer mehr.
        if (done) return;
        clearTimeout(settle);
        // Keine Weiterleitung mehr: Die Seite wartet auf eine Eingabe (Login) → nicht angemeldet.
        settle = setTimeout(() => {
          if (expired()) finish(expiredResult(), expiredReason());
          else finish(ok(notLoggedIn), "settled");
        }, appSession.hiddenSettleMs);
      });
      contents.on("did-fail-load", (_event: unknown, code: number, _description: string, _url: string, mainFrame: boolean) => {
        // -3 = ERR_ABORTED: eigene Sperre oder Abbruch; das Ergebnis steht dann schon fest.
        if (mainFrame && code !== -3) finish(err("unavailable", "load-failed"), "load-failed");
      });
      contents.on("render-process-gone", () => finish(err("unavailable", "crashed"), "crashed"));
      // GP66 F1: unmittelbar vor dem ersten Laden dieselbe Grenzprüfung (kein Request ab der Grenze).
      if (expired()) {
        finish(expiredResult(), expiredReason());
        return;
      }
      void contents.loadURL(lpisEntry).catch(() => undefined);
    });
  }

  let interactive: Promise<InteractiveLoginResult> | undefined;
  let interactiveWindow: BrowserWindow | undefined;

  function openLogin(): Promise<InteractiveLoginResult> {
    if (hiddenBusy) {
      // LB-HOST1-F2V (GP75 F2-Rest, D-311, D-289): Solange das versteckte Fenster tatsächlich besteht (auch nach dem
      // Lease-Ende, wenn destroy scheiterte und `closed` ausbleibt), öffnet sich kein sichtbares Fenster in derselben
      // Partition. Laut über den Host (`busy` → Hinweis). Die Sperre hängt am Fenster, nicht am Manager-Zustand.
      options.logger?.log("session.open-login-refused", { reason: "hidden-login-open" });
      return Promise.resolve({ kind: "busy" });
    }
    if (interactive) {
      interactiveWindow?.focus();
      return interactive;
    }
    const { texts } = options;
    interactive = new Promise<InteractiveLoginResult>((resolve) => {
      const login = new BrowserWindow({
        ...(options.parent ? { parent: options.parent, modal: true } : {}),
        width: 900, height: 720, title: texts.title,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      interactiveWindow = login;
      login.removeMenu();
      login.on("page-title-updated", (event: { preventDefault(): void }) => event.preventDefault());
      const view = new WebContentsView({
        webPreferences: { session: browser, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const contents = view.webContents;
      const id = contents.id;
      login.contentView.addChildView(view);
      const resize = () => {
        const [width, height] = login.getContentSize();
        view.setBounds({ x: 0, y: 0, width: width ?? 0, height: height ?? 0 });
      };
      login.on("resize", resize);
      resize();

      let halt: "blocked-redirect" | "idle-timeout" | "oidc-error" | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let root: string | undefined;
      let rootFailed = false;
      /** GP23 G1: eine erkannte OIDC-Fehlerantwort bleibt das Ergebnis; der Ruhewecker überschreibt sie nicht. */
      let oidcError = false;
      const messages = { "blocked-redirect": texts.blocked, "idle-timeout": texts.idle, "oidc-error": texts.oidcError } as const;
      const warn = (kind: "blocked-redirect" | "idle-timeout" | "oidc-error") => {
        if (halt === "blocked-redirect" || halt === kind || login.isDestroyed()) return;
        halt = kind;
        if (kind === "blocked-redirect") stopped.add(id);
        log("session.login-halted", { reason: kind });
        login.setTitle(`${texts.title} · ${texts.halted}`);
        // Laut (L5), nie mit Adresse; kein automatisches Schließen.
        void dialog.showMessageBox(login, {
          type: "warning", title: texts.halted, message: messages[kind], buttons: [texts.ok],
        }).catch(() => undefined);
      };
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => warn("idle-timeout"), appSession.loginIdleMs);
      };
      loginSteps.set(id, (allowed) => {
        if (!allowed) {
          warn("blocked-redirect");
          return "cancel";
        }
        if (halt === "idle-timeout") halt = undefined;
        armIdle();
        return "continue";
      });
      armIdle();
      guardNavigation(contents, () => warn("blocked-redirect"));
      contents.on("did-navigate", (_event: unknown, url: string, status: number) => {
        const host = URL.parse(url)?.hostname;
        if (host && (isLpisChainTarget(url) ? isLpisLoginChain(url) : canNavigateLogin(url, true)) && !halt) {
          login.setTitle(`${texts.title} · 🔒 ${host}`);
        }
        root = status === 200 && loginRunning(id) ? loginChainRoot(url) : undefined;
        if (root) landed.add(id);
        if (root && getSessionRoot(root) === undefined) {
          // OR-ERK3 §2 Landung: Wurzel der Rückleitung taugt nicht → laut, kein LOGGED_IN.
          root = undefined;
          rootFailed = true;
          login.close();
          return;
        }
        if (root) {
          login.close();
          return;
        }
        // OR-ERK3 §2 Bedingung 9: geladene OIDC-Fehlerantwort → lauter Hinweis, Ergebnis `oidc-error`; nie die Adresse.
        if (status === 200 && !stopped.has(id) && isLoginOidcError(url)) {
          oidcError = true;
          warn("oidc-error");
        }
      });
      login.on("closed", () => {
        clearTimeout(idleTimer);
        const blocked = stopped.has(id);
        loginSteps.delete(id);
        landed.delete(id);
        stopped.delete(id);
        interactive = undefined;
        interactiveWindow = undefined;
        if (!contents.isDestroyed()) contents.close();
        const result: InteractiveLoginResult = blocked
          ? { kind: "blocked-redirect" }
          : rootFailed ? { kind: "session-root-failed" }
          : root ? { kind: "LOGGED_IN", baseUrl: root, since: options.now() }
          : oidcError ? { kind: "oidc-error" } : { kind: halt ?? "closed-by-user" };
        log("session.login-result", { result: result.kind });
        resolve(result);
      });
      void contents.loadURL(lpisEntry).catch(() => {
        if (!login.isDestroyed()) login.setTitle(texts.failed);
      });
    });
    return interactive;
  }

  return {
    port: {
      check: () => navigateHidden("check"),
      // LB-INT10 (OR-GP18 §2, Port `silentLogin(notAfter, clock)`): unmittelbar vor dem tatsächlichen Login-Start gegen
      // die übergebene monotone Engine-Uhr prüfen; ab `notAfter` öffnet kein Fenster und es gibt keine Anfrage.
      silentLogin: (notAfter, clock, signal) => clock.now() >= notAfter.at
        ? Promise.resolve(err("timeout", `too-late:${notAfter.reason}`))
        : navigateHidden("silent", notAfter.reason === "session-renewal" ? { deadline: notAfter, clock } : undefined, signal,
          { clock, notAfter }),
    },
    permitSubmit,
    revokeSubmit,
    openLogin,
    blocked: () => [...counts.values()],
  };
}
