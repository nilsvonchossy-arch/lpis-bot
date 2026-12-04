import { createServer, type Server as HttpServer } from "node:http";
import { Duplex } from "node:stream";
import { expect } from "vitest";
import { createFakeLpis } from "../../fakelpis/server.js";
import { standardScenario, type Scenario } from "../../fakelpis/scenario.js";

export const initialClientTime = Date.UTC(2026, 11, 3, 15, 25);
const noLatency = { normalMs: [0, 0], atOpeningMs: [0, 0], spikeSec: 0 };
export const testScenario = { ...standardScenario, latency: noLatency };

interface Response {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Führt den Node-HTTP-Parser über einen Speicherstream aus. */
export async function exchange(
  server: HttpServer,
  path: string,
  method: string,
  body: string,
  headers: Readonly<Record<string, string>>,
): Promise<Response> {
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
    socket.once("close", resolve);
    socket.once("error", reject);
  });

  const transportHeaders = method === "POST"
    ? `Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`
    : "";
  server.emit("connection", socket);
  const extra = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  socket.push(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${transportHeaders}${extra}\r\n${body}`);
  try {
    await finished;
  } finally {
    socket.destroy();
  }
  const raw = Buffer.concat(chunks);
  if (!raw.length) {
    return { status: 0, headers: {}, body: "" };
  }
  const separator = raw.indexOf("\r\n\r\n");
  const [statusLine, ...headerLines] = raw.subarray(0, separator).toString("utf8").split("\r\n");
  const responseHeaders = Object.fromEntries(headerLines.map((line) => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
  }));
  const responseBody = raw.subarray(separator + 4);
  return {
    status: Number(statusLine.split(" ")[1]),
    headers: responseHeaders,
    body: responseHeaders["transfer-encoding"] === "chunked" ? decodeChunks(responseBody) : responseBody.toString("utf8"),
  };
}

function decodeChunks(body: Buffer): string {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < body.length) {
    const headerEnd = body.indexOf("\r\n", offset);
    const size = Number.parseInt(body.subarray(offset, headerEnd).toString(), 16);
    if (headerEnd < offset || !Number.isFinite(size)) {
      throw new Error("Ungültige Chunk-Länge");
    }
    if (size === 0) {
      break;
    }
    const start = headerEnd + 2;
    chunks.push(body.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function setup(
  scenario: Scenario = testScenario,
  wait?: (milliseconds: number) => Promise<void>,
  startOptions: Omit<NonNullable<Parameters<typeof createFakeLpis>[0]>, "scenario" | "nowMs" | "sleep"> = {},
) {
  let time = initialClientTime;
  const delays: number[] = [];
  const fake = createFakeLpis({
    random: () => 0.5,
    ...startOptions,
    scenario,
    nowMs: () => time,
    sleep: async (ms) => {
      delays.push(ms);
      const wakeAt = time + ms;
      await wait?.(ms);
      time = Math.max(time, wakeAt);
    },
  });
  const http = createServer(fake.handleRequest);
  return {
    ...fake,
    delays,
    moveTo: (relativeMs: number) => {
      time = fake.opensAtMs + relativeMs - scenario.serverClockOffsetMs;
    },
    request: (path: string, method = "GET", body = "", headers: Readonly<Record<string, string>> = {}) =>
      exchange(http, path, method, body, headers),
  };
}

export async function login(fake: ReturnType<typeof setup>): Promise<string> {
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

export function courses(basePath: string, sppId = "900001"): string {
  return `${basePath}DLVO?SPP=${sppId}`;
}

export function parseForm(html: string, lv: string): URLSearchParams {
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
