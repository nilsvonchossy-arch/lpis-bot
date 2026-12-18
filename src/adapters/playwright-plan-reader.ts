import type { BrowserContext } from "@playwright/test";
import type { PlanReader } from "../core/ports.js";
import { planReader } from "./plan-reader.js";
import { playwrightTransport } from "./playwright-page-adapter.js";

/** Derselbe Leseweg für das Übungs-LPIS, ausschließlich auf 127.0.0.1. */
export function createPlaywrightPlanReader(root: string, context: BrowserContext): PlanReader {
  return planReader(root, "practice", async (op) => {
    const opening = context.newPage();
    let closed: Promise<void> | undefined;
    const closing = () => closed ??= opening.then((page) => page.close()).catch(() => undefined);
    op.defer(() => { void closing(); });
    const page = await op.race(opening);
    const session = await op.race(context.newCDPSession(page));
    return { ...playwrightTransport(session), close: closing };
  });
}
