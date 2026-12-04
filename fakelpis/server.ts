import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { createGentlenessCounter, type RequestTiming } from "./gentleness.js";
import { createOpeningQueue } from "./opening-queue.js";
import { busyPage, courseMarkup, document, pageEnd, studyPlanPage, waitingPageStart, type CourseRow, type FormAction, type FormGrant } from "./pages.js";
import { nextOpeningMs, remainingSeats, requestDelayMs, standardScenario, type Group, type PlanPoint, type Scenario } from "./scenario.js";

const loopback = "127.0.0.1";
const maxFormBytes = 8192;

type Registration = "seat" | "waitlist";
type Rejection =
  | "no-form"
  | "missing-fields"
  | "stale-form"
  | "invalid-form"
  | "locked"
  | "forbidden-action"
  | "already-registered"
  | "no-free-seat"
  | "waitlist-unavailable"
  | "simulated-rejection";

export interface RequestRecord extends RequestTiming {
  readonly method: string;
  readonly path: string;
  readonly sessionId: string | null;
  readonly forwardMs: number;
  readonly processingMs: number;
  readonly arrivedAtMs: number;
  readonly relativeToOpeningMs: number;
  readonly jobId?: string;
  readonly tabId?: string;
  readonly keepalive?: boolean;
  readonly foreign?: true;
  queuePosition?: number | null;
  processingStartedAtMs?: number;
  decision?: "open" | "locked";
  responseAtMs?: number;
  placement?: Registration;
  rejection?: Rejection;
}

interface Session {
  readonly id: string;
  readonly startedAtMs: number;
  lastUsedAtMs: number;
  readonly forms: Map<string, ReadonlyMap<string, FormGrant>>;
}

interface Reply {
  readonly status: number;
  readonly body?: string;
  readonly location?: string;
  readonly disconnect?: true;
  readonly queue?: { readonly readyAtMs: number; readonly render: (atMs: number) => string };
}

interface FakeLpisOptions {
  readonly scenario?: Scenario;
  readonly latency?: Partial<Scenario["latency"]>;
  readonly processingMsBeforeDate?: Scenario["processingMsBeforeDate"];
  readonly openingLoad?: Scenario["openingLoad"];
  readonly nowMs?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly random?: () => number;
}

const token = () => globalThis.crypto.randomUUID().replaceAll("-", "");
const sessionPath = (id: string) => `/kdcs/fake/${id}/`;
const registrationKey = (sppId: string, lv: string) => `${sppId}/${lv}`;

function redirect(location: string): Reply {
  return { status: 303, location };
}

function chooseAction(registration: Registration | undefined, free: number, waitlist: boolean, open: boolean): FormAction | undefined {
  if (registration) {
    return registration === "seat" ? "abmelden" : "austragen";
  }
  if (!open || free > 0) {
    return "anmelden";
  }
  return waitlist ? "eintragen" : undefined;
}

function newForm(action: FormAction, open: boolean): FormGrant {
  return {
    seed: token(),
    fieldName: `f_${token()}`,
    fieldValue: token(),
    action,
    enabled: open || action === "abmelden" || action === "austragen",
  };
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams | null> {
  if (request.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
    request.resume();
    return null;
  }

  let bytes = 0;
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxFormBytes) {
      request.resume();
      return null;
    }
    body += chunk;
  }
  return new URLSearchParams(body);
}

function setReplyHeaders(response: ServerResponse, reply: Reply, nowMs: number): void {
  response.statusCode = reply.status;
  response.setHeader("Date", new Date(nowMs).toUTCString());
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  if (reply.location) {
    response.setHeader("Location", reply.location);
  }
}

function writeReply(response: ServerResponse, reply: Reply, nowMs: number, head: boolean): void {
  setReplyHeaders(response, reply, nowMs);
  response.end(head ? undefined : reply.body);
}

function processingRange(value: Scenario["processingMsBeforeDate"] = 0): readonly [number, number] {
  const range = typeof value === "number" ? [value, value] : value;
  if (!Array.isArray(range) || range.length !== 2) {
    throw new RangeError("Fake-LPIS processingMsBeforeDate must be a number or a [min, max] pair");
  }
  const [min, max] = range;
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || min > max || max > 100) {
    throw new RangeError("Fake-LPIS processingMsBeforeDate requires 0 <= min <= max <= 100 ms");
  }
  return [min, max];
}

export function createFakeLpis({
  scenario = standardScenario,
  latency: latencyOverride,
  processingMsBeforeDate = scenario.processingMsBeforeDate,
  openingLoad = scenario.openingLoad,
  nowMs = () => performance.timeOrigin + performance.now(),
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  random = Math.random,
}: FakeLpisOptions = {}) {
  const latency = { ...scenario.latency, ...latencyOverride };
  const { forwardShare = 0.5, forwardExtraMsAfterOpening = 0 } = latency;
  if (!Number.isFinite(forwardShare) || forwardShare < 0 || forwardShare > 1) {
    throw new RangeError("Fake-LPIS latency.forwardShare must be between 0 and 1");
  }
  if (!Number.isFinite(forwardExtraMsAfterOpening) || forwardExtraMsAfterOpening < 0) {
    throw new RangeError("Fake-LPIS latency.forwardExtraMsAfterOpening must be finite and non-negative");
  }
  const { busyPageRefreshSec } = scenario.faults;
  if (busyPageRefreshSec !== undefined && (!Number.isSafeInteger(busyPageRefreshSec) || busyPageRefreshSec <= 0)) {
    throw new RangeError("Fake-LPIS faults.busyPageRefreshSec must be a positive integer");
  }
  const [minProcessingMs, maxProcessingMs] = processingRange(processingMsBeforeDate);
  const serverNowMs = () => nowMs() + scenario.serverClockOffsetMs;
  const opensAtMs = nextOpeningMs(serverNowMs(), scenario.opensInSec, scenario.openingAlignment);
  const gentleness = createGentlenessCounter();
  const requests: RequestRecord[] = [];
  const registrations = new Map<string, Registration>();
  const foreignSeats = new Map<string, number>();
  const rejectedClicks = new Map<string, number>();
  const advertisedOpening = opensAtMs + (scenario.advertisedOpeningShiftSec ?? 0) * 1000;
  const closesAtMs = scenario.closesAfterSec === undefined ? undefined : opensAtMs + scenario.closesAfterSec * 1000;
  const foreign = openingLoad?.foreign;
  const foreignGroup = scenario.planPoints.find(({ sppId }) => sppId === foreign?.sppId)
    ?.groups.find(({ lv }) => lv === foreign?.lv);
  if (foreign && !foreignGroup) {
    throw new RangeError("Unknown Fake-LPIS group for openingLoad.foreign");
  }
  const openingQueue = openingLoad && createOpeningQueue(openingLoad, opensAtMs, serverNowMs, sleep, random, addForeign);
  let disconnectsLeft = scenario.faults.disconnectFirstLoads ?? 0;
  let session: Session | undefined;

  for (const point of scenario.planPoints) {
    for (const group of point.groups) {
      if (group.registered) {
        registrations.set(registrationKey(point.sppId, group.lv), "seat");
      }
    }
  }

  const isOpenAt = (atMs: number) => atMs >= opensAtMs && (closesAtMs === undefined || atMs < closesAtMs);
  const decisionAt = (entry: RequestRecord) => openingLoad?.decideAt === "processing"
    ? entry.processingStartedAtMs ?? entry.arrivedAtMs : entry.arrivedAtMs;
  const processingRelative = (entry: RequestRecord) => (entry.processingStartedAtMs ?? entry.arrivedAtMs) - opensAtMs;

  function freeSeats(sppId: string, group: Group, relative: number, hasSeat = false): number {
    const key = registrationKey(sppId, group.lv);
    return Math.max(0, remainingSeats(group, relative, hasSeat) - (foreignSeats.get(key) ?? 0));
  }

  function addForeign(arrivedAtMs: number, queuePosition: number): (processingAtMs: number) => void {
    if (!foreign || !foreignGroup) {
      throw new Error("Missing Fake-LPIS foreign request target");
    }
    const key = registrationKey(foreign.sppId, foreign.lv);
    const entry: RequestRecord = {
      method: "POST",
      path: `/simulation/DLVO?${new URLSearchParams({ SPP: foreign.sppId, LV: foreign.lv })}`,
      sessionId: null,
      foreign: true,
      forwardMs: 0,
      processingMs: 0,
      arrivedAtMs,
      relativeToOpeningMs: arrivedAtMs - opensAtMs,
      queuePosition,
      inFlightAtArrival: null,
      completedAtMs: null,
    };
    requests.push(entry);
    return (processingAtMs) => {
      entry.processingStartedAtMs = processingAtMs;
      entry.responseAtMs = processingAtMs;
      entry.completedAtMs = processingAtMs;
      entry.decision = isOpenAt(decisionAt(entry)) ? "open" : "locked";
      if (entry.decision === "locked") {
        entry.rejection = "locked";
      } else if (freeSeats(foreign.sppId, foreignGroup, processingRelative(entry), registrations.get(key) === "seat") === 0) {
        entry.rejection = "no-free-seat";
      } else {
        foreignSeats.set(key, (foreignSeats.get(key) ?? 0) + 1);
        entry.placement = "seat";
      }
    };
  }

  function signIn(atMs: number): Reply {
    session = {
      id: token(),
      startedAtMs: atMs,
      lastUsedAtMs: atMs,
      forms: new Map(),
    };
    return redirect(sessionPath(session.id));
  }

  function groupRegistrations(planPoint: PlanPoint) {
    return planPoint.groups.map((group) => registrations.get(registrationKey(planPoint.sppId, group.lv)));
  }

  function showCourses(
    active: Session, planPoint: PlanPoint, relative: number, alert?: string, confirmationLv?: string, visibleAt = relative,
  ): string {
    const forms = new Map<string, FormGrant>();
    const states = groupRegistrations(planPoint);
    const hasSeat = states.includes("seat");
    const hasWaitlist = states.includes("waitlist");
    const allFull = planPoint.groups.every((group) => freeSeats(planPoint.sppId, group, relative) === 0);
    const open = isOpenAt(opensAtMs + visibleAt);
    const rows: CourseRow[] = planPoint.groups.map((group, index) => {
      const state = states[index];
      const free = freeSeats(planPoint.sppId, group, relative, state === "seat");
      const action = hasSeat && !state ? undefined : chooseAction(state, free, group.waitlist && (!hasWaitlist || allFull), open);
      const form = action ? newForm(action, open) : undefined;
      const actionLink = !!group.actionLink && confirmationLv !== group.lv;
      if (form && !(actionLink && open && (action === "anmelden" || action === "eintragen"))) {
        forms.set(group.lv, form);
      }
      const waiting = (group.waitlistAhead ?? 0) + Number(state === "waitlist");
      return {
        lv: group.lv, free, capacity: group.capacity, waiting: group.waitlist ? waiting : null,
        position: state === "waitlist" ? waiting : undefined, form, actionLink, buttonLabel: group.buttonLabel,
      };
    });
    active.forms.set(planPoint.sppId, forms);
    return courseMarkup(planPoint, rows, advertisedOpening, visibleAt >= 0, scenario.faults.dialogOnRegister, alert, closesAtMs);
  }

  function reject(entry: RequestRecord, reason: Rejection, status = 400): Reply {
    entry.rejection = reason;
    return { status, body: document('<div class="b3k_alert_content">Testformular abgelehnt.</div>') };
  }

  async function submit(
    request: IncomingMessage,
    active: Session,
    planPoint: PlanPoint,
    entry: RequestRecord,
  ): Promise<Reply> {
    const fields = await readForm(request);
    if (active !== session) {
      return redirect("/login/keycloak");
    }
    const lv = fields?.get("lv");
    const seed = fields?.get("seed");
    const action = fields?.get("action");
    if (!fields || !lv || !seed || !action) {
      return reject(entry, "missing-fields");
    }
    if (action === "abmelden" || action === "austragen") {
      return reject(entry, "forbidden-action", 403);
    }

    if (!active.forms.has(planPoint.sppId)) {
      return reject(entry, "no-form", 409);
    }

    const group = planPoint.groups.find((candidate) => candidate.lv === lv);
    const grant = active.forms.get(planPoint.sppId)?.get(lv);
    if (!group || !grant || grant.seed !== seed) {
      return reject(entry, "stale-form", 409);
    }
    if (grant.action !== action || fields.get(grant.fieldName) !== grant.fieldValue) {
      return reject(entry, "invalid-form");
    }
    const openAtMs = decisionAt(entry);
    if (!grant.enabled || !isOpenAt(openAtMs)) {
      return reject(entry, "locked", 409);
    }

    const relative = processingRelative(entry);
    const visibleAt = openAtMs - opensAtMs;
    const key = registrationKey(planPoint.sppId, lv);
    const states = groupRegistrations(planPoint);
    if (states.includes("seat")) {
      return reject(entry, "already-registered", 409);
    }
    const rejected = rejectedClicks.get(key) ?? 0;
    if (rejected < (scenario.faults.rejectFirstClicks[lv] ?? 0)) {
      rejectedClicks.set(key, rejected + 1);
      entry.rejection = "simulated-rejection";
      return { status: 503, body: document(showCourses(active, planPoint, relative, "Testanmeldung vorübergehend abgelehnt.", lv, visibleAt)) };
    }

    const free = freeSeats(planPoint.sppId, group, relative);
    const placement = action === "anmelden" && free > 0 ? "seat" : "waitlist";
    if (placement === "waitlist" && (!group.waitlist || (states.includes("waitlist") &&
      planPoint.groups.some((candidate) => freeSeats(planPoint.sppId, candidate, relative) > 0)))) {
      return reject(entry, "waitlist-unavailable", 409);
    }
    if (placement === "seat") {
      for (const candidate of planPoint.groups) {
        const other = registrationKey(planPoint.sppId, candidate.lv);
        if (registrations.get(other) === "waitlist") {
          registrations.delete(other);
        }
      }
    }
    registrations.set(key, placement);
    if (entry.processingStartedAtMs !== undefined) {
      entry.placement = placement;
    }
    const alert = placement === "seat" ? "Testanmeldung erfolgreich." : "Testeintrag auf der Warteliste.";
    return { status: 200, body: document(showCourses(active, planPoint, relative, alert, undefined, visibleAt)) };
  }

  async function route(
    request: IncomingMessage,
    url: URL,
    sessionId: string | null,
    entry: RequestRecord,
  ): Promise<Reply> {
    const read = entry.method === "GET" || entry.method === "HEAD";
    const loginMode = session ? scenario.session.reloginMode ?? scenario.session.mode : scenario.session.mode;
    if (read) {
      switch (url.pathname) {
        case "/":
          return { status: 200, body: document("<h1>Fake-LPIS</h1>") };
        case "/lpis":
          return redirect("/login/keycloak");
        case "/login/keycloak":
          return redirect("/login/microsoft");
        case "/login/microsoft":
          return loginMode === "silent"
            ? signIn(entry.arrivedAtMs)
            : { status: 200, body: document('<form method="post"><button>Testanmeldung fortsetzen</button></form>') };
      }
    }
    if (entry.method === "POST" && url.pathname === "/login/microsoft" && loginMode === "interactive") {
      request.resume();
      return signIn(entry.arrivedAtMs);
    }
    if (!sessionId) {
      return { status: 404 };
    }
    const active = session;
    const since = scenario.session.expiry === "idle" ? active?.lastUsedAtMs : active?.startedAtMs;
    if (!active || active.id !== sessionId || since === undefined || entry.arrivedAtMs >= since + scenario.session.ttlSec * 1000) {
      request.resume();
      return redirect("/login/keycloak");
    }
    active.lastUsedAtMs = Math.max(active.lastUsedAtMs, entry.arrivedAtMs);
    if (read && url.pathname === sessionPath(active.id)) {
      return { status: 200, body: studyPlanPage(scenario.planPoints, `studium_${active.id}`) };
    }
    const endpoint = url.pathname.slice(sessionPath(active.id).length);
    if (endpoint !== "DLVO" && endpoint !== "GP") {
      return { status: 404 };
    }
    const planPoint = scenario.planPoints.find(({ sppId }) => sppId === url.searchParams.get("SPP"));
    if (!planPoint) {
      return { status: 404 };
    }
    if (endpoint === "GP") {
      return read ? { status: 200, body: document("<h1>Synthetische Prüfungsansicht</h1>") } : { status: 405 };
    }
    if (entry.method === "POST") {
      return submit(request, active, planPoint, entry);
    }
    if (entry.method === "HEAD") {
      return { status: 200 };
    }
    if (entry.method === "GET") {
      const relative = processingRelative(entry);
      const visibleAt = decisionAt(entry) - opensAtMs;
      if (disconnectsLeft > 0) {
        disconnectsLeft--;
        active.forms.delete(planPoint.sppId);
        return { status: 503, disconnect: true };
      }
      if (scenario.faults.noTable) {
        active.forms.delete(planPoint.sppId);
        return { status: 200, body: document("<p>Synthetische Seite mit abweichendem Layout.</p>") };
      }
      if (relative >= 0 && relative < scenario.faults.busyPageSec * 1000) {
        active.forms.delete(planPoint.sppId);
        if (scenario.faults.queueInResponse && busyPageRefreshSec === undefined) {
          return { status: 200, queue: {
            readyAtMs: opensAtMs + scenario.faults.busyPageSec * 1000,
            render: (atMs) => active === session
              ? showCourses(active, planPoint, atMs - opensAtMs, undefined, undefined,
                entry.processingStartedAtMs === undefined ? atMs - opensAtMs : visibleAt)
              : "<p>Testsitzung gewechselt.</p>",
          } };
        }
        return { status: 200, body: busyPage(busyPageRefreshSec) };
      }
      return { status: 200, body: document(showCourses(active, planPoint, relative, undefined, url.searchParams.get("LV") ?? undefined, visibleAt)) };
    }
    return { status: 405 };
  }

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const sentRelativeMs = serverNowMs() - opensAtMs;
    const rttMs = requestDelayMs(latency, sentRelativeMs, random);
    const baseForwardMs = rttMs * forwardShare;
    const returnMs = rttMs - baseForwardMs;
    // Der Zuschlag erfasst auch Requests, deren Hinweg bei der Öffnung noch läuft.
    const forwardMs = baseForwardMs + (sentRelativeMs + baseForwardMs >= 0 ? forwardExtraMsAfterOpening : 0);
    if (forwardMs > 0) {
      await sleep(forwardMs);
    }
    if (response.destroyed) {
      return;
    }
    const arrivedAtMs = serverNowMs();
    const processingMs = minProcessingMs === maxProcessingMs
      ? minProcessingMs
      : minProcessingMs + (maxProcessingMs - minProcessingMs) * random();
    const url = new URL(request.url ?? "/", `http://${loopback}`);
    const sessionId = /^\/kdcs\/fake\/([^/]+)\//.exec(url.pathname)?.[1] ?? null;
    const jobHeader = request.headers["x-fake-job"];
    const tabHeader = request.headers["x-fake-tab"];
    const jobId = typeof jobHeader === "string" && jobHeader ? jobHeader : undefined;
    const tabId = typeof tabHeader === "string" && tabHeader ? tabHeader : undefined;
    const keepalive = request.method === "GET" && request.headers["x-fake-purpose"] === "keepalive";
    const entry: RequestRecord = {
      method: request.method ?? "GET",
      path: url.pathname + url.search,
      sessionId,
      forwardMs,
      processingMs,
      arrivedAtMs,
      relativeToOpeningMs: arrivedAtMs - opensAtMs,
      completedAtMs: null,
      inFlightAtArrival: null,
      ...(jobId && { jobId }),
      ...(tabId && { tabId }),
      ...(keepalive && { keepalive }),
    };
    openingQueue?.advance(arrivedAtMs);
    requests.push(entry);
    const point = url.searchParams.get("SPP");
    const trackedJob = jobId ?? point ?? tabId;
    const pageTarget = sessionId !== null &&
      (url.pathname.endsWith("/DLVO") || url.pathname.endsWith("/GP") || url.pathname === sessionPath(sessionId));
    const end = sessionId && trackedJob
      ? gentleness.start({
        sessionId, jobId: trackedJob, tabId: tabId ?? JSON.stringify([sessionId, trackedJob]), arrivedAtMs,
        relativeToOpeningMs: entry.relativeToOpeningMs,
        pageLoad: entry.method === "GET" && pageTarget,
        navigation: (entry.method === "GET" || entry.method === "POST") && pageTarget,
        keepalive,
      }, entry)
      : (completedAtMs: number) => { entry.completedAtMs ??= completedAtMs; };
    const complete = () => end(serverNowMs());
    response.once("finish", complete);
    response.once("close", complete);

    const course = sessionId && url.pathname === `${sessionPath(sessionId)}DLVO` &&
      (entry.method === "GET" || entry.method === "POST");
    const reply = openingQueue && course
      ? await openingQueue.process(arrivedAtMs, (position) => { entry.queuePosition = position; }, async (processingAtMs) => {
        if (response.destroyed) {
          return undefined;
        }
        entry.processingStartedAtMs = processingAtMs;
        entry.decision = isOpenAt(decisionAt(entry)) ? "open" : "locked";
        return route(request, url, sessionId, entry);
      })
      : await route(request, url, sessionId, entry);
    if (!reply) {
      return;
    }
    if (processingMs > 0) {
      await sleep(processingMs);
      if (response.destroyed) {
        return;
      }
    }
    const responseAtMs = serverNowMs();
    if (entry.processingStartedAtMs !== undefined) {
      entry.responseAtMs = responseAtMs;
    }
    if (returnMs > 0) {
      await sleep(returnMs);
    }
    if (response.destroyed) {
      return;
    }
    if (reply.disconnect) {
      response.destroy();
    } else if (reply.queue) {
      setReplyHeaders(response, reply, responseAtMs);
      response.write(waitingPageStart);
      const renderAtMs = Math.max(responseAtMs, reply.queue.readyAtMs);
      const remaining = renderAtMs + returnMs - serverNowMs();
      if (remaining > 0) {
        await sleep(remaining);
      }
      if (!response.destroyed) {
        response.end(reply.queue.render(renderAtMs) + pageEnd);
      }
    } else {
      writeReply(response, reply, responseAtMs, entry.method === "HEAD");
    }
  }

  const handleRequest: RequestListener = (request, response) => {
    void respond(request, response).catch(() => {
      if (response.destroyed || response.headersSent) {
        response.destroy();
      } else {
        writeReply(response, { status: 500 }, serverNowMs(), request.method === "HEAD");
      }
    });
  };

  return {
    handleRequest,
    opensAtMs,
    getRequests: () => {
      openingQueue?.advance(serverNowMs());
      return requests.map((entry) => ({ ...entry }));
    },
    getGentleness: gentleness.report,
  };
}

export async function startFakeLpis(options: FakeLpisOptions = {}) {
  const fake = createFakeLpis(options);
  const server = createServer(fake.handleRequest);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Missing fake LPIS TCP address");
  }
  let closing: Promise<void> | undefined;
  return {
    address: address.address,
    port: address.port,
    baseUrl: `http://${loopback}:${address.port}`,
    opensAtMs: fake.opensAtMs,
    getRequests: fake.getRequests,
    getGentleness: fake.getGentleness,
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
