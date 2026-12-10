import { describe, expect, test } from "vitest";
import { clockProbeFor, probeUrl, type ClockProbe } from "../../src/core/clock/clock-probe.js";
import { ClockService, type ClockTransport } from "../../src/core/clock/clock-service.js";
import { clockConfig } from "../../src/core/config.js";
import { deadlineAt, type EngineNotice, type Logger, type OperationLimit, type TimeTransport } from "../../src/core/ports.js";

const courseUrl = "https://lpis.fake.test/kdcs/abc/DLVO?SPP=900001";
const probe = clockProbeFor(courseUrl);
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
/** PR-43 A1: Messung ohne Grenze nur ausdrücklich (vorher implizit über den Standardwert). */
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/** Server mit Offset `offset` zur Engine-Uhr, symmetrischer RTT; stempelt in der Mitte. */
function transport(clock: JumpClock, state: { offset: number; rtt: number; ntp?: number | null; failHttp?: boolean }): TimeTransport & { http: number; probes: ClockProbe[]; sentAt: number[] } {
  const self = {
    http: 0,
    probes: [] as ClockProbe[],
    sentAt: [] as number[],
    async measureHttpDate<L extends OperationLimit>(target: ClockProbe, limit: L) {
      self.http += 1;
      self.probes.push(target);
      self.sentAt.push(clock.now());
      if (state.failHttp) {
        return { ok: false, error: { code: "io" } } as const;
      }
      const t0 = clock.now();
      clock.advance(state.rtt / 2);
      const server = Math.floor(clock.time + state.offset);
      clock.advance(state.rtt / 2);
      return { ok: true, value: { limit, t0, t1: clock.now(), server } } as const;
    },
    async measureNtp<L extends OperationLimit>(_server: string, limit: L) {
      return state.ntp === null || state.ntp === undefined
        ? ({ ok: false, error: { code: "unavailable" } } as const)
        : ({ ok: true, value: { limit, offset: state.ntp, rtt: 0.02 } } as const);
    },
  };
  return self;
}

describe("ClockService.measure", () => {
  test("Sekundenkanten-Messung engt die Serveruhr auf wenige Millisekunden ein (nur HTTP)", async () => {
    const clock = new JumpClock(1000.123);
    const fake = transport(clock, { offset: 2.3456, rtt: 0.2 });
    const events: string[] = [];
    const logger: Logger = { log: (event) => events.push(event) };
    const service = new ClockService(clock, fake, probe, [], logger);
    const sync = await service.measure(openDeadline);
    expect(sync.source).toBe("web");
    expect(Math.abs(sync.offset - 2.3456)).toBeLessThan(0.004);
    expect(sync.uncertainty).toBeLessThan(0.01);
    expect(fake.http).toBeGreaterThan(clockConfig.httpSamples);
    expect(fake.http).toBeLessThanOrEqual(clockConfig.httpSamples + clockConfig.edgeSamples);
    expect(events).toEqual(["clock.measured"]);
    expect(service.latest).toBe(sync);
  });

  test("NTP wird gegen die Serveruhr geprüft und übernommen", async () => {
    const clock = new JumpClock();
    const service = new ClockService(clock, transport(clock, { offset: -1.5, rtt: 0.05, ntp: -1.501 }), probe, ["a", "b"]);
    const sync = await service.measure(openDeadline);
    expect(sync.source).toBe("ntp");
    expect(sync.offset).toBeCloseTo(-1.501, 6);
  });

  test("ohne HTTP und NTP gilt die PC-Uhr mit Alarmwarnung", async () => {
    const clock = new JumpClock();
    const sync = await new ClockService(clock, transport(clock, { offset: 0, rtt: 0.05, failHttp: true }), probe, ["a"]).measure(openDeadline);
    expect(sync.source).toBe("local");
    expect(sync.warnings).toContain("local-fallback");
  });

  test("Drift-Check: zweite Messung mit verstellter Uhr warnt (K-7)", async () => {
    const clock = new JumpClock();
    const state = { offset: 0.4, rtt: 0.04 };
    const service = new ClockService(clock, transport(clock, state), probe);
    expect((await service.measure(openDeadline)).warnings).not.toContain("clock-drift");
    state.offset = 0.8;
    expect((await service.measure(openDeadline)).warnings).toContain("clock-drift");
  });

  test("current() nutzt Messungen jünger als 30 s und misst sonst neu", async () => {
    const clock = new JumpClock();
    const fake = transport(clock, { offset: 0, rtt: 0.04 });
    const service = new ClockService(clock, fake, probe);
    const first = await service.current(openDeadline);
    expect(await service.current(openDeadline)).toBe(first);
    clock.advance(clockConfig.maxSyncAge);
    expect(await service.current(openDeadline)).not.toBe(first);
  });
});

describe("Messziel und Stichproben (K2, D-037 Auflage 2)", () => {
  test("Grundstichproben: Anzahl und Abstand kommen aus der zentralen Konfiguration (K2)", async () => {
    expect(clockConfig.httpSamples).toBeGreaterThanOrEqual(12);
    expect(clockConfig.httpSamples).toBeLessThanOrEqual(16);
    expect(clockConfig.httpSpacing).toBeCloseTo(0.06, 9);
    const clock = new JumpClock(500);
    const fake = transport(clock, { offset: 0.3, rtt: 0.02 });
    await new ClockService(clock, fake, probe).measure(openDeadline);
    const base = fake.sentAt.slice(0, clockConfig.httpSamples);
    expect(base).toHaveLength(clockConfig.httpSamples);
    for (let index = 1; index < base.length; index++) {
      expect((base[index] ?? 0) - (base[index - 1] ?? 0)).toBeCloseTo(clockConfig.httpSpacing, 3);
    }
  });

  test("gemessen wird gegen denselben Host wie der Reload, mit HEAD /", async () => {
    const clock = new JumpClock();
    const fake = transport(clock, { offset: 0, rtt: 0.04 });
    const service = new ClockService(clock, fake, probe);
    await service.measure(openDeadline);
    expect(new Set(fake.probes)).toEqual(new Set([probe]));
    expect(probeUrl(probe)).toBe("https://lpis.fake.test/");
    expect(probe.method).toBe("HEAD");
  });

  test("fireAt verweigert eine Kurs-URL eines anderen Hosts, Ports oder Schemas", () => {
    const clock = new JumpClock();
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0 }), probe);
    const sync = { offset: 0, trip: 0, uncertainty: 0, tripOrigin: probe.origin };
    expect(service.fireAt(exactInstant(100), sync, "https://lpis.fake.test/kdcs/other/DLVO?SPP=1", clockConfig.arrivalOffsetMax)).toBeCloseTo(100.02, 9);
    for (const url of ["https://andere.fake.test/kdcs/abc/DLVO", "https://lpis.fake.test:8443/kdcs/abc/DLVO", "http://lpis.fake.test/kdcs/abc/DLVO", "kein-url"]) {
      expect(() => service.fireAt(exactInstant(100), sync, url)).toThrow(RangeError);
    }
    expect(() => clockProbeFor("ftp://lpis.fake.test/")).toThrow(RangeError);
  });
});

describe("Ursprungsprüfung an der Quelle von trip (D-037 b′, ersetzt Präzisierung b)", () => {
  const foreign = "https://andere.fake.test/kdcs/abc/DLVO";

  test("NTP-, ntp-clamped- und Web-Offset mit gemessenem trip und fremdem fireUrl werfen", async () => {
    const clock = new JumpClock();
    const sources: string[] = [];
    const clamped: boolean[] = [];
    for (const state of [{ offset: -1.5, rtt: 0.05, ntp: -1.501 }, { offset: 0.3, rtt: 0.04, ntp: 0.38 }, { offset: 0.3, rtt: 0.04 }]) {
      const service = new ClockService(clock, transport(clock, state), probe, state.ntp === undefined ? [] : ["a"]);
      const sync = await service.measure(openDeadline);
      sources.push(sync.source);
      clamped.push(sync.warnings.includes("ntp-clamped"));
      expect(sync.tripOrigin).toBe("https://lpis.fake.test");
      expect(sync.warnings).not.toContain("trip-default");
      expect(() => service.fireAt(exactInstant(100), sync, foreign), sync.source).toThrow(RangeError);
      expect(() => service.fireAt(exactInstant(100), sync, courseUrl)).not.toThrow();
    }
    expect(sources).toEqual(["ntp", "ntp", "web"]);
    expect(clamped).toEqual([false, true, false]);
  });

  test("ohne trip-Messung (Rückfall 0,05 s) wirft fireAt nicht; Warnung trip-default über Port, Ergebnis und Log", async () => {
    const clock = new JumpClock();
    const notices: EngineNotice[] = [];
    const events: string[] = [];
    for (const state of [{ offset: 0, rtt: 0.05, failHttp: true }, { offset: 0, rtt: 0.05, failHttp: true, ntp: 0.2 }]) {
      const service = new ClockService(clock, transport(clock, state), probe, state.ntp === undefined ? [] : ["a"],
        { log: (event) => events.push(event) }, { report: (notice) => notices.push(notice) });
      const sync = await service.measure(openDeadline);
      expect(sync.tripOrigin).toBeNull();
      expect(sync.trip).toBe(clockConfig.defaultTrip);
      expect(sync.warnings).toContain("trip-default");
      expect(() => service.fireAt(exactInstant(100), sync, foreign)).not.toThrow();
    }
    expect(notices.every((notice) => notice.kind === "clock-warnings" && notice.warnings.includes("trip-default") && notice.visible.includes("trip-default"))).toBe(true);
    expect(events.filter((event) => event === "clock.trip-default")).toHaveLength(2);
  });
});

describe("Präzises Warten (K-8)", () => {
  test("schläft grob bis fireAt − spinLead und spinnt dann bis zur Frist", async () => {
    const clock = new JumpClock(10);
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.04 }), probe);
    const late = await service.waitPrecisely(20);
    expect(clock.sleeps).toEqual([20 - clockConfig.spinLead]);
    expect(late).toBeGreaterThanOrEqual(0);
    expect(late).toBeLessThan(0.001);
    expect(service.fireAt(exactInstant(100), { offset: 0, trip: 0, uncertainty: 0, tripOrigin: probe.origin }, courseUrl, clockConfig.arrivalOffsetMax)).toBeCloseTo(100.02, 9);
    // D-348: ohne Angabe die Ankunft am Anker (+20 ms), nicht der Standard je Auftrag (der kommt über jobArrivalOffset).
    expect(service.fireAt(exactInstant(100), { offset: 0, trip: 0, uncertainty: 0, tripOrigin: probe.origin }, courseUrl)).toBeCloseTo(100.02, 9);
    expect(service.fireAt(exactInstant(100), { offset: 0, trip: 0, uncertainty: 0, tripOrigin: probe.origin }, courseUrl, clockConfig.arrivalOffset)).toBeCloseTo(98, 9);
  });

  test("weist ungültige Fristen zurück", async () => {
    const clock = new JumpClock();
    await expect(new ClockService(clock, transport(clock, { offset: 0, rtt: 0 }), probe).waitPrecisely(NaN)).rejects.toThrow(RangeError);
  });
});

describe("Warnungen nach außen (B8, D-023 Auflage b)", () => {
  test("jede Messung meldet alle Warnungen, die sichtbaren und den Alarmstatus an den Empfänger", async () => {
    const clock = new JumpClock();
    const notices: EngineNotice[] = [];
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.05, failHttp: true }), probe, [], undefined, { report: (notice) => notices.push(notice) });
    const sync = await service.measure(openDeadline);
    expect(notices).toEqual([{ kind: "clock-warnings", measuredAt: sync.measuredAt, warnings: ["web-unavailable", "local-fallback", "trip-default"], visible: ["local-fallback", "trip-default"], alarm: true }]);
  });

  test("auch ohne Warnung wird gemeldet (Anzeige zurücksetzen); Warnungen stehen zusätzlich im Ergebnis", async () => {
    const clock = new JumpClock();
    const notices: EngineNotice[] = [];
    const service = new ClockService(clock, transport(clock, { offset: 0.2, rtt: 0.04 }), probe, [], undefined, { report: (notice) => notices.push(notice) });
    const sync = await service.measure(openDeadline);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ warnings: sync.warnings, alarm: false });
  });

  test("ein Fehler im Empfänger bricht die Messung nicht ab und wird protokolliert", async () => {
    const clock = new JumpClock();
    const events: string[] = [];
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.04 }), probe, [], { log: (event) => events.push(event) },
      { report: () => { throw new Error("UI weg"); } });
    await expect(service.measure(openDeadline)).resolves.toMatchObject({ source: "web" });
    expect(events).toEqual(["clock.measured", "clock.sink-failed"]);
  });

  test("ein Fehler ohne Error-Objekt wird ebenfalls protokolliert", async () => {
    const clock = new JumpClock();
    const data: unknown[] = [];
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.04 }), probe, [], { log: (_event, value) => data.push(value) },
      { report: () => { throw "kaputt"; } });
    await service.measure(openDeadline);
    expect(data.at(-1)).toEqual({ error: "kaputt" });
  });
});

describe("LB-40c-A-N3 (GP17 I1b, PR-28 G1/G7): Frist der Messung", () => {
  /** Uhr, die beim Schlafen ab `overshootFrom` um `overshoot` Sekunden zu spät aufwacht. */
  class LateClock extends JumpClock {
    overshootFrom = Number.POSITIVE_INFINITY;
    overshoot = 0;
    override async sleepUntil(deadline: number): Promise<void> {
      await super.sleepUntil(deadline);
      if (this.time >= this.overshootFrom) this.time += this.overshoot;
    }
  }

  test("I1b: verspätetes Aufwachen nach der Frist → keine weitere Stichprobe, truncated mit bisherigen Stichproben", async () => {
    const clock = new LateClock(1000, 0);
    const http = transport(clock, { offset: 0.3, rtt: 0.02 });
    const service = new ClockService(clock, http, probe, []);
    const deadline = clock.time + 0.5;
    clock.overshootFrom = clock.time + 0.1;
    clock.overshoot = 5;
    const measured = await service.measure(deadlineAt(deadline, "measure"));
    expect(http.sentAt.every((at) => at < deadline)).toBe(true);
    expect(measured.truncated).toBe(true);
    expect(measured.fallback).toBe("samples");
  });

  test("G1: Frist in der Kantensuche → keine Kanten-Stichprobe nach der Frist", async () => {
    const clock = new JumpClock(1000.37, 0);
    const http = transport(clock, { offset: 0.3, rtt: 0.02 });
    const service = new ClockService(clock, http, probe, []);
    // HTTP-Grundschleife (12 × 0,06 s) passt hinein, die Kantensuche (Sprung zur nächsten Sekundenkante) nicht.
    const deadline = clock.time + 0.85;
    const measured = await service.measure(deadlineAt(deadline, "measure"));
    expect(http.http).toBeGreaterThanOrEqual(clockConfig.httpSamples);
    expect(http.sentAt.every((at) => at < deadline)).toBe(true);
    // Vor dem Schlafen geprüft: kein Schlaf bis hinter die Frist.
    expect(clock.sleeps.every((at) => at < deadline)).toBe(true);
    expect(measured.truncated).toBe(true);
  });

  test("I1b: verspätetes Aufwachen in der Kantensuche → keine Kanten-Stichprobe nach der Frist", async () => {
    const clock = new LateClock(1000.37, 0);
    const http = transport(clock, { offset: 0.3, rtt: 0.02 });
    const service = new ClockService(clock, http, probe, []);
    const deadline = clock.time + 3;
    // Grundschleife pünktlich, ab der Kantensuche wacht die Engine 5 s zu spät auf.
    clock.overshootFrom = clock.time + clockConfig.httpSamples * clockConfig.httpSpacing + 0.05;
    clock.overshoot = 5;
    const measured = await service.measure(deadlineAt(deadline, "measure"));
    expect(http.http).toBeGreaterThanOrEqual(clockConfig.httpSamples);
    expect(http.sentAt.every((at) => at < deadline)).toBe(true);
    expect(measured.truncated).toBe(true);
  });

  test.each([
    ["mit NTP-Server", ["ntp.fake.test"]],
    ["ohne NTP-Server (nur die Schlussprüfung)", []],
  ] as const)("G1: letzte HTTP-Stichprobe endet nach der Frist (%s) → kein NTP-Versuch, truncated", async (_name, servers) => {
    // Probelauf: wie viele HTTP-Stichproben macht eine vollständige Messung von diesem Startpunkt aus?
    const dryClock = new JumpClock(1000.37, 0);
    const dry = transport(dryClock, { offset: 0.3, rtt: 0.02 });
    await new ClockService(dryClock, dry, probe, []).measure(openDeadline);
    const total = dry.http;
    const clock = new JumpClock(1000.37, 0);
    const http = transport(clock, { offset: 0.3, rtt: 0.02 });
    let ntpCalls = 0;
    const slowLast: TimeTransport = {
      measureHttpDate: async (target, limit) => {
        const result = await http.measureHttpDate(target, limit);
        // Die letzte Stichprobe hängt bis zur Zeitgrenze des Transports und endet nach der Frist.
        if (http.http === total) clock.advance(30);
        return result;
      },
      measureNtp: async (_target, limit) => {
        ntpCalls += 1;
        return { ok: true, value: { limit, offset: 0.3, rtt: 0.02 } };
      },
    };
    const service = new ClockService(clock, slowLast, probe, [...servers]);
    const deadline = clock.time + 20;
    const measured = await service.measure(deadlineAt(deadline, "measure"));
    expect(http.http).toBe(total);
    expect(clock.time).toBeGreaterThan(deadline);
    expect(ntpCalls).toBe(0);
    expect(measured.truncated).toBe(true);
  });

  test("G1/G7: ohne HTTP-Stichprobe → Rückfall auf die letzte Messung (Offset ≠ 0 bleibt), fallback „last“", async () => {
    const clock = new JumpClock(1000.37, 0);
    const state = { offset: 7.3, rtt: 0.02, failHttp: false };
    const service = new ClockService(clock, transport(clock, state), probe, []);
    const first = await service.measure(openDeadline);
    expect(first.offset).toBeGreaterThan(7);
    state.failHttp = true;
    const measured = await service.measure(deadlineAt(clock.time - 0.1, "measure"));
    expect(measured.truncated).toBe(true);
    expect(measured.fallback).toBe("last");
    expect(measured.offset).toBeCloseTo(first.offset, 6);
  });
});

describe("ClockService.measure mit Stopp-Signal (LB-40c-A-N4)", () => {
  test("Signal löst während der Messung aus → keine weitere Stichprobe, nichts gespeichert, nichts gemeldet", async () => {
    const clock = new JumpClock(1000, 0);
    const http = transport(clock, { offset: 0.3, rtt: 0.02 });
    const reports: unknown[] = [];
    const stop = new AbortController();
    const stopping: TimeTransport = {
      measureHttpDate: async (target, limit) => {
        const result = await http.measureHttpDate(target, limit);
        // Nach der zweiten Stichprobe sind alle wartenden Aufträge gestoppt.
        if (http.http === 2) stop.abort();
        return result;
      },
      measureNtp: http.measureNtp,
    };
    const service = new ClockService(clock, stopping, probe, ["ntp.fake.test"], undefined, { report: (notice) => reports.push(notice) });
    const result = await service.measure(deadlineAt(Number.POSITIVE_INFINITY, "measure"), stop.signal);
    expect(http.http).toBe(2);
    expect(result.truncated).toBe(true);
    expect(service.latest).toBeNull();
    expect(reports).toEqual([]);
  });

  test("ohne Signal unverändert vollständig (Gegenfall)", async () => {
    const clock = new JumpClock(1000, 0);
    const http = transport(clock, { offset: 0.3, rtt: 0.02 });
    const service = new ClockService(clock, http, probe, []);
    const result = await service.measure(openDeadline);
    expect(http.http).toBeGreaterThanOrEqual(clockConfig.httpSamples);
    expect(result.truncated).toBeUndefined();
    expect(service.latest).toBe(result);
  });
});

describe("LB-CLK1: Frist als Wert im Uhrdienst (D-207)", () => {
  test("bei genau 50 ms Restzeit startet keine Stichprobe und es wird nicht geschlafen", async () => {
    const clock = new JumpClock(0, 0);
    const http = transport(clock, { offset: 2, rtt: 0 });
    let ntpCalls = 0;
    const service = new ClockService(clock, {
      measureHttpDate: http.measureHttpDate,
      measureNtp: async () => {
        ntpCalls += 1;
        return { ok: false, error: { code: "timeout" } };
      },
    }, probe, ["ntp.fake.test"]);

    const measured = await service.measure(deadlineAt(0.05, "final-sync"));
    expect(http.http).toBe(0);
    expect(ntpCalls).toBe(0);
    expect(clock.sleeps).toEqual([]);
    expect(measured).toMatchObject({ truncated: true, source: "local" });
    expect(service.latest).toBeNull();
  });

  test("HTTP und NTP erhalten das jeweilige Restbudget mit Fristgrund", async () => {
    const clock = new JumpClock(0, 0);
    const seen: { kind: string; at: number; limit: OperationLimit }[] = [];
    const timeout = { ok: false, error: { code: "timeout" } } as const;
    const transport: ClockTransport = {
      async measureHttpDate(_probe, limit) {
        seen.push({ kind: "http", at: clock.now(), limit });
        return timeout;
      },
      async measureNtp(_server, limit) {
        seen.push({ kind: "ntp", at: clock.now(), limit });
        clock.advance(0.2);
        return timeout;
      },
    };
    const service = new ClockService(clock, transport, probe, ["ntp.fake.test"]);
    const measured = await service.measure(deadlineAt(2, "final-sync"));

    expect(measured.truncated).toBeUndefined();
    expect(seen.filter(({ kind }) => kind === "http")).toHaveLength(clockConfig.httpSamples);
    expect(seen.filter(({ kind }) => kind === "ntp")).toHaveLength(clockConfig.ntpAttempts);
    for (const { limit, at } of seen) {
      expect(limit.reason).toBe("final-sync");
      expect(limit.budgetMs).toBeCloseTo((2 - at) * 1000, 6);
    }
    expect(seen.at(-1)!.limit.budgetMs).toBeLessThan(seen[0]!.limit.budgetMs);
  });

  test("HTTP-Antwort nach der Frist ersetzt keine alte Messung", async () => {
    const clock = new JumpClock(0, 0);
    const fake = transport(clock, { offset: 2, rtt: 0.02 });
    let late = false;
    const service = new ClockService(clock, {
      measureHttpDate: async (target, limit) => {
        if (!late) return fake.measureHttpDate(target, limit);
        const t0 = clock.now();
        clock.advance(2);
        return { ok: true, value: { limit, t0, t1: t0 + 0.02, server: Math.floor(t0) + 99 } };
      },
      measureNtp: fake.measureNtp,
    }, probe, []);
    const previous = await service.measure(deadlineAt(Infinity, "measure"));
    late = true;
    const measured = await service.measure(deadlineAt(clock.now() + 1, "final-sync"));

    expect(measured).toEqual({ ...previous, truncated: true, fallback: "last" });
    expect(service.latest).toBe(previous);
  });

  test("eine späte HTTP-Antwort geht nicht in die Teilmessung aus rechtzeitigen Stichproben ein", async () => {
    const clock = new JumpClock(0, 0);
    const fake = transport(clock, { offset: 2, rtt: 0.02 });
    const service = new ClockService(clock, {
      measureHttpDate: async (target, limit) => {
        const sample = await fake.measureHttpDate(target, limit);
        if (fake.http === 2) clock.advance(1);
        return sample;
      },
      measureNtp: fake.measureNtp,
    }, probe);
    const measured = await service.measure(deadlineAt(1, "measure"));

    expect(fake.http).toBe(2);
    expect(measured).toMatchObject({ truncated: true, fallback: "samples", source: "web" });
    expect(measured.measuredAt).toBeCloseTo(0.02);
    expect(service.latest).toBeNull();
  });

  test("eine NTP-Antwort genau bei Fristablauf wird verworfen", async () => {
    const clock = new JumpClock(0, 0);
    let ntpCalls = 0;
    const service = new ClockService(clock, {
      measureHttpDate: async () => ({ ok: false, error: { code: "io" } }),
      measureNtp: async (_target, limit) => {
        ntpCalls += 1;
        clock.time = 2;
        return { ok: true, value: { limit, offset: 5, rtt: 0.01 } };
      },
    }, probe, ["ntp.fake.test"]);
    const measured = await service.measure(deadlineAt(2, "final-sync"));

    expect(ntpCalls).toBe(1);
    expect(measured).toMatchObject({ truncated: true, source: "local", offset: 0 });
    expect(service.latest).toBeNull();
  });
});

test("LB-CLK1-N1 F3: current reicht die Restzeit durch und verwirft die erste verspätete Antwort", async () => {
  const clock = new JumpClock(1000, 0);
  const limits: OperationLimit[] = [];
  const service = new ClockService(clock, {
    async measureHttpDate(_probe, limit) {
      limits.push(limit);
      const t0 = clock.now();
      clock.advance(2);
      return { ok: true, value: { limit, t0, t1: clock.now(), server: 1005 } };
    },
    async measureNtp() {
      return { ok: false, error: { code: "unavailable" } };
    },
  }, probe);
  const result = await service.current(deadlineAt(1001, "fire-deadline"));
  expect(limits).toEqual([{ budgetMs: 1000, reason: "fire-deadline" }]);
  expect(result).toMatchObject({ offset: 0, source: "local", truncated: true, fallback: "no-fallback" });
  expect(result.warnings).toContain("local-fallback");
  expect(service.latest).toBeNull();
});

test("PR-43 A2: Stichprobe ohne Beleg für genau das übergebene Restbudget wird verworfen und laut protokolliert", async () => {
  const clock = new JumpClock(1000, 0);
  const logs: string[] = [];
  const honest = transport(clock, { offset: 2, rtt: 0.02 });
  const limits: OperationLimit[] = [];
  const service = new ClockService(clock, {
    measureHttpDate: async (target, limit) => {
      limits.push(limit);
      const result = await honest.measureHttpDate(target, limit);
      // Ein Transport, der sich (an der Typprüfung vorbei) ein eigenes Budget ausdenkt.
      return result.ok ? { ok: true, value: { ...result.value, limit: { ...limit } as typeof limit } } : result;
    },
    measureNtp: honest.measureNtp,
  }, probe, [], { log: (event) => void logs.push(event) });
  const measured = await service.measure(deadlineAt(1010, "final-sync"));
  expect(limits.length).toBeGreaterThan(0);
  expect(limits.every((limit) => limit.reason === "final-sync" && limit.budgetMs <= 10_000)).toBe(true);
  expect(logs.filter((event) => event === "clock.transport-limit-missing")).toHaveLength(limits.length);
  // Keine einzige Stichprobe angenommen: Ergebnis ist kein Web-Abgleich.
  expect(measured.source).not.toBe("web");
});
