import { describe, expect, test } from "vitest";
import { clockProbeFor, probeUrl, type ClockProbe } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { clockConfig } from "../../src/core/config.js";
import type { EngineNotice, Logger, TimeTransport } from "../../src/core/ports.js";

const courseUrl = "https://lpis.fake.test/kdcs/abc/DLVO?SPP=900001";
const probe = clockProbeFor(courseUrl);
import { JumpClock } from "../gemeinsam/jump-clock.js";

/** Server mit Offset `offset` zur Engine-Uhr, symmetrischer RTT; stempelt in der Mitte. */
function transport(clock: JumpClock, state: { offset: number; rtt: number; ntp?: number | null; failHttp?: boolean }): TimeTransport & { http: number; probes: ClockProbe[]; sentAt: number[] } {
  const self = {
    http: 0,
    probes: [] as ClockProbe[],
    sentAt: [] as number[],
    async measureHttpDate(target: ClockProbe) {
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
      return { ok: true, value: { t0, t1: clock.now(), server } } as const;
    },
    async measureNtp() {
      return state.ntp === null || state.ntp === undefined
        ? ({ ok: false, error: { code: "unavailable" } } as const)
        : ({ ok: true, value: { offset: state.ntp, rtt: 0.02 } } as const);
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
    const sync = await service.measure();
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
    const sync = await service.measure();
    expect(sync.source).toBe("ntp");
    expect(sync.offset).toBeCloseTo(-1.501, 6);
  });

  test("ohne HTTP und NTP gilt die PC-Uhr mit Alarmwarnung", async () => {
    const clock = new JumpClock();
    const sync = await new ClockService(clock, transport(clock, { offset: 0, rtt: 0.05, failHttp: true }), probe, ["a"]).measure();
    expect(sync.source).toBe("local");
    expect(sync.warnings).toContain("local-fallback");
  });

  test("Drift-Check: zweite Messung mit verstellter Uhr warnt (K-7)", async () => {
    const clock = new JumpClock();
    const state = { offset: 0.4, rtt: 0.04 };
    const service = new ClockService(clock, transport(clock, state), probe);
    expect((await service.measure()).warnings).not.toContain("clock-drift");
    state.offset = 0.8;
    expect((await service.measure()).warnings).toContain("clock-drift");
  });

  test("current() nutzt Messungen jünger als 30 s und misst sonst neu", async () => {
    const clock = new JumpClock();
    const fake = transport(clock, { offset: 0, rtt: 0.04 });
    const service = new ClockService(clock, fake, probe);
    const first = await service.current();
    expect(await service.current()).toBe(first);
    clock.advance(clockConfig.maxSyncAge);
    expect(await service.current()).not.toBe(first);
  });
});

describe("Messziel und Stichproben (K2, D-037 Auflage 2)", () => {
  test("Grundstichproben: Anzahl und Abstand kommen aus der zentralen Konfiguration (K2)", async () => {
    expect(clockConfig.httpSamples).toBeGreaterThanOrEqual(12);
    expect(clockConfig.httpSamples).toBeLessThanOrEqual(16);
    expect(clockConfig.httpSpacing).toBeCloseTo(0.06, 9);
    const clock = new JumpClock(500);
    const fake = transport(clock, { offset: 0.3, rtt: 0.02 });
    await new ClockService(clock, fake, probe).measure();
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
    await service.measure();
    expect(new Set(fake.probes)).toEqual(new Set([probe]));
    expect(probeUrl(probe)).toBe("https://lpis.fake.test/");
    expect(probe.method).toBe("HEAD");
  });

  test("fireAt verweigert eine Kurs-URL eines anderen Hosts, Ports oder Schemas", () => {
    const clock = new JumpClock();
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0 }), probe);
    const sync = { offset: 0, trip: 0, uncertainty: 0, source: "web" as const };
    expect(service.fireAt(100, sync, "https://lpis.fake.test/kdcs/other/DLVO?SPP=1")).toBeCloseTo(100.02, 9);
    for (const url of ["https://andere.fake.test/kdcs/abc/DLVO", "https://lpis.fake.test:8443/kdcs/abc/DLVO", "http://lpis.fake.test/kdcs/abc/DLVO", "kein-url"]) {
      expect(() => service.fireAt(100, sync, url)).toThrow(RangeError);
    }
    expect(() => clockProbeFor("ftp://lpis.fake.test/")).toThrow(RangeError);
  });
});

describe("Ursprungsprüfung nur für Web-Offsets (D-037 Präzisierung b)", () => {
  test("NTP-, ntp-clamped- und PC-Fallback-Offset mit fremdem fireUrl werfen nicht", async () => {
    const clock = new JumpClock();
    const foreign = "https://andere.fake.test/kdcs/abc/DLVO";
    const ntpService = new ClockService(clock, transport(clock, { offset: -1.5, rtt: 0.05, ntp: -1.501 }), probe, ["a"]);
    const ntp = await ntpService.measure();
    expect(ntp.source).toBe("ntp");
    expect(() => ntpService.fireAt(100, ntp, foreign)).not.toThrow();

    const clampedService = new ClockService(clock, transport(clock, { offset: 0.3, rtt: 0.04, ntp: 0.38 }), probe, ["a"]);
    const clamped = await clampedService.measure();
    expect(clamped.source).toBe("ntp");
    expect(clamped.warnings).toContain("ntp-clamped");
    expect(() => clampedService.fireAt(100, clamped, foreign)).not.toThrow();

    const localService = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.05, failHttp: true }), probe);
    const local = await localService.measure();
    expect(local.source).toBe("local");
    expect(localService.fireAt(100, local, foreign)).toBeCloseTo(100 - 0 - local.trip / 2 + 0.5 + 0.02, 9);
  });

  test("ein Web-Offset mit fremdem fireUrl wirft weiterhin", async () => {
    const clock = new JumpClock();
    const service = new ClockService(clock, transport(clock, { offset: 0.3, rtt: 0.04 }), probe);
    const web = await service.measure();
    expect(web.source).toBe("web");
    expect(() => service.fireAt(100, web, "https://andere.fake.test/kdcs/abc/DLVO")).toThrow(RangeError);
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
    expect(service.fireAt(100, { offset: 0, trip: 0, uncertainty: 0, source: "web" }, courseUrl)).toBeCloseTo(100.02, 9);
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
    const sync = await service.measure();
    expect(notices).toEqual([{ kind: "clock-warnings", measuredAt: sync.measuredAt, warnings: ["web-unavailable", "local-fallback"], visible: ["local-fallback"], alarm: true }]);
  });

  test("auch ohne Warnung wird gemeldet (Anzeige zurücksetzen); Warnungen stehen zusätzlich im Ergebnis", async () => {
    const clock = new JumpClock();
    const notices: EngineNotice[] = [];
    const service = new ClockService(clock, transport(clock, { offset: 0.2, rtt: 0.04 }), probe, [], undefined, { report: (notice) => notices.push(notice) });
    const sync = await service.measure();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ warnings: sync.warnings, alarm: false });
  });

  test("ein Fehler im Empfänger bricht die Messung nicht ab und wird protokolliert", async () => {
    const clock = new JumpClock();
    const events: string[] = [];
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.04 }), probe, [], { log: (event) => events.push(event) },
      { report: () => { throw new Error("UI weg"); } });
    await expect(service.measure()).resolves.toMatchObject({ source: "web" });
    expect(events).toEqual(["clock.measured", "clock.sink-failed"]);
  });

  test("ein Fehler ohne Error-Objekt wird ebenfalls protokolliert", async () => {
    const clock = new JumpClock();
    const data: unknown[] = [];
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.04 }), probe, [], { log: (_event, value) => data.push(value) },
      { report: () => { throw "kaputt"; } });
    await service.measure();
    expect(data.at(-1)).toEqual({ error: "kaputt" });
  });
});
