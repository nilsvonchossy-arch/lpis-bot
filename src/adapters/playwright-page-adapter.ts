import type { Dialog, Page } from "@playwright/test";
import { engineConfig } from "../core/config.js";
import { checkClick } from "../core/lpis/click-guard.js";
import { courseClickScript, courseScanScript, type CourseScan } from "../core/lpis/course-page.js";
import type { ClickTarget, PageSnapshot } from "../core/lpis/model.js";
import type { PageAdapter, PortError, Result } from "../core/ports.js";

/**
 * PageAdapter für Tests mit Playwright-Chromium (04 §2). Ein Tab, höchstens ein Aufruf zugleich (`busy`),
 * Klick nur nach `checkClick` auf dem aktuellen Dokument (L1/L2). Dialoge werden abgelehnt und gemeldet (L5).
 */
export class PlaywrightPageAdapter implements PageAdapter {
  private busy = false;
  private nextId = 1;
  private current: PageSnapshot | null = null;
  private lastClicked: number | null = null;
  readonly dialogs: string[] = [];

  constructor(
    private readonly page: Page,
    private readonly isLoggedOut: (url: string) => boolean = (url) => !url.includes("/kdcs/"),
  ) {
    page.on("dialog", (dialog: Dialog) => {
      this.dialogs.push(dialog.message());
      void dialog.dismiss().catch(() => undefined);
    });
  }

  loadAndScan(url: string): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: engineConfig.navTimeout * 1000 });
      return this.read(true);
    });
  }

  scan(): Promise<Result<PageSnapshot>> {
    return this.exclusive(() => this.read(false));
  }

  clickAndWait(target: ClickTarget): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      const allowed = checkClick(this.current, this.lastClicked, target);
      if (!allowed.ok) {
        return allowed;
      }
      this.lastClicked = target.snapshotId;
      const navigation = this.page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: engineConfig.navTimeout * 1000 });
      const clicked: boolean = await this.page.evaluate(courseClickScript(target.lv, target.action));
      if (!clicked) {
        navigation.catch(() => undefined);
        return { ok: false, error: { code: "invalid-state", details: "click-refused-in-page" } };
      }
      await navigation;
      return this.read(true);
    });
  }

  private async read(newDocument: boolean): Promise<Result<PageSnapshot>> {
    const id = newDocument ? this.nextId++ : this.current?.kind === "GROUPS" ? this.current.snapshotId : this.nextId++;
    if (this.isLoggedOut(this.page.url())) {
      this.current = { kind: "LOGGED_OUT" };
      return { ok: true, value: this.current };
    }
    const scan: CourseScan = await this.page.evaluate(courseScanScript());
    const snapshot: PageSnapshot = scan.kind === "GROUPS" ? { ...scan, snapshotId: id } : scan;
    this.current = snapshot;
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
