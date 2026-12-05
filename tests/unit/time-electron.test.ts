import { EventEmitter } from "node:events";
import type { net, Session, session } from "electron";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { createElectronTimeTransport, type ElectronClockHttp } from "../../src/adapters/time-electron.js";
import { clockProbeFor, type ClockProbe } from "../../src/core/clock/clock-probe.js";
import { clockConfig } from "../../src/core/config.js";
import { OPEN_LIMIT } from "../gemeinsam/frist.js";

const timeouts = { httpTimeoutMs: 200, ntpTimeoutMs: 300 };
const course = "http://127.0.0.1:8123/kdcs/i/test/DLVO?SPP=1";
const date = "Tue, 01 Jan 2030 00:00:00 GMT";
const unixSeconds = 1_893_456_000;

class FakeResponse extends EventEmitter<{ error: [Error] }> {
  constructor(readonly statusCode: number, readonly headers: Record<string, string | string[]>) {
    super();
  }
}

class FakeHead extends EventEmitter<{
  response: [FakeResponse];
  redirect: [number, string, string, Record<string, string[]>];
  login: [unknown, () => void];
  error: [Error];
  close: [];
}> {
  readonly end = vi.fn();
  readonly abort = vi.fn(() => this.emit("close"));
}

class FakeSocket extends EventEmitter<{ error: [Error]; close: []; message: [Uint8Array] }> {
  readonly close = vi.fn(() => this.emit("close"));
  readonly connect = vi.fn<(port: number, host: string, ready: () => void) => void>();
  readonly send = vi.fn<(packet: Uint8Array, callback: (error: Error | null) => void) => void>();

  ready(): void {
    this.connect.mock.lastCall?.[2]();
  }

  respond({ wrongOriginate = false, kiss = false } = {}): void {
    const sent = this.send.mock.lastCall?.[0];
    if (!sent) throw new Error("Keine SNTP-Anfrage");
    const packet = new Uint8Array(48);
    packet[0] = (4 << 3) | 4;
    packet[1] = kiss ? 0 : 1;
    if (kiss) packet.set(Buffer.from("RATE"), 12);
    const view = new DataView(packet.buffer);
    const transmit = new DataView(sent.buffer, sent.byteOffset, sent.byteLength).getBigUint64(40);
    view.setBigUint64(24, transmit + BigInt(wrongOriginate));
    view.setBigUint64(32, transmit + 3n * 2n ** 28n);
    view.setBigUint64(40, transmit + 4n * 2n ** 28n);
    this.emit("message", packet);
  }
}

function harness() {
  let now = unixSeconds;
  const clock = { now: () => now };
  const courseSession = {};
  const head = new FakeHead();
  const socket = new FakeSocket();
  const fromPartition = vi.fn<(partition: string) => object>().mockReturnValue(courseSession);
  const request = vi.fn<ElectronClockHttp<object>["request"]>().mockReturnValue(head);
  const openSocket = vi.fn(() => socket);
  const transport = createElectronTimeTransport(clock, { fromPartition, request }, { ...timeouts, openSocket });
  return { transport, head, socket, fromPartition, request, courseSession, openSocket, advance(seconds: number) { now += seconds; } };
}

afterEach(() => vi.useRealTimers());

test("Electron Session und net.request passen zum Port des Main-Prozesses", () => {
  const bindHttp = (electronNet: typeof net, electronSession: typeof session): ElectronClockHttp<Session> => ({
    fromPartition: (partition) => electronSession.fromPartition(partition),
    request: (options) => electronNet.request(options),
  });
  expectTypeOf(bindHttp).returns.toEqualTypeOf<ElectronClockHttp<Session>>();
});

describe("HTTP-Date", () => {
  test("HEAD gegen den Kurs-Ursprung über die Kurs-Session, t0 vor end und t1 bei den Headern", async () => {
    const h = harness();
    h.fromPartition.mockImplementation(() => { h.advance(4); return h.courseSession; });
    const sample = h.transport.measureHttpDate(clockProbeFor(course), OPEN_LIMIT);
    h.advance(0.125);
    const response = new FakeResponse(200, { date: [date] });
    h.head.emit("response", response);
    h.advance(20);

    expect(h.fromPartition).toHaveBeenCalledExactlyOnceWith("persist:wu");
    expect(h.request).toHaveBeenCalledExactlyOnceWith({
      url: "http://127.0.0.1:8123/", method: "HEAD", session: h.courseSession,
      credentials: "include", redirect: "manual", cache: "no-store",
    });
    expect(h.head.end).toHaveBeenCalledTimes(1);
    expect(await sample).toEqual({ ok: true, value: { t0: unixSeconds + 4, t1: unixSeconds + 4.125, server: unixSeconds, limit: OPEN_LIMIT } });
  });

  test("nutzt Date der ursprünglichen Weiterleitung ohne Request zum Ziel", async () => {
    const h = harness();
    const sample = h.transport.measureHttpDate(clockProbeFor(course), OPEN_LIMIT);
    h.advance(0.25);
    h.head.emit("redirect", 302, "HEAD", "https://login.example.invalid/", { date: [date] });
    h.head.emit("close");

    expect(await sample).toEqual({ ok: true, value: { t0: unixSeconds, t1: unixSeconds + 0.25, server: unixSeconds, limit: OPEN_LIMIT } });
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  test.each<[number, Record<string, string | string[]>]>([
    [200, {}],
    [200, { date: "0" }],
    [200, { date: [date, date] }],
    [503, { date }],
  ])("verwirft unbrauchbare Date-Antworten (Status %i)", async (status, headers) => {
    const h = harness();
    const sample = h.transport.measureHttpDate(clockProbeFor(course), OPEN_LIMIT);
    h.head.emit("response", new FakeResponse(status, headers));
    expect(await sample).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  test("ungültiger Messursprung startet keine Anfrage", async () => {
    const h = harness();
    const sample = await h.transport.measureHttpDate({ origin: "http://127.0.0.1/extra", method: "HEAD", path: "/" }, OPEN_LIMIT);
    expect(sample).toMatchObject({ ok: false, error: { code: "invalid-state" } });
    expect(h.request).not.toHaveBeenCalled();
  });

  test("verwirft eine Date-Stichprobe, wenn der Header-Zeitpunkt vor dem Versand liegt", async () => {
    const h = harness();
    const sample = h.transport.measureHttpDate(clockProbeFor(course), OPEN_LIMIT);
    h.advance(-0.125);
    h.head.emit("response", new FakeResponse(200, { date }));

    expect(await sample).toEqual({ ok: false, error: { code: "invalid-state", details: "http-date-clock" } });
  });

  test("weist abweichende Methode und abweichenden Pfad jeweils vor der HTTP-Anfrage ab", async () => {
    const probe = clockProbeFor(course);
    const invalidProbes = [{ ...probe, method: "GET" }, { ...probe, path: "/extra" }];
    for (const invalid of invalidProbes) {
      const h = harness();
      h.head.end.mockImplementation(() => { h.head.emit("response", new FakeResponse(200, { date })); });
      // Simuliert eine ungültige Laufzeiteingabe jenseits der ClockProbe-Typgrenze.
      const sample = await h.transport.measureHttpDate(invalid as ClockProbe, OPEN_LIMIT);
      expect(sample, `${invalid.method} ${invalid.path}`).toEqual({
        ok: false, error: { code: "invalid-state", details: "http-date-probe" },
      });
      expect(h.request).not.toHaveBeenCalled();
    }
  });

  test("bricht einen Timeout ab und beobachtet späte Fehler", async () => {
    vi.useFakeTimers();
    const h = harness();
    const sample = h.transport.measureHttpDate(clockProbeFor(course), OPEN_LIMIT);
    await vi.advanceTimersByTimeAsync(timeouts.httpTimeoutMs);
    h.head.emit("error", new Error("nach Abbruch"));

    expect(await sample).toEqual({ ok: false, error: { code: "timeout", details: "http-date" } });
    expect(h.head.abort).toHaveBeenCalledTimes(1);
  });

  test("Netzfehler und Proxy-Authentifizierung liefern Fehler ohne Zugangsdaten", async () => {
    const first = harness();
    const failed = first.transport.measureHttpDate(clockProbeFor(course), OPEN_LIMIT);
    first.head.emit("error", new Error("Verbindung fehlgeschlagen"));
    expect(await failed).toMatchObject({ ok: false, error: { code: "io" } });

    const second = harness();
    const requiresLogin = second.transport.measureHttpDate(clockProbeFor(course), OPEN_LIMIT);
    const cancel = vi.fn();
    second.head.emit("login", {}, cancel);
    expect(await requiresLogin).toMatchObject({ ok: false, error: { code: "io" } });
    expect(cancel).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("SNTP", () => {
  test("verbindet UDP zu Port 123 und misst zwischen Absenden und Datagramm-Empfang", async () => {
    const h = harness();
    const sample = h.transport.measureNtp("127.0.0.1", OPEN_LIMIT);
    expect(h.openSocket).toHaveBeenCalledExactlyOnceWith("udp4");
    expect(h.socket.connect).toHaveBeenCalledExactlyOnceWith(123, "127.0.0.1", expect.any(Function));
    h.advance(3);
    h.socket.ready();
    expect(h.socket.send.mock.lastCall?.[0][0]).toBe(0x23);
    h.advance(0.25);
    h.socket.respond();

    expect(await sample).toEqual({ ok: true, value: { offset: 0.09375, rtt: 0.1875, limit: OPEN_LIMIT } });
    expect(h.socket.close).toHaveBeenCalledTimes(1);
  });

  test.each([
    [{ wrongOriginate: true }, "originate-mismatch"],
    [{ kiss: true }, "kiss-o-death"],
  ] as const)("weist eine unbrauchbare SNTP-Antwort ab (%s)", async (response, details) => {
    const h = harness();
    const sample = h.transport.measureNtp("::1", OPEN_LIMIT);
    expect(h.openSocket).toHaveBeenCalledExactlyOnceWith("udp6");
    h.socket.ready();
    h.advance(1);
    h.socket.respond(response);
    expect(await sample).toEqual({ ok: false, error: { code: "unavailable", details } });
    expect(h.socket.close).toHaveBeenCalledTimes(1);
  });

  test("UDP-Timeout umfasst auch DNS bzw. connect und verhindert einen späten Versand", async () => {
    vi.useFakeTimers();
    const h = harness();
    const sample = h.transport.measureNtp("127.0.0.1", OPEN_LIMIT);
    await vi.advanceTimersByTimeAsync(timeouts.ntpTimeoutMs);
    h.socket.ready();
    h.socket.emit("error", new Error("nach Timeout"));

    expect(await sample).toEqual({ ok: false, error: { code: "timeout", details: "ntp" } });
    expect(h.socket.send).not.toHaveBeenCalled();
    expect(h.socket.close).toHaveBeenCalledTimes(1);
  });

  test("gesendete SNTP-Anfrage ohne Antwort endet mit Timeout und schließt den Socket", async () => {
    vi.useFakeTimers();
    const h = harness();
    const sample = h.transport.measureNtp("127.0.0.1", OPEN_LIMIT);
    h.socket.ready();
    expect(h.socket.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(timeouts.ntpTimeoutMs);

    expect(await sample).toEqual({ ok: false, error: { code: "timeout", details: "ntp" } });
    expect(h.socket.close).toHaveBeenCalledTimes(1);
  });

  test("UDP-Sendefehler liefert io und schließt genau einmal", async () => {
    const h = harness();
    const sample = h.transport.measureNtp("127.0.0.1", OPEN_LIMIT);
    h.socket.ready();
    h.socket.send.mock.lastCall?.[1](new Error("Sendung fehlgeschlagen"));
    expect(await sample).toEqual({ ok: false, error: { code: "io", details: "ntp-socket" } });
    expect(h.socket.close).toHaveBeenCalledTimes(1);
  });
});

describe("PR-28 A1: Transport-Zeitgrenzen aus der zentralen Konfiguration", () => {
  const http = { fromPartition: vi.fn(), request: vi.fn() } as unknown as ElectronClockHttp<Session>;
  const clock = { now: () => 0 };

  test("ohne Optionen gelten clockConfig.httpTimeoutMs/ntpTimeoutMs (≤ 3 s)", () => {
    expect(clockConfig.httpTimeoutMs).toBeLessThanOrEqual(3_000);
    expect(clockConfig.ntpTimeoutMs).toBeLessThanOrEqual(3_000);
    expect(() => createElectronTimeTransport(clock, http)).not.toThrow();
  });

  test("Zeitgrenze über 3 s → laut abgelehnt (RangeError), auch bei ausdrücklicher Option", () => {
    expect(() => createElectronTimeTransport(clock, http, { httpTimeoutMs: 3_001 })).toThrow(RangeError);
    expect(() => createElectronTimeTransport(clock, http, { ntpTimeoutMs: 3_001 })).toThrow(RangeError);
    expect(() => createElectronTimeTransport(clock, http, { httpTimeoutMs: 3_000, ntpTimeoutMs: 3_000 })).not.toThrow();
  });
});

describe("LB-INT10 (LB-CLK1, D-207): Restbudget des Aufrufers", () => {
  test("Restbudget kleiner als die eigene Zeitgrenze → Abbruch nach dem Restbudget", async () => {
    vi.useFakeTimers();
    const h = harness();
    const sample = h.transport.measureHttpDate(clockProbeFor(course), { budgetMs: 50, reason: "final-sync" });
    await vi.advanceTimersByTimeAsync(50);
    expect(await sample).toEqual({ ok: false, error: { code: "timeout", details: "http-date" } });
    expect(h.head.abort).toHaveBeenCalledTimes(1);
    const ntp = h.transport.measureNtp("127.0.0.1", { budgetMs: 60, reason: "final-sync" });
    await vi.advanceTimersByTimeAsync(60);
    expect(await ntp).toEqual({ ok: false, error: { code: "timeout", details: "ntp" } });
  });

  test("ohne Restbudget → keine Anfrage, laut timeout", async () => {
    const h = harness();
    expect(await h.transport.measureHttpDate(clockProbeFor(course), { budgetMs: 0, reason: "measure" }))
      .toEqual({ ok: false, error: { code: "timeout", details: "http-date-deadline" } });
    expect(await h.transport.measureNtp("127.0.0.1", { budgetMs: 0, reason: "measure" }))
      .toEqual({ ok: false, error: { code: "timeout", details: "ntp-deadline" } });
    expect(h.request).not.toHaveBeenCalled();
    expect(h.openSocket).not.toHaveBeenCalled();
  });
});

test("LB-INT11 (LB-CLK2, PR-43 A2): Empfangsbeleg ist genau das übergebene Restbudget (Identität)", async () => {
  const h = harness();
  const limit = { budgetMs: 1_000, reason: "final-sync" } as const;
  const sample = h.transport.measureHttpDate(clockProbeFor(course), limit);
  h.head.emit("response", new FakeResponse(200, { date: [date] }));
  const result = await sample;
  expect(result.ok && result.value.limit).toBe(limit);
});
