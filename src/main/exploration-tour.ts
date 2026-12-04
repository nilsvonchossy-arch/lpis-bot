import type { CollectedPage, StructureNavigation } from "../core/lpis/exploration-structure.js";
import type { ExplorationPage, ProbeResult } from "../shared/exploration.js";
import { limits, parseStructure, type ExplorationExportV3, type PageStructure } from "../shared/exploration-schema.js";
import { observeAlert } from "./exploration-anonymizer.js";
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
  /** Struktur-Collector im inerten Template (D-024); das Ergebnis ist ungeprüft. */
  collect(html: string): Promise<CollectedPage>;
}

const requestPage = (transport: ReadTransport, url: string) => transport.request({ url, method: "GET", redirect: "manual" });

const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Navigation aus dem Collector (A3): nur für den Rundgang, nie gespeichert; fremde Formen werden verworfen. */
function navigationOf(value: unknown): StructureNavigation {
  const navigation = objectOf(value);
  const links = Array.isArray(navigation.links) ? navigation.links.flatMap((raw: unknown): StructureNavigation["links"][number][] => {
    const { page, href } = objectOf(raw);
    return (page === "course" || page === "exam" || page === "number-entry") && typeof href === "string" ? [{ page, href }] : [];
  }) : [];
  const alertTexts = Array.isArray(navigation.alertTexts)
    ? navigation.alertTexts.filter((text: unknown): text is string => typeof text === "string") : [];
  return { studyPlan: navigation.studyPlan === true, links, alertTexts };
}

interface InspectedPage {
  readonly navigation: StructureNavigation;
  readonly structure: unknown;
}

async function inspectPage(transport: ReadTransport, url: string): Promise<InspectedPage | undefined> {
  const reply = await requestPage(transport, url);
  if (reply.status === 200 && reply.html !== undefined) {
    const collected = objectOf(await transport.collect(reply.html));
    return { navigation: navigationOf(collected.navigation), structure: collected.structure };
  }
}

type Tour = Pick<ExplorationExportV3, "pages" | "structures" | "rejectedStructures">;

/**
 * Prüft die Struktur einer Seite gegen das geschlossene Schema (A2) und ergänzt Seite und Alert-Kategorien.
 * Alert-Texte gehen nur flüchtig in `observeAlert` (A3).
 */
export function checkedStructure(page: ExplorationPage, inspected: InspectedPage): PageStructure | undefined {
  const categories = inspected.navigation.alertTexts.map((text) => observeAlert(text).category);
  const parsed = parseStructure({
    ...objectOf(inspected.structure),
    page,
    alerts: categories.slice(0, limits.alerts),
    alertsTruncated: categories.length > limits.alerts,
  });
  return parsed.ok ? parsed.value : undefined;
}

export async function runReadOnlyTour(root: string, transport: ReadTransport): Promise<Tour> {
  const structures: PageStructure[] = [];
  const pages: Tour["pages"][number][] = [];
  let rejectedStructures = 0;
  const url = readOnlyUrl(root, root, "plan");
  if (!url) {
    return { structures, rejectedStructures, pages: [{ page: "plan", result: "blocked" }] };
  }

  const plan = await inspectPage(transport, url).catch(() => undefined);
  if (!plan?.navigation.studyPlan) {
    return { structures, rejectedStructures, pages: [{ page: "plan", result: "unavailable" }] };
  }
  function capture(page: ExplorationPage, inspected: InspectedPage): void {
    const structure = structures.length < limits.structures ? checkedStructure(page, inspected) : undefined;
    if (structure) {
      structures.push(structure);
      pages.push({ page, result: "captured" });
    } else {
      // Laut statt still (L5): Die Seite erscheint als nicht auswertbar und wird gezählt.
      rejectedStructures = Math.min(rejectedStructures + 1, limits.small);
      pages.push({ page, result: "unavailable" });
    }
  }
  capture("plan", plan);

  for (const page of ["course", "exam", "number-entry"] as const) {
    const references = plan.navigation.links.filter((link) => link.page === page);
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
      if (inspection) {
        capture(page, inspection);
      } else {
        pages.push({ page, result: "unavailable" });
      }
    }
    for (let count = targets.size; count < minimum; count++) {
      pages.push({ page, result: references.length > targets.size ? "blocked" : "not-found" });
    }
  }
  return { pages, structures, rejectedStructures };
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
      return inspection?.navigation.studyPlan ? { result: visitedLogin ? "silent" : "direct", root } : { result: "unavailable" };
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
  if (response.status === 200 && response.html !== undefined && navigationOf(objectOf(await transport.collect(response.html)).navigation).studyPlan) {
    return "direct";
  }
  return "unavailable";
}
