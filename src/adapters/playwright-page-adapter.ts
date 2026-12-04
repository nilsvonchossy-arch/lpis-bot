import { randomUUID } from "node:crypto";
import type { Dialog, Page } from "@playwright/test";
import { engineConfig } from "../core/config.js";
import { checkClick } from "../core/lpis/click-guard.js";
import type { ClickMode } from "../core/lpis/click-signatures.js";
import { courseClickScript, courseScanScript, snapshotFromScan, type ClickOutcome, type CourseScan } from "../core/lpis/course-page.js";
import type { ClickTarget, PageSnapshot } from "../core/lpis/model.js";
import { leftSession, sessionBaseOf } from "../core/lpis/session-path.js";
import type { Logger, NavigationAdmission, PageAdapter, PortError, Result } from "../core/ports.js";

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

  constructor(private readonly page: Page, private readonly logger?: Logger, private readonly mode: ClickMode = "live") {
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

  loadAndScan(url: string, admit?: NavigationAdmission): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      // D-128: Zulassung (Frist, Bremse, Budget) und Buchung unmittelbar vor goto, nach jeder Wartezeit davor.
      const admitted = admit?.();
      if (admitted && !admitted.ok) {
        return { ok: false, error: admitted.error };
      }
      admitted?.value.start();
      this.base = sessionBaseOf(url);
      this.ownNavigations += 1;
      await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: engineConfig.navTimeout * 1000 });
      return this.read();
    });
  }

  scan(): Promise<Result<PageSnapshot>> {
    return this.exclusive(() => this.read());
  }

  clickAndWait(target: ClickTarget, admit?: NavigationAdmission): Promise<Result<PageSnapshot>> {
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
      const admitted = admit?.();
      if (admitted && !admitted.ok) {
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
        admitted?.value.start();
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
      admitted?.value.start();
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
  private async read(): Promise<Result<PageSnapshot>> {
    // Ausgeloggt, wenn das Dokument nicht mehr zur erwarteten Session gehört (Login-Kette, neue Session).
    if (leftSession(this.page.url(), this.base)) {
      this.current = { kind: "LOGGED_OUT" };
      this.currentToken = null;
      return { ok: true, value: this.current };
    }
    const candidate = `pz-${this.nextId}-${randomUUID()}`;
    const { token, scan }: { token: string; scan: CourseScan } = await this.page.evaluate(courseScanScript(candidate));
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
