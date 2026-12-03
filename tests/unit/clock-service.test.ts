import { describe, expect, test } from "vitest";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { clockConfig } from "../../src/core/config.js";
import type { Logger, TimeTransport } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";

/** Server mit Offset `offset` zur Engine-Uhr, symmetrischer RTT; stempelt in der Mitte. */
function transport(clock: JumpClock, state: { offset: number; rtt: number; ntp?: number | null; failHttp?: boolean }): TimeTransport & { http: number } {
  const self = {
    http: 0,
    async measureHttpDate() {
      self.http += 1;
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
    const service = new ClockService(clock, fake, [], logger);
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
    const service = new ClockService(clock, transport(clock, { offset: -1.5, rtt: 0.05, ntp: -1.501 }), ["a", "b"]);
    const sync = await service.measure();
    expect(sync.source).toBe("ntp");
    expect(sync.offset).toBeCloseTo(-1.501, 6);
  });

  test("ohne HTTP und NTP gilt die PC-Uhr mit Alarmwarnung", async () => {
    const clock = new JumpClock();
    const sync = await new ClockService(clock, transport(clock, { offset: 0, rtt: 0.05, failHttp: true }), ["a"]).measure();
    expect(sync.source).toBe("local");
    expect(sync.warnings).toContain("local-fallback");
  });

  test("Drift-Check: zweite Messung mit verstellter Uhr warnt (K-7)", async () => {
    const clock = new JumpClock();
    const state = { offset: 0.4, rtt: 0.04 };
    const service = new ClockService(clock, transport(clock, state));
    expect((await service.measure()).warnings).not.toContain("clock-drift");
    state.offset = 0.8;
    expect((await service.measure()).warnings).toContain("clock-drift");
  });

  test("current() nutzt Messungen jünger als 30 s und misst sonst neu", async () => {
    const clock = new JumpClock();
    const fake = transport(clock, { offset: 0, rtt: 0.04 });
    const service = new ClockService(clock, fake);
    const first = await service.current();
    expect(await service.current()).toBe(first);
    clock.advance(clockConfig.maxSyncAge);
    expect(await service.current()).not.toBe(first);
  });
});

describe("Präzises Warten (K-8)", () => {
  test("schläft grob bis fireAt − spinLead und spinnt dann bis zur Frist", async () => {
    const clock = new JumpClock(10);
    const service = new ClockService(clock, transport(clock, { offset: 0, rtt: 0.04 }));
    const late = await service.waitPrecisely(20);
    expect(clock.sleeps).toEqual([20 - clockConfig.spinLead]);
    expect(late).toBeGreaterThanOrEqual(0);
    expect(late).toBeLessThan(0.001);
    expect(service.fireAt(100, { offset: 0, trip: 0, uncertainty: 0 })).toBeCloseTo(100.02, 9);
  });

  test("weist ungültige Fristen zurück", async () => {
    const clock = new JumpClock();
    await expect(new ClockService(clock, transport(clock, { offset: 0, rtt: 0 })).waitPrecisely(NaN)).rejects.toThrow(RangeError);
  });
});
