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
  hasForbiddenAction, isClockProbeRequest, isLoginOidcError, isLpisReturnPath, isReturnRedirectSource, loginLandingRoot,
  canLoadPostReturn, canNavigatePostReturn, isLpisPostReturnRedirect, postReturnRoot, lpisEntry, lpisOrigin, requestClass, type SubmitBlockReason,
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
   * LB-ERK3-INT (OR-ERK3 §2, dieselbe Regel wie die Erkundung): je Login-Fenster die zugelassenen Rückleitungen auf
   * `/kdcs/` (höchstens zwei) und die belegten Weiterleitungen von bach-id je Request-ID (einmal verbraucht).
   */
  /**
   * LB-ERK4-INT (OR-ERK4 §1, dieselbe Regel wie die Erkundung): `counted` – Request-ID der gezählten Rückleitung → deren
   * Adresse (Bedingung 1); `followups` – belegte LPIS-Weiterleitung derselben Anfrage (Ziel, Rückleitung), einmal
   * verbraucht; `followupCount` höchstens eine je Login-Fenster; `followed` – Ziel für die Landung.
   */
  interface ReturnState {
    count: number;
    armed: Map<number, string>;
    counted: Map<number, string>;
    followups: Map<number, { target: string; returnUrl: string }>;
    followupCount: number;
    followed?: string;
  }
  const loginReturns = new Map<number, ReturnState>();
  const returnState = (id: number) => {
    let state = loginReturns.get(id);
    if (!state) loginReturns.set(id, state = { count: 0, armed: new Map(), counted: new Map(), followups: new Map(), followupCount: 0 });
    return state;
  };
  /** Belegte Weiterleitung nach der Rückleitung auf genau `url` (Guard), solange noch keine zugelassen wurde. */
  const armedFollowup = (id: number, url: string) => {
    const state = loginReturns.get(id);
    if (!state || state.followupCount >= appSession.maxFollowups) return undefined;
    return [...state.followups.values()].find(({ target }) => target === url);
  };
  /** Landung: Session-Pfad bzw. Rückleitung wie bisher; sonst Ziel der zugelassenen Weiterleitung → `/kdcs/S1/S2/`. */
  const landingRoot = (id: number, url: string) => loginLandingRoot(url) ??
    (loginReturns.get(id)?.followed === url ? postReturnRoot(url) : undefined);
  const armedTarget = (id: number, url: string) => {
    const state = loginReturns.get(id);
    return state !== undefined && state.count < appSession.maxReturns && [...state.armed.values()].includes(url);
  };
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
    const step = id === undefined ? undefined : loginSteps.get(id);
    if (step && id !== undefined) {
      const mainFrame = details.resourceType === "mainFrame";
      const open = !(mainFrame && stopped.has(id));
      const base = open && canLoadLoginRequest(details.url, details.method, details.resourceType);
      // OR-ERK3 §2 (LB-ERK3-N2): Rückleitung nur als dieselbe Anfrage, deren Weiterleitung von bach-id genau auf diese
      // Adresse belegt ist, als GET-Hauptrahmen, höchstens zweimal; die Bestätigung wird hier verbraucht.
      const state = mainFrame ? returnState(id) : undefined;
      const armed = state && details.id !== undefined ? state.armed.get(details.id) : undefined;
      const followup = state && details.id !== undefined ? state.followups.get(details.id) : undefined;
      if (state && details.id !== undefined) {
        state.armed.delete(details.id);
        state.followups.delete(details.id);
      }
      const viaReturn = !base && open && state !== undefined && armed === details.url && state.count < appSession.maxReturns &&
        canLoadLoginRequest(details.url, details.method, details.resourceType, true);
      if (viaReturn && state) {
        state.count += 1;
        if (details.id !== undefined) state.counted.set(details.id, details.url);
      }
      // OR-ERK4 §1 Bedingungen 1, 6–8: dieselbe Anfrage mit belegtem Ziel, GET-Hauptrahmen, einmal je Login-Fenster.
      const viaFollowup = !base && !viaReturn && open && state !== undefined && followup !== undefined &&
        followup.target === details.url && state.followupCount < appSession.maxFollowups &&
        canLoadPostReturn(followup.returnUrl, details.url, details.method, details.resourceType);
      if (viaFollowup && state) {
        state.followupCount += 1;
        state.followed = details.url;
      }
      const allowed = base || viaReturn || viaFollowup;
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

  // LB-ERK3-INT (PR-39 H2): der einzige `onBeforeRedirect`-Listener dieser Session. Belegt Ursprung bach-id, Ziel nach
  // `isLpisReturnPath` und Request-ID eines Hauptrahmens eines Login-Fensters; sonst wird die Bestätigung gelöscht.
  browser.webRequest.onBeforeRedirect((details: { id: number; url: string; redirectURL: string; resourceType: string; webContentsId?: number }) => {
    try {
      const id = details.webContentsId;
      if (id === undefined || !loginSteps.has(id) || details.resourceType !== "mainFrame") return;
      const state = returnState(id);
      if (isReturnRedirectSource(details.url) && isLpisReturnPath(details.redirectURL) !== undefined) {
        state.armed.set(details.id, details.redirectURL);
      } else {
        state.armed.delete(details.id);
      }
      // OR-ERK4 §1 Bedingung 1: Server-Weiterleitung genau der gezählten Rückleitung, von deren Adresse, einmal.
      const returnUrl = state.counted.get(details.id);
      state.counted.delete(details.id);
      if (returnUrl !== undefined && details.url === returnUrl && isLpisPostReturnRedirect(returnUrl, details.redirectURL) !== undefined) {
        state.followups.set(details.id, { target: details.redirectURL, returnUrl });
      } else {
        state.followups.delete(details.id);
      }
    } catch {
      // Eine unlesbare Weiterleitung bestätigt nichts (fail closed).
    }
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
    const guard = (redirect: boolean) => (event: GuardEvent) => {
      const mainFrame = event.isMainFrame === true;
      // OR-ERK3 §2: eine Rückleitung nur als belegte Weiterleitung (`will-redirect`) im Hauptrahmen.
      const viaReturn = redirect && mainFrame && canNavigateLogin(event.url, true, armedTarget(contents.id, event.url));
      // OR-ERK4 §1: Weiterleitung nach der Rückleitung nur als belegter Server-Redirect im Hauptrahmen.
      const followup = redirect ? armedFollowup(contents.id, event.url) : undefined;
      const viaFollowup = followup !== undefined && canNavigatePostReturn(followup.returnUrl, event.url, mainFrame);
      if ((!canNavigateLogin(event.url, mainFrame) && !viaReturn && !viaFollowup) || (mainFrame && stopped.has(contents.id))) {
        event.preventDefault();
        if (mainFrame) onBlocked();
      }
    };
    contents.on("will-frame-navigate", guard(false));
    contents.on("will-redirect", guard(true));
    contents.setWindowOpenHandler(() => {
      onBlocked();
      return { action: "deny" };
    });
  }

  let hiddenBusy = false;

  function navigateHidden(mode: Mode, renewal?: { deadline: Deadline; clock: Pick<Clock, "now"> }): Promise<Result<SessionStatus>> {
    const pastRenewal = () => renewal !== undefined && renewal.clock.now() >= renewal.deadline.at;
    const timeout = () => err("timeout", "early-renewal-deadline");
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
      let settle: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: Result<SessionStatus>, reason: string) => {
        if (done) return;
        done = true;
        clearTimeout(settle);
        clearTimeout(total);
        loginSteps.delete(id);
        loginReturns.delete(id);
        stopped.delete(id);
        hiddenBusy = false;
        log("session.hidden-result", { mode, reason, steps, status: result.ok ? result.value.kind : result.error.code });
        if (!window.isDestroyed()) window.destroy();
        resolve(result);
      };
      const budget = renewal === undefined ? appSession.hiddenTimeoutMs
        : Math.min(appSession.hiddenTimeoutMs, Math.max(0, (renewal.deadline.at - renewal.clock.now()) * 1000));
      const total = setTimeout(() => finish(pastRenewal() ? timeout() : err("timeout", "hidden-timeout"), "timeout"), budget);
      // GP23 G2: auch ein vorzeitig geschlossenes verstecktes Fenster räumt sofort auf (Zähler, Bestätigungen, Sperren,
      // `hiddenBusy`); `finish` ist idempotent, das reguläre Zerstören nach `finish` ändert nichts mehr.
      window.on("closed", () => finish(err("unavailable", "window-closed"), "window-closed"));
      loginSteps.set(id, (allowed, url) => {
        clearTimeout(settle);
        if (done) return "stop";
        if (pastRenewal()) {
          finish(timeout(), "early-renewal-deadline");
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
        if (pastRenewal()) {
          finish(timeout(), "early-renewal-deadline");
          return;
        }
        const root = status === 200 ? landingRoot(id, url) : undefined;
        // OR-ERK3 §2 Landung: die Wurzel einer Rückleitung muss streng gültig sein, sonst laut `session-root-failed`.
        if (root && getSessionRoot(root) === undefined) finish(err("unavailable", "session-root-failed"), "session-root-failed");
        else if (root) finish(ok({ kind: "LOGGED_IN", baseUrl: root, since: options.now() }), "landing");
      });
      contents.on("did-stop-loading", () => {
        clearTimeout(settle);
        // Keine Weiterleitung mehr: Die Seite wartet auf eine Eingabe (Login) → nicht angemeldet.
        settle = setTimeout(() => {
          if (pastRenewal()) finish(timeout(), "early-renewal-deadline");
          else finish(ok(notLoggedIn), "settled");
        }, appSession.hiddenSettleMs);
      });
      contents.on("did-fail-load", (_event: unknown, code: number, _description: string, _url: string, mainFrame: boolean) => {
        // -3 = ERR_ABORTED: eigene Sperre oder Abbruch; das Ergebnis steht dann schon fest.
        if (mainFrame && code !== -3) finish(err("unavailable", "load-failed"), "load-failed");
      });
      contents.on("render-process-gone", () => finish(err("unavailable", "crashed"), "crashed"));
      if (pastRenewal()) {
        finish(timeout(), "early-renewal-deadline");
        return;
      }
      void contents.loadURL(lpisEntry).catch(() => undefined);
    });
  }

  let interactive: Promise<InteractiveLoginResult> | undefined;
  let interactiveWindow: BrowserWindow | undefined;

  function openLogin(): Promise<InteractiveLoginResult> {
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
        if (host && canNavigateLogin(url, true) && !halt) login.setTitle(`${texts.title} · 🔒 ${host}`);
        root = status === 200 && !stopped.has(id) ? landingRoot(id, url) : undefined;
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
        loginReturns.delete(id);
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
      silentLogin: (notAfter, clock) => clock.now() >= notAfter.at
        ? Promise.resolve(err("timeout", `too-late:${notAfter.reason}`))
        : navigateHidden("silent", notAfter.reason === "session-renewal" ? { deadline: notAfter, clock } : undefined),
    },
    permitSubmit,
    revokeSubmit,
    openLogin,
    blocked: () => [...counts.values()],
  };
}
