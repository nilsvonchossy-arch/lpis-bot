import type { Inspection } from "../core/lpis/exploration-dom.js";
import type { ExplorationPage, ExplorationReport, ProbeResult, Snapshot } from "../shared/exploration.js";
import { anonymize } from "./exploration-anonymizer.js";
import { canNavigateLogin, getSessionRoot, lpisEntry, readOnlyUrl } from "./exploration-policy.js";

export interface ReadRequest {
  readonly url: string;
  readonly method: "GET";
  readonly redirect: "manual";
}

export interface ReadResponse {
  readonly status: number;
  readonly html?: string;
  readonly location?: string;
}

export interface ReadTransport {
  request(request: ReadRequest): Promise<ReadResponse>;
  inspect(html: string): Promise<Inspection>;
}

const requestPage = (transport: ReadTransport, url: string) => transport.request({ url, method: "GET", redirect: "manual" });

async function inspectPage(transport: ReadTransport, url: string): Promise<Inspection | undefined> {
  const reply = await requestPage(transport, url);
  if (reply.status === 200 && reply.html !== undefined) {
    return transport.inspect(reply.html);
  }
}

type Tour = Pick<ExplorationReport, "pages" | "snapshots">;

export async function runReadOnlyTour(root: string, names: readonly string[], transport: ReadTransport): Promise<Tour> {
  const snapshots: Snapshot[] = [];
  const pages: Tour["pages"][number][] = [];
  const url = readOnlyUrl(root, root, "plan");
  if (!url) {
    return { snapshots, pages: [{ page: "plan", result: "blocked" }] };
  }

  const plan = await inspectPage(transport, url).catch(() => undefined);
  if (!plan?.studyPlan || !plan.html) {
    return { snapshots, pages: [{ page: "plan", result: "unavailable" }] };
  }
  function capture(page: ExplorationPage, html: string): void {
    snapshots.push({ page, html: anonymize(html, names) });
    pages.push({ page, result: "captured" });
  }
  capture("plan", plan.html);

  for (const page of ["course", "exam", "number-entry"] as const) {
    const references = plan.links.filter((link) => link.page === page);
    const targets = new Set<string>();
    for (const { href } of references) {
      const target = readOnlyUrl(root, href, page);
      if (target) {
        targets.add(target);
      }
    }
    const minimum = page === "course" ? 2 : 1;
    const limit = page === "course" ? 3 : 1;
    for (const target of [...targets].slice(0, limit)) {
      const inspection = await inspectPage(transport, target).catch(() => undefined);
      if (inspection?.html) {
        capture(page, inspection.html);
      } else {
        pages.push({ page, result: "unavailable" });
      }
    }
    for (let count = targets.size; count < minimum; count++) {
      pages.push({ page, result: references.length > targets.size ? "blocked" : "not-found" });
    }
  }
  return { pages, snapshots };
}

interface SessionProbe {
  readonly result: ProbeResult;
  readonly root?: string;
}

export async function probeSession(transport: ReadTransport): Promise<SessionProbe> {
  let url = lpisEntry;
  let visitedLogin = false;
  const visited = new Set<string>();
  while (visited.size < 12 && !visited.has(url) && canNavigateLogin(url)) {
    visited.add(url);
    const root = getSessionRoot(url);
    if (root) {
      const inspection = await inspectPage(transport, root);
      return inspection?.studyPlan ? { result: visitedLogin ? "silent" : "direct", root } : { result: "unavailable" };
    }
    visitedLogin ||= /^(?:bach-id\.wu\.ac\.at|login\.(?:microsoftonline\.com|microsoft\.com|live\.com))$/.test(new URL(url).hostname);
    const response = await requestPage(transport, url);
    if (response.status < 300 || response.status >= 400 || !response.location) {
      return { result: response.status === 200 && visitedLogin ? "manual-required" : "unavailable" };
    }
    url = new URL(response.location, url).href;
  }
  return { result: "unavailable" };
}

export async function probeIdleSession(root: string, transport: ReadTransport): Promise<ProbeResult> {
  const url = readOnlyUrl(root, root, "plan");
  if (!url) {
    return "unavailable";
  }
  const response = await requestPage(transport, url);
  if ((response.status >= 300 && response.status < 400) || response.status === 401 || response.status === 403) {
    return "expired";
  }
  if (response.status === 200 && response.html !== undefined && (await transport.inspect(response.html)).studyPlan) {
    return "direct";
  }
  return "unavailable";
}
