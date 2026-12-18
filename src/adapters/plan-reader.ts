import { engineConfig } from "../core/config.js";
import { courseReader } from "../core/lpis/course-page.js";
import type { InspectNode } from "../core/lpis/exploration-projection.js";
import { isLoginLocation } from "../core/lpis/session-evidence.js";
import { parseStudyPlanPage } from "../core/lpis/study-plan-page.js";
import type { PlanReader, PortError, Result } from "../core/ports.js";
import { appSession, canLoadCourseRequest, getSessionRoot, kdcsShape, lpisOrigin, readOnlyUrl } from "../main/login-policy.js";
import { planLimits } from "../shared/app-bridge.js";
import { CdpTab, Operation, type CdpTransport } from "./cdp-operation.js";
import { planSnapshot, snapshotScript } from "./plan-snapshot.js";

type OpenTab = (op: Operation) => Promise<CdpTransport>;
const failure = (details: string, code: PortError["code"] = "invalid-state"): Result<never> =>
  ({ ok: false, error: { code, details } });

interface Paused {
  readonly requestId: string;
  readonly frameId: string;
  readonly resourceType: string;
  readonly request: { method: string; url: string };
  readonly responseErrorReason?: string;
  readonly responseStatusCode?: number;
  readonly responseHeaders?: readonly { name: string; value: string }[];
}

/** Höchstens Reihenfolge und Trenner der bereits geprüften Parameter dürfen sich ändern. */
function sameView(url: string, raw: string, target: URL): boolean {
  const original = new URL(url);
  const fields = (value: URL) => value.search.slice(1).split(/[;&]/).sort().join("&");
  const path = target.pathname + target.search;
  return target.origin === original.origin && target.pathname === original.pathname &&
    fields(target) === fields(original) && target.href === target.origin + path &&
    (raw === target.href || raw === path || raw === path.slice(path.lastIndexOf("/") + 1));
}

/** D-362: Ein frischer Tab je Seite. Das Netz sieht nur freigegebene Hauptframe-GETs.
 * Die Antwort bleibt angehalten, bis sie durch ein leeres Dokument ersetzt ist. Auch Meta-Refresh,
 * Formulare, Skripte und Unterressourcen des fremden HTMLs werden so nie aktiv. */
async function load(op: Operation, tab: CdpTab, url: string, reserve: () => boolean): Promise<Result<InspectNode>> {
  const { transport } = tab;
  await tab.enable(op);
  const frame = tab.activeDocument?.frameId;
  if (!frame || tab.currentUrl !== "about:blank") return failure("plan-tab");
  let expected = url;
  let pending: string | undefined;
  let redirected = false;
  let html: string | undefined;
  function block(reason: string) {
    op.abort("rejected", reason);
  }
  async function paused(event: Paused) {
    if (op.aborted || !op.active) return;
    const { requestId, request, responseStatusCode: status } = event;
    if (event.resourceType !== "Document") {
      await op.race(transport.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }));
      return;
    }
    if (event.frameId !== frame || request.method !== "GET" || request.url !== expected || html !== undefined) {
      return block("plan-request");
    }
    if (event.responseErrorReason === "BlockedByClient") return block("plan-filter");
    if (event.responseErrorReason) return block("plan-network");
    if (status === undefined) {
      if (pending !== undefined) return block("plan-request");
      if (!reserve()) return block("plan-limit");
      pending = requestId;
      await op.race(transport.send("Fetch.continueRequest", { requestId }));
      return;
    }
    if (pending !== requestId) return block("plan-response");
    if ([301, 302, 303, 307, 308].includes(status)) {
      const headers = event.responseHeaders?.filter(({ name }) => name.toLowerCase() === "location");
      if (redirected || headers?.length !== 1) return block("plan-redirect");
      const raw = headers[0].value;
      const target = URL.parse(raw, url);
      if (target && isLoginLocation(target.href)) return block("plan-login");
      if (!target || !sameView(url, raw, target)) return block("plan-redirect");
      pending = undefined;
      redirected = true;
      expected = target.href;
      await op.race(transport.send("Fetch.continueRequest", { requestId }));
      return;
    }
    if (status === 401 || status === 403) return block("plan-login");
    if (status !== 200) return block("plan-http");
    const reply = await op.race(transport.send("Fetch.getResponseBody", { requestId })) as { body: string; base64Encoded: boolean };
    html = reply.base64Encoded ? Buffer.from(reply.body, "base64").toString("utf8") : reply.body;
    if (op.aborted || !op.active) return;
    await op.race(transport.send("Fetch.fulfillRequest", {
      requestId, responseCode: 200, body: Buffer.from("<!doctype html>").toString("base64"),
      responseHeaders: [
        { name: "Content-Type", value: "text/html; charset=utf-8" },
        { name: "Content-Security-Policy", value: "default-src 'none'; form-action 'none'; base-uri 'none'" },
        { name: "Cache-Control", value: "no-store" },
      ],
    }));
  }
  op.defer(transport.on("Fetch.requestPaused", (event) => {
    void paused(event as Paused).catch(() => block("plan-intercept"));
  }));
  op.defer(transport.on("Fetch.authRequired", () => block("plan-login")));
  await op.race(transport.send("Network.setBypassServiceWorker", { bypass: true }));
  await op.race(transport.send("Network.setCacheDisabled", { cacheDisabled: true }));
  await op.race(transport.send("Fetch.enable", {
    handleAuthRequests: true,
    patterns: [{ urlPattern: "*", requestStage: "Request" }, { urlPattern: "*", requestStage: "Response" }],
  }));
  const outcome = await tab.navigate(op, url, () => !op.aborted);
  if (outcome.kind === "failed" && outcome.details.endsWith("net::ERR_BLOCKED_BY_CLIENT")) return failure("plan-filter");
  if (outcome.kind !== "loaded" || tab.currentUrl !== expected || typeof html !== "string") {
    return failure("plan-navigation", "io");
  }
  const parts = await tab.evaluate<Parameters<typeof planSnapshot>[0]>(op, outcome.document, snapshotScript(html));
  return { ok: true, value: planSnapshot(parts) };
}

/** Der Testadapter prüft Pfad und Ansichtslinks mit derselben Policy, ersetzt nur den Ursprung. */
function checkedRoot(root: string | null, mode: "app" | "practice"): string | null {
  const base = root && URL.parse(root);
  if (!base || root !== base.origin + base.pathname || kdcsShape(base.pathname) !== "session") return null;
  if (mode === "app") {
    if (base.origin !== lpisOrigin) return null;
  } else if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.pathname.startsWith("/kdcs/fake/")) {
    return null;
  }
  const policyRoot = lpisOrigin + base.pathname;
  return getSessionRoot(policyRoot) === policyRoot ? policyRoot : null;
}

// Auch zwei gleichzeitig erzeugte Leser dürfen dieselbe App-Partition nicht parallel belasten.
const reading = new Set<string>();

/** Genau ein Durchgang pro Leser. Nach einem Abruffehler gibt es keinen automatischen Wiederanlauf. */
export function planReader(root: string | null, mode: "app" | "practice", open: OpenTab): PlanReader {
  const policyRoot = checkedRoot(root, mode);
  const scope = mode === "app" ? appSession.partition : URL.parse(root ?? "")?.origin;
  const links = new Set<string>();
  const { sessionPage, readPlanGroups } = courseReader();
  let remaining = planLimits.planPoints + 1;
  let state: "initial" | "courses" | "stopped" = "initial";

  async function read(href: string | null, signal?: AbortSignal): Promise<Result<InspectNode>> {
    if (!root || !policyRoot || !scope) return failure("session-root-failed");
    if (reading.has(scope)) return failure("plan-busy", "busy");
    if (signal?.aborted) return failure("plan-aborted");
    if (state === "stopped") return failure("plan-stopped");
    if (remaining === 0) return failure("plan-limit");
    if (href === null) {
      if (state !== "initial") return failure("plan-target");
    } else if (!links.has(href) || !href.startsWith("DLVO?") || readOnlyUrl(policyRoot, href, "course") !== policyRoot + href) {
      return failure("plan-target");
    }
    if (!canLoadCourseRequest(policyRoot + (href ?? ""), "GET", "mainFrame")) return failure("plan-filter");

    reading.add(scope);
    state = "stopped";
    const timeoutMs = engineConfig.navTimeout * 1000;
    const deadline = performance.now() + timeoutMs;
    const op = new Operation(timeoutMs);
    const cancel = () => op.abort("rejected", "plan-aborted");
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const result = await op.run(async () => {
        const tab = new CdpTab(await op.race(open(op)));
        op.defer(() => tab.dispose(1000, () => undefined));
        const page = await load(op, tab, root + (href ?? ""), () => {
          if (performance.now() >= deadline) {
            op.abort("budget");
            return false;
          }
          if (remaining === 0) return false;
          remaining--;
          return true;
        });
        if (!page.ok) return page;
        const session = sessionPage(page.value);
        if (session) return failure(session.kind === "LOGIN_FORM" ? "plan-login" : "plan-logout");
        if (href === null) {
          const plan = parseStudyPlanPage(page.value);
          if (!plan.ok) return failure(plan.error.code);
          if (plan.value.planPoints.length > planLimits.planPoints) return failure("plan-limit");
          for (const point of plan.value.planPoints) links.add(point.courseHref);
        } else {
          const groups = readPlanGroups(page.value);
          if (!groups.ok) return failure(groups.error.code);
          links.delete(href);
        }
        return page;
      });
      if (op.aborted) throw op.aborted;
      if (performance.now() >= deadline) return failure("plan-timeout", "timeout");
      if (result.ok) state = "courses";
      return result;
    } catch {
      if (op.aborted?.cause === "budget") return failure("plan-timeout", "timeout");
      if (op.aborted?.cause === "rejected") return failure(op.aborted.detail);
      return failure("plan-read", "io");
    } finally {
      signal?.removeEventListener("abort", cancel);
      reading.delete(scope);
    }
  }

  return { readPlan: (signal) => read(null, signal), readCourse: (href, signal) => read(href, signal) };
}
