import { createServer, Server, type Server as HttpServer } from "node:http";
import { Duplex } from "node:stream";
import { expect, test, vi } from "vitest";
import { createFakeLpis, startFakeLpis } from "../../fakelpis/server.js";
import { standardScenario, type Scenario } from "../../fakelpis/scenario.js";

const initialClientTime = Date.UTC(2026, 11, 3, 15, 25);
const noLatency = { normalMs: [0, 0], atOpeningMs: [0, 0], spikeSec: 0 };
const testScenario = { ...standardScenario, latency: noLatency };

interface Response {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Führt den Node-HTTP-Parser über einen Speicherstream aus. */
async function exchange(server: HttpServer, path: string, method: string, body: string): Promise<Response> {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  const finished = new Promise<void>((resolve, reject) => {
    socket.once("finish", resolve);
    socket.once("error", reject);
  });

  const transportHeaders = method === "POST"
    ? `Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`
    : "";
  server.emit("connection", socket);
  socket.push(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${transportHeaders}\r\n${body}`);
  try {
    await finished;
  } finally {
    socket.destroy();
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const separator = raw.indexOf("\r\n\r\n");
  const [statusLine, ...headerLines] = raw.slice(0, separator).split("\r\n");
  const headers = Object.fromEntries(headerLines.map((line) => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
  }));
  return { status: Number(statusLine.split(" ")[1]), headers, body: raw.slice(separator + 4) };
}

function setup(scenario: Scenario = testScenario) {
  let time = initialClientTime;
  const delays: number[] = [];
  const fake = createFakeLpis({
    scenario,
    nowMs: () => time,
    random: () => 0.5,
    sleep: async (ms) => {
      delays.push(ms);
      time += ms;
    },
  });
  const http = createServer(fake.handleRequest);
  return {
    ...fake,
    delays,
    moveTo: (relativeMs: number) => {
      time = fake.opensAtMs + relativeMs - scenario.serverClockOffsetMs;
    },
    request: (path: string, method = "GET", body = "") => exchange(http, path, method, body),
  };
}

async function login(fake: ReturnType<typeof setup>): Promise<string> {
  const start = await fake.request("/lpis");
  expect(start.status).toBe(303);
  expect(start.headers.location).toBe("/login/keycloak");
  const provider = await fake.request(start.headers.location);
  expect(provider.headers.location).toBe("/login/microsoft");
  const signedIn = await fake.request(provider.headers.location);
  expect(signedIn.status).toBe(303);
  expect(signedIn.headers.location).toMatch(/^\/kdcs\/fake\/[a-f0-9]{32}\/$/);
  return signedIn.headers.location;
}

function courses(basePath: string): string {
  return `${basePath}DLVO?SPP=900001`;
}

function parseForm(html: string, lv: string): URLSearchParams {
  const form = html.match(new RegExp(`<form name="[^"]+_${lv}"[^>]*>([\\s\\S]*?)</form>`))?.[1];
  if (!form) {
    throw new Error(`Formular für synthetische LV ${lv} fehlt`);
  }
  const fields = new URLSearchParams();
  for (const match of form.matchAll(/<input type="(?:hidden|submit)" name="([^"]+)" value="([^"]+)"/g)) {
    fields.append(match[1], match[2]);
  }
  return fields;
}

test("stiller Login erzeugt einen Studienplan und ersetzt die alte Session", async () => {
  const fake = setup();
  const first = await login(fake);
  const plan = await fake.request(first);
  expect(plan.status).toBe(200);
  expect(plan.body).toContain('name="ea_stupl"');
  expect(plan.body).toMatch(/<select name="studium_[a-f0-9]{32}"/);
  expect(plan.body).toContain('href="DLVO?SPP=900001"');
  const second = await login(fake);
  expect(second).not.toBe(first);
  expect((await fake.request(courses(first))).headers.location).toBe("/login/keycloak");
  expect((await fake.request(second)).status).toBe(200);
});

test("interaktiver Testlogin wartet auf Bestätigung, die Session läuft ab", async () => {
  const fake = setup({ ...testScenario, session: { mode: "interactive", ttlSec: 1 } });
  fake.moveTo(-2_000);
  const page = await fake.request("/login/microsoft");
  expect(page.body).toContain("Testanmeldung fortsetzen");
  expect(page.headers.location).toBeUndefined();
  const loginResponse = await fake.request("/login/microsoft", "POST");
  expect(loginResponse.status).toBe(303);
  const path = loginResponse.headers.location;
  fake.moveTo(-1_001);
  expect((await fake.request(path)).status).toBe(200);
  fake.moveTo(-1_000);
  expect((await fake.request(path)).headers.location).toBe("/login/keycloak");
});

test("ein vor der Öffnung geladenes Formular bleibt gesperrt", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  fake.moveTo(-0.25);
  const closed = await fake.request(path);
  expect(closed.body).toContain('class="timestamp"><span>ab ');
  expect(closed.body).toContain('value="anmelden" disabled');
  const fields = parseForm(closed.body, "9001");
  fake.moveTo(0);
  const result = await fake.request(path, "POST", fields.toString());
  expect(result.status).toBe(409);
  expect(fake.getRequests().at(-1)?.rejection).toBe("locked");
  const open = await fake.request(path);
  expect(open.body).toContain('value="anmelden">');
  expect(open.body).toContain('value="eintragen">');
});

test("HEAD lädt kein Formular und ein POST ohne Seitenabruf wird gezählt", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  fake.moveTo(0);
  expect((await fake.request(path, "HEAD")).status).toBe(200);
  const body = new URLSearchParams({ lv: "9001", action: "anmelden", seed: "DEMO-SEED" });
  expect((await fake.request(path, "POST", body.toString())).status).toBe(409);
  expect(fake.getRequests().at(-1)?.rejection).toBe("no-form");
});

test("frische Formulare wechseln Seed und Feldnamen und veraltete POSTs werden gezählt", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  fake.moveTo(1);
  const old = parseForm((await fake.request(path)).body, "9001");
  const fresh = parseForm((await fake.request(path)).body, "9001");
  expect(old.get("seed")).not.toBe(fresh.get("seed"));
  const oldHidden = [...old.keys()].find((key) => key.startsWith("f_"));
  const newHidden = [...fresh.keys()].find((key) => key.startsWith("f_"));
  expect(oldHidden).toBeDefined();
  expect(newHidden).toBeDefined();
  expect(oldHidden).not.toBe(newHidden);
  expect((await fake.request(path, "POST", old.toString())).status).toBe(409);
  expect(fake.getRequests().filter(({ rejection }) => rejection === "stale-form")).toHaveLength(1);

  const incomplete = new URLSearchParams(fresh);
  incomplete.delete(newHidden!);
  expect((await fake.request(path, "POST", incomplete.toString())).status).toBe(400);
  incomplete.delete("seed");
  expect((await fake.request(path, "POST", incomplete.toString())).status).toBe(400);
  expect(fake.getRequests().slice(-2).map(({ rejection }) => rejection)).toEqual(["invalid-form", "missing-fields"]);

  const registered = await fake.request(path, "POST", fresh.toString());
  expect(registered.body).toContain("Testanmeldung erfolgreich.");
  expect(registered.body).toContain('value="abmelden"');
  expect((await fake.request(path, "POST", fresh.toString())).status).toBe(409);
  expect(fake.getRequests().filter(({ rejection }) => rejection === "stale-form")).toHaveLength(2);
});

test("Warteliste und Austrageformular sind sichtbar, Abmeldung und Austragen werden abgelehnt", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  fake.moveTo(0);
  const initial = await fake.request(path);
  const seat = await fake.request(path, "POST", parseForm(initial.body, "9001").toString());
  const waiting = await fake.request(path, "POST", parseForm(seat.body, "9002").toString());
  expect(waiting.body).toContain('name="WLDEL_9002"');
  expect(waiting.body).toContain('value="austragen"');
  expect(waiting.body).toContain("aktuelle Wartelistenposition");
  for (const lv of ["9001", "9002"]) {
    expect((await fake.request(path, "POST", parseForm(waiting.body, lv).toString())).status).toBe(403);
  }
  expect(fake.getRequests().filter(({ rejection }) => rejection === "forbidden-action")).toHaveLength(2);
});

test("der Zähler erfasst die Ankunft vor der Antwortlatenz relativ zur Öffnung", async () => {
  const fake = setup({ ...testScenario, latency: { normalMs: [10, 10], atOpeningMs: [30, 30], spikeSec: 2 } });
  const base = await login(fake);
  const path = courses(base);
  expect(fake.opensAtMs % 60_000).toBe(0);
  fake.moveTo(-12.125);
  const before = await fake.request(path);
  fake.moveTo(17.375);
  const after = await fake.request(path);
  expect(before.body).toContain('value="anmelden" disabled');
  expect(after.body).toContain('value="anmelden">');
  expect(fake.delays.slice(-2)).toEqual([10, 30]);
  expect(fake.getRequests().slice(-2)).toEqual([
    { method: "GET", path, sessionId: base.split("/")[3], arrivedAtMs: fake.opensAtMs - 12.125, relativeToOpeningMs: -12.125 },
    { method: "GET", path, sessionId: base.split("/")[3], arrivedAtMs: fake.opensAtMs + 17.375, relativeToOpeningMs: 17.375 },
  ]);
});

test("HEAD liefert die verschobene Serverzeit in ganzen HTTP-Sekunden", async () => {
  const fake = setup({ ...testScenario, serverClockOffsetMs: 2_350 });
  const response = await fake.request("/", "HEAD");
  expect(response.status).toBe(200);
  expect(response.body).toBe("");
  expect(response.headers.date).toBe(new Date(initialClientTime + 2_350).toUTCString());
  expect(fake.getRequests()[0].arrivedAtMs).toBe(initialClientTime + 2_350);
});

test("das Szenario steuert Warteseite, Dialog und erste simulierte Ablehnung", async () => {
  const fake = setup({
    ...testScenario,
    faults: { busyPageSec: 1, dialogOnRegister: true, rejectFirstClicks: { "9001": 1 } },
  });
  const path = courses(await login(fake));
  fake.moveTo(0);
  expect((await fake.request(path)).body).toContain("Bitte warten");
  fake.moveTo(1_000);
  const open = await fake.request(path);
  expect(open.body).toContain("Testanmeldung bestätigen?");
  const rejected = await fake.request(path, "POST", parseForm(open.body, "9001").toString());
  expect(rejected.status).toBe(503);
  expect(fake.getRequests().at(-1)?.rejection).toBe("simulated-rejection");
  const accepted = await fake.request(path, "POST", parseForm(rejected.body, "9001").toString());
  expect(accepted.body).toContain("Testanmeldung erfolgreich.");
});

test("der Server übergibt ausschließlich Loopback und einen freien Port an Node", async () => {
  const blocked = new Error("Bind-Probe beendet");
  const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(() => {
    throw blocked;
  });
  try {
    await expect(startFakeLpis()).rejects.toBe(blocked);
    expect(listen).toHaveBeenCalledOnce();
    expect(listen).toHaveBeenCalledWith(0, "127.0.0.1", expect.any(Function));
  } finally {
    listen.mockRestore();
  }
});

test("der TCP-Listener bindet an 127.0.0.1, beantwortet HEAD und lässt sich beenden", async (context) => {
  const fake = await startFakeLpis({ scenario: testScenario }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EPERM" && error.syscall === "listen") {
      context.skip("Sandbox verweigert TCP-Bind an 127.0.0.1");
    }
    throw error;
  });
  console.log(`Fake-LPIS TCP ${fake.address}:${fake.port}, PID ${process.pid}`);
  try {
    expect(fake.address).toBe("127.0.0.1");
    expect(fake.port).toBeGreaterThan(0);
    expect(fake.baseUrl).toBe(`http://127.0.0.1:${fake.port}`);
    const response = await fetch(fake.baseUrl, { method: "HEAD", signal: AbortSignal.timeout(2000) });
    expect(response.status).toBe(200);
  } finally {
    await Promise.all([fake.close(), fake.close()]);
    console.log(`Fake-LPIS TCP ${fake.address}:${fake.port} beendet`);
  }
});
