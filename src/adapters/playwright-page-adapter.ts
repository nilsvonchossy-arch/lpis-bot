import { randomUUID } from "node:crypto";
import type { Dialog, Page } from "@playwright/test";
import { engineConfig } from "../core/config.js";
import { checkClick } from "../core/lpis/click-guard.js";
import { courseClickScript, courseScanScript, type ClickOutcome, type CourseScan } from "../core/lpis/course-page.js";
import type { ClickTarget, PageSnapshot } from "../core/lpis/model.js";
import { leftSession, sessionBaseOf } from "../core/lpis/session-path.js";
import type { PageAdapter, PortError, Result } from "../core/ports.js";

/**
 * PageAdapter für Tests mit Playwright-Chromium (04 §2). Ein Tab, höchstens ein Aufruf zugleich (`busy`),
 * Klick nur nach `checkClick` auf dem aktuellen Dokument (L1/L2). Dialoge werden abgelehnt und gemeldet (L5).
 */
export class PlaywrightPageAdapter implements PageAdapter {
  private busy = false;
  private nextId = 1;
  private current: PageSnapshot | null = null;
  /** Token des Dokuments, zu dem `current` gehört (B2). */
  private currentToken: string | null = null;
  private lastClicked: number | null = null;
  /** Session-Pfad, zu dem das aktuelle Dokument gehören muss (LB-15: Ablauf und Fremd-Login erkennen). */
  private base: string | null = null;
  readonly dialogs: string[] = [];

  constructor(private readonly page: Page) {
    page.on("dialog", (dialog: Dialog) => {
      this.dialogs.push(dialog.message());
      void dialog.dismiss().catch(() => undefined);
    });
  }

  loadAndScan(url: string): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      this.base = sessionBaseOf(url);
      await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: engineConfig.navTimeout * 1000 });
      return this.read();
    });
  }

  scan(): Promise<Result<PageSnapshot>> {
    return this.exclusive(() => this.read());
  }

  clickAndWait(target: ClickTarget): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      const allowed = checkClick(this.current, this.lastClicked, target);
      if (!allowed.ok) {
        return allowed;
      }
      const token = this.currentToken;
      if (token === null) {
        return { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } };
      }
      this.lastClicked = target.snapshotId;
      const navigation = this.page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: engineConfig.navTimeout * 1000 });
      const outcome: ClickOutcome = await this.page.evaluate(courseClickScript(target.lv, target.action, token, allowed.value.button));
      if (outcome !== "clicked") {
        navigation.catch(() => undefined);
        // Das Dokument hat sich seit dem Scan geändert (eigenständige Navigation): Snapshot entwerten (B2, L1).
        if (outcome === "stale-snapshot") {
          this.current = null;
          this.currentToken = null;
        }
        const details = outcome === "stale-snapshot" ? "stale-snapshot" : outcome === "changed" ? "button-changed" : "click-refused-in-page";
        return { ok: false, error: { code: "invalid-state", details } };
      }
      await navigation;
      return this.read();
    });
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
    const snapshot: PageSnapshot = scan.kind === "GROUPS" ? { ...scan, snapshotId: id } : scan;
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
      return await run();
    } catch (error) {
      const timeout = error instanceof Error && error.name === "TimeoutError";
      const failure: PortError = { code: timeout ? "timeout" : "io", details: error instanceof Error ? error.message : String(error) };
      return { ok: false, error: failure };
    } finally {
      this.busy = false;
    }
  }
}
