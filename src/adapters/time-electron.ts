import { createSocket, type SocketType } from "node:dgram";
import { isIP } from "node:net";
import { clockConfig } from "../core/config.js";
import { probeUrl, type ClockProbe } from "../core/clock/clock-probe.js";
import type { ClockTransport } from "../core/clock/clock-service.js";
import type { Clock, HttpDateSample, NtpSample, OperationLimit, Result, WithinLimit } from "../core/ports.js";
import { createSntpRequest, parseSntpResponse, type SntpRequest } from "./sntp-packet.js";

const coursePartition = "persist:wu";
const ntpPort = 123;
const maxTimerDelay = 2 ** 31 - 1;

type ResponseHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

interface ClockHttpResponse {
  readonly statusCode: number;
  readonly headers: ResponseHeaders;
  on(event: "error", listener: () => void): void;
}

interface ClockHttpRequest {
  once(event: "response", listener: (response: ClockHttpResponse) => void): void;
  once(event: "redirect", listener: (status: number, method: string, url: string, headers: ResponseHeaders) => void): void;
  once(event: "login", listener: (info: unknown, cancel: () => void) => void): void;
  once(event: "close", listener: () => void): void;
  on(event: "error", listener: () => void): void;
  end(): void;
  abort(): void;
}

export interface ElectronClockHttp<BrowserSession> {
  fromPartition(partition: string): BrowserSession;
  request(options: {
    url: string;
    method: "HEAD";
    session: BrowserSession;
    credentials: "include";
    redirect: "manual";
    cache: "no-store";
  }): ClockHttpRequest;
}

interface ClockUdpSocket {
  on(event: "error", listener: () => void): void;
  once(event: "close", listener: () => void): void;
  once(event: "message", listener: (packet: Uint8Array) => void): void;
  connect(port: number, host: string, ready: () => void): void;
  send(packet: Uint8Array, callback: (error: Error | null) => void): void;
  close(): void;
}

export interface ElectronTimeOptions {
  /** Standard aus der zentralen Konfiguration (`clockConfig.httpTimeoutMs`, P-004, PR-28 A1). */
  readonly httpTimeoutMs?: number;
  /** Standard aus der zentralen Konfiguration (`clockConfig.ntpTimeoutMs`). */
  readonly ntpTimeoutMs?: number;
  readonly openSocket?: (type: SocketType) => ClockUdpSocket;
}

function readHttpDate(headers: ResponseHeaders): number | undefined {
  const values = headers.date;
  const value = typeof values === "string" ? values : values?.length === 1 ? values[0] : undefined;
  if (value === undefined) {
    return undefined;
  }
  const timestamp = Date.parse(value);
  // IMF-fixdate ist das Format des Date-Headers. Date.parse allein akzeptiert auch Bruchstücke.
  return Number.isFinite(timestamp) && new Date(timestamp).toUTCString() === value ? timestamp / 1000 : undefined;
}

/** Der Main-Prozess übergibt Electron-Session und net.request sowie dieselbe Engine-Uhr wie an den ClockService. */
export function createElectronTimeTransport<BrowserSession>(
  clock: Pick<Clock, "now">,
  http: ElectronClockHttp<BrowserSession>,
  {
    httpTimeoutMs = clockConfig.httpTimeoutMs,
    ntpTimeoutMs = clockConfig.ntpTimeoutMs,
    openSocket = createSocket,
  }: ElectronTimeOptions = {},
): ClockTransport {
  for (const timeout of [httpTimeoutMs, ntpTimeoutMs]) {
    // PR-28 A1: höchstens transportTimeoutMaxMs (3 s), sonst reicht der FINAL_SYNC-Vorlauf nicht (laut, nie still).
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > Math.min(maxTimerDelay, clockConfig.transportTimeoutMaxMs)) {
      throw new RangeError("Invalid clock transport timeout");
    }
  }

  /**
   * LB-CLK1 (D-207), LB-CLK2 (PR-43 A2): Das Restbudget ist Pflicht. Eine Stichprobe endet spätestens nach dem kleineren
   * aus eigener Zeitgrenze und Restbudget; ohne Restbudget startet keine Anfrage (laut `timeout`, nie still). Eine
   * erfolgreiche Stichprobe trägt als Empfangsbeleg genau das übergebene `limit`.
   */
  const within = (own: number, limit: OperationLimit): number | null => {
    const budget = Math.floor(limit.budgetMs);
    return Number.isFinite(budget) && budget < 1 ? null : Math.min(own, Number.isFinite(budget) ? budget : own);
  };

  return {
    measureHttpDate<L extends OperationLimit>(probe: ClockProbe, limit: L): Promise<Result<WithinLimit<HttpDateSample, L>>> {
      const timeoutMs = within(httpTimeoutMs, limit);
      if (timeoutMs === null) return Promise.resolve({ ok: false, error: { code: "timeout", details: "http-date-deadline" } });
      return new Promise((resolve) => {
        let request: ClockHttpRequest | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let finished = false;
        let t0 = Number.NaN;
        const finish = (result: Result<HttpDateSample>): void => {
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            resolve(result.ok ? { ok: true, value: { ...result.value, limit } } : result);
          }
        };
        const receive = (t1: number, status: number, headers: ResponseHeaders): void => {
          if (finished) {
            return;
          }
          if (status < 200 || status >= 400) {
            finish({ ok: false, error: { code: "unavailable", details: "http-date-status" } });
            return;
          }
          const server = readHttpDate(headers);
          if (server === undefined) {
            finish({ ok: false, error: { code: "unavailable", details: "http-date-header" } });
          } else if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) {
            finish({ ok: false, error: { code: "invalid-state", details: "http-date-clock" } });
          } else {
            finish({ ok: true, value: { t0, t1, server } });
          }
        };
        const fail = (): void => finish({ ok: false, error: { code: "io", details: "http-date-request" } });
        const abort = (): void => {
          try {
            request?.abort();
          } catch {
            // Der Transportfehler steht bereits fest.
          }
        };

        try {
          const origin = URL.parse(probe.origin);
          if (origin === null || origin.origin !== probe.origin || !/^https?:$/.test(origin.protocol) ||
              probe.method !== "HEAD" || probe.path !== "/") {
            finish({ ok: false, error: { code: "invalid-state", details: "http-date-probe" } });
            return;
          }
          request = http.request({
            url: probeUrl(probe),
            method: probe.method,
            session: http.fromPartition(coursePartition),
            credentials: "include",
            redirect: "manual",
            cache: "no-store",
          });
          request.on("error", fail);
          request.once("close", fail);
          request.once("login", (_info, cancel) => {
            fail();
            try {
              cancel();
            } catch {
              abort();
            }
          });
          request.once("response", (response) => {
            const t1 = clock.now();
            response.on("error", fail);
            receive(t1, response.statusCode, response.headers);
          });
          // Electron liefert die Header der ursprünglichen Antwort; ohne followRedirect endet die Anfrage hier.
          request.once("redirect", (statusCode, _method, _url, headers) => receive(clock.now(), statusCode, headers));
          timer = setTimeout(() => {
            finish({ ok: false, error: { code: "timeout", details: "http-date" } });
            abort();
          }, timeoutMs);
          t0 = clock.now();
          request.end();
        } catch {
          fail();
          abort();
        }
      });
    },

    measureNtp<L extends OperationLimit>(server: string, limit: L): Promise<Result<WithinLimit<NtpSample, L>>> {
      const timeoutMs = within(ntpTimeoutMs, limit);
      if (timeoutMs === null) return Promise.resolve({ ok: false, error: { code: "timeout", details: "ntp-deadline" } });
      return new Promise((resolve) => {
        let socket: ClockUdpSocket;
        try {
          socket = openSocket(isIP(server) === 6 ? "udp6" : "udp4");
        } catch {
          resolve({ ok: false, error: { code: "io", details: "ntp-socket" } });
          return;
        }

        let request: SntpRequest | undefined;
        let finished = false;
        const finish = (result: Result<NtpSample>): void => {
          if (finished) {
            return;
          }
          finished = true;
          clearTimeout(timer);
          resolve(result.ok ? { ok: true, value: { ...result.value, limit } } : result);
          try {
            socket.close();
          } catch {
            // Ein Socket, dessen Verbindung nicht zustande kam, kann bereits geschlossen sein.
          }
        };
        const fail = (): void => finish({ ok: false, error: { code: "io", details: "ntp-socket" } });
        const timer = setTimeout(() => finish({ ok: false, error: { code: "timeout", details: "ntp" } }), timeoutMs);
        socket.on("error", fail);
        socket.once("close", fail);
        socket.once("message", (packet) => {
          if (finished || request === undefined) {
            return;
          }
          const parsed = parseSntpResponse(packet, request, clock.now());
          finish(parsed.ok ? parsed : { ok: false, error: { code: "unavailable", details: parsed.error.code } });
        });
        try {
          // Ein verbundener UDP-Socket akzeptiert nur Datagramme des ausgewählten Servers und Ports.
          socket.connect(ntpPort, server, () => {
            if (finished) {
              return;
            }
            try {
              const created = createSntpRequest(clock.now());
              if (!created.ok) {
                finish({ ok: false, error: { code: "invalid-state", details: created.error.code } });
                return;
              }
              request = created.value;
              socket.send(request.packet, (error) => {
                if (error) {
                  fail();
                }
              });
            } catch {
              fail();
            }
          });
        } catch {
          fail();
        }
      });
    },
  };
}
