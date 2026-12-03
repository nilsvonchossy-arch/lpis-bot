import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { coursePage, document, studyPlanPage, type CourseRow, type FormAction, type FormGrant } from "./pages.js";
import { nextOpeningMs, remainingSeats, requestDelayMs, standardScenario, type PlanPoint, type Scenario } from "./scenario.js";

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
  | "simulated-rejection";

export interface RequestRecord {
  readonly method: string;
  readonly path: string;
  readonly sessionId: string | null;
  readonly arrivedAtMs: number;
  readonly relativeToOpeningMs: number;
  rejection?: Rejection;
}

interface Session {
  readonly id: string;
  readonly expiresAtMs: number;
  readonly forms: Map<string, ReadonlyMap<string, FormGrant>>;
}

interface Reply {
  readonly status: number;
  readonly body?: string;
  readonly location?: string;
}

interface FakeLpisOptions {
  readonly scenario?: Scenario;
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

function writeReply(response: ServerResponse, reply: Reply, nowMs: number, head: boolean): void {
  response.statusCode = reply.status;
  response.setHeader("Date", new Date(nowMs).toUTCString());
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  if (reply.location) {
    response.setHeader("Location", reply.location);
  }
  response.end(head ? undefined : reply.body);
}

export function createFakeLpis({
  scenario = standardScenario,
  nowMs = () => performance.timeOrigin + performance.now(),
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  random = Math.random,
}: FakeLpisOptions = {}) {
  const serverNowMs = () => nowMs() + scenario.serverClockOffsetMs;
  const opensAtMs = nextOpeningMs(serverNowMs(), scenario.opensInSec);
  const requests: RequestRecord[] = [];
  const registrations = new Map<string, Registration>();
  const rejectedClicks = new Map<string, number>();
  let session: Session | undefined;

  function signIn(atMs: number): Reply {
    session = {
      id: token(),
      expiresAtMs: atMs + scenario.session.ttlSec * 1000,
      forms: new Map(),
    };
    return redirect(sessionPath(session.id));
  }

  function showCourses(active: Session, planPoint: PlanPoint, entry: RequestRecord, alert?: string): string {
    const relative = entry.relativeToOpeningMs;
    const forms = new Map<string, FormGrant>();
    const rows: CourseRow[] = planPoint.groups.map((group) => {
      const registration = registrations.get(registrationKey(planPoint.sppId, group.lv));
      const free = remainingSeats(group, relative, registration === "seat");
      const action = chooseAction(registration, free, group.waitlist, relative >= 0);
      const form = action ? newForm(action, relative >= 0) : undefined;
      if (form) {
        forms.set(group.lv, form);
      }
      return { lv: group.lv, free, capacity: group.capacity, waitlist: group.waitlist, form };
    });
    active.forms.set(planPoint.sppId, forms);
    return coursePage(planPoint, rows, opensAtMs, relative >= 0, scenario.faults.dialogOnRegister, alert);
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
    if (!grant.enabled || entry.relativeToOpeningMs < 0) {
      return reject(entry, "locked", 409);
    }

    const key = registrationKey(planPoint.sppId, lv);
    const rejected = rejectedClicks.get(key) ?? 0;
    if (rejected < (scenario.faults.rejectFirstClicks[lv] ?? 0)) {
      rejectedClicks.set(key, rejected + 1);
      entry.rejection = "simulated-rejection";
      return { status: 503, body: showCourses(active, planPoint, entry, "Testanmeldung vorübergehend abgelehnt.") };
    }

    const free = remainingSeats(group, entry.relativeToOpeningMs, false);
    const placement = action === "anmelden" && free > 0 ? "seat" : "waitlist";
    if (placement === "waitlist" && !group.waitlist) {
      return { status: 409, body: showCourses(active, planPoint, entry, "Kein freier Platz.") };
    }
    registrations.set(key, placement);
    const alert = placement === "seat" ? "Testanmeldung erfolgreich." : "Testeintrag auf der Warteliste.";
    return { status: 200, body: showCourses(active, planPoint, entry, alert) };
  }

  async function route(
    request: IncomingMessage,
    url: URL,
    sessionId: string | null,
    entry: RequestRecord,
  ): Promise<Reply> {
    const read = entry.method === "GET" || entry.method === "HEAD";
    if (read) {
      switch (url.pathname) {
        case "/":
          return { status: 200, body: document("<h1>Fake-LPIS</h1>") };
        case "/lpis":
          return redirect("/login/keycloak");
        case "/login/keycloak":
          return redirect("/login/microsoft");
        case "/login/microsoft":
          return scenario.session.mode === "silent"
            ? signIn(entry.arrivedAtMs)
            : { status: 200, body: document('<form method="post"><button>Testanmeldung fortsetzen</button></form>') };
      }
    }
    if (entry.method === "POST" && url.pathname === "/login/microsoft" && scenario.session.mode === "interactive") {
      request.resume();
      return signIn(entry.arrivedAtMs);
    }
    if (!sessionId) {
      return { status: 404 };
    }
    const active = session;
    if (!active || active.id !== sessionId || entry.arrivedAtMs >= active.expiresAtMs) {
      request.resume();
      return redirect("/login/keycloak");
    }
    if (read && url.pathname === sessionPath(active.id)) {
      return { status: 200, body: studyPlanPage(scenario.planPoints, `studium_${active.id}`) };
    }
    if (url.pathname !== `${sessionPath(active.id)}DLVO`) {
      return { status: 404 };
    }
    const planPoint = scenario.planPoints.find(({ sppId }) => sppId === url.searchParams.get("SPP"));
    if (!planPoint) {
      return { status: 404 };
    }
    if (entry.method === "POST") {
      return submit(request, active, planPoint, entry);
    }
    if (entry.method === "HEAD") {
      return { status: 200 };
    }
    if (entry.method === "GET") {
      const relative = entry.relativeToOpeningMs;
      if (relative >= 0 && relative < scenario.faults.busyPageSec * 1000) {
        active.forms.delete(planPoint.sppId);
        return { status: 200, body: document("<p>Bitte warten …</p>") };
      }
      return { status: 200, body: showCourses(active, planPoint, entry) };
    }
    return { status: 405 };
  }

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const arrivedAtMs = serverNowMs();
    const url = new URL(request.url ?? "/", `http://${loopback}`);
    const sessionId = /^\/kdcs\/fake\/([^/]+)\//.exec(url.pathname)?.[1] ?? null;
    const entry: RequestRecord = {
      method: request.method ?? "GET",
      path: url.pathname + url.search,
      sessionId,
      arrivedAtMs,
      relativeToOpeningMs: arrivedAtMs - opensAtMs,
    };
    requests.push(entry);

    const reply = await route(request, url, sessionId, entry);
    const delay = requestDelayMs(scenario.latency, entry.relativeToOpeningMs, random);
    if (delay > 0) {
      await sleep(delay);
    }
    writeReply(response, reply, serverNowMs(), entry.method === "HEAD");
  }

  const handleRequest: RequestListener = (request, response) => {
    void respond(request, response).catch(() => {
      if (response.headersSent) {
        response.destroy();
      } else {
        writeReply(response, { status: 500 }, serverNowMs(), request.method === "HEAD");
      }
    });
  };

  return {
    handleRequest,
    opensAtMs,
    getRequests: () => requests.map((entry) => ({ ...entry })),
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
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
