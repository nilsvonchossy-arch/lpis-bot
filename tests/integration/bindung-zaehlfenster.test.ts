import { describe, expect, test } from "vitest";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import type { JobClock, JobSpec } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import type { ButtonAction, PageSnapshot } from "../../src/core/lpis/model.js";
import { exactInstant, pageOpening } from "../../src/core/lpis/opening.js";
import type { EngineNotice, Logger, PageAdapter, Result, SessionPort, TimeTransport } from "../../src/core/ports.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { rowControl } from "../gemeinsam/row-control.js";

/**
 * LB-51 (OR-N3 §3): Bindung und Zählfenster im echten Ablauf (Scheduler + JobRunner + RequestGate). Die Tests benutzen
 * nur die öffentliche Scheduler-Schnittstelle, damit dieselben Szenarien als Gegenprobe auf 84b717c laufen.
 * „Server-Zähler“ ist die Liste der tatsächlichen Navigationen der Fake-Tabs (Zeit, Auftrag, Art).
 */
const site = "https://lpis.fake.test";
const start = 1_000_000;
const opensAt = start + 920;
type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;

function locked(id: number, lv: string, action: ButtonAction = "register"): Groups {
  const opening = pageOpening(opensAt);
  if (opening === null) throw new RangeError("keine volle Minute");
  // Die Zielzeile bleibt gesperrt: Die Feuer-Schleife lädt bis zur Grenze nach (AC-08), ohne zu klicken.
  return { kind: "GROUPS", snapshotId: id, opensAt: opening, alert: null, rowsByLv: { [lv]: { lv, free: 0, button: rowControl(action, false) } } };
}

interface Navigation { readonly job: string; readonly at: number; readonly kind: "load" | "click" }

function environment() {
  const clock = new JumpClock(start, 0.0001);
  const server: Navigation[] = [];
  const events: { event: string; at: number; fields: Record<string, unknown> }[] = [];
  const logger: Logger = { log: (event, fields) => events.push({ event, at: clock.time, fields: { ...fields } }) };
  const notices: EngineNotice[] = [];
  const sink = { report: (notice: EngineNotice) => notices.push(notice) };
  let logins = 0;
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: async () => {
      logins += 1;
      return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${logins}/`, since: clock.now() } };
    },
  };
  const transport: TimeTransport = {
    measureHttpDate: async () => {
      const t0 = clock.now();
      clock.advance(0.01);
      const serverTime = Math.floor(clock.time - 0.005);
      clock.advance(0.01);
      return { ok: true, value: { t0, t1: clock.now(), server: serverTime } };
    },
    measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
  };
  const session = new SessionManager(port, sink, logger);
  const clockService = new ClockService(clock, transport, clockProbeFor(`${site}/`), [], logger, sink);
  /** Fake-Tab: jede Navigation geht in den Server-Zähler; `hold` darf vor der Zulassung warten (Tab-Bereitstellung). */
  const page = (job: string, lv: string, hold?: (index: number) => Promise<void>): PageAdapter => {
    let loads = 0;
    return {
      loadAndScan: async (url, admit) => {
        const index = loads++;
        await hold?.(index);
        return viaAdmission(admit, () => {
          server.push({ job, at: clock.time, kind: "load" });
          clock.advance(0.03);
          return { ok: true, value: locked(index + 1, lv) } as Result<PageSnapshot>;
        });
      },
      scan: async () => ({ ok: true, value: locked(loads, lv) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => {
        server.push({ job, at: clock.time, kind: "click" });
        return { ok: false, error: { code: "io" } } as Result<PageSnapshot>;
      }, "click"),
    };
  };
  const codes = (job: string) => notices.flatMap((notice) => (notice.kind === "notify" && notice.jobId === job ? [notice.code] : []));
  /** Erster festgelegter Anker der Öffnung (Logereignis `fire.anchor`). */
  const anchor = () => {
    const fixed = events.find(({ event }) => event === "fire.anchor");
    return typeof fixed?.fields.start === "number" ? fixed.fields.start : Number.NaN;
  };
  return { clock, server, events, logger, notices, sink, session, clockService, page, codes, anchor };
}

const specOf = (id: string, lv: string): JobSpec => ({ id, sppId: `spp-${id}`, groups: [lv], waitlist: "firstChoice", opensAt: exactInstant(opensAt) });

describe("LB-51 Z1 (F1): später erster Anker, vorgezogener Adapterstart", () => {
  test("A hängt in der Tab-Bereitstellung bis nach der Öffnung, Bs FINAL_SYNC-Messung legt den Anker danach vor As GET → je Auftrag ≤ 15 Starts in [A, A + 10 s), Server = Gates", async () => {
    const env = environment();
    let measuring: () => void = () => undefined;
    const bMeasuring = new Promise<void>((resolve) => { measuring = resolve; });
    let aDone: () => void = () => undefined;
    const aNavigated = new Promise<void>((resolve) => { aDone = resolve; });
    // Eine echte Messung, danach dieselbe ohne Zeitverbrauch (sonst verschiebt die springende Uhr jede Messung um Sekunden).
    let measured: ReturnType<JobClock["measure"]> | null = null;
    const clockService: JobClock = {
      measure: async () => {
        if (env.clock.time >= opensAt - 50 && env.clock.time < opensAt) {
          // B ist in FINAL_SYNC: Die Messung kommt erst zurück, nachdem A nach der Öffnung navigiert hat.
          measuring();
          await aNavigated;
        }
        measured ??= env.clockService.measure();
        return measured;
      },
      current: () => env.clockService.current(),
      fireAt: (opening, sync, url) => env.clockService.fireAt(opening, sync, url),
      waitPrecisely: (deadline) => env.clockService.waitPrecisely(deadline),
    };
    const scheduler = new Scheduler({
      clock: env.clock, session: env.session, clockService, sink: env.sink, logger: env.logger,
      createPage: (id) => (id === "job-a"
        ? env.page(id, "9001", async (index) => {
          if (index !== 0) return;
          // As erster Load: Tab-Bereitstellung hängt, bis B misst; dann ist es kurz nach der Öffnung.
          await bMeasuring;
          env.clock.time = Math.max(env.clock.time, opensAt + 0.5);
          queueMicrotask(aDone);
        })
        : env.page(id, "9002")),
    });
    expect(scheduler.add(specOf("job-b", "9002")).ok).toBe(true);
    expect(scheduler.add(specOf("job-a", "9001")).ok).toBe(true);
    await scheduler.run().all;

    const anchor = env.anchor();
    expect(Number.isFinite(anchor)).toBe(true);
    const inBudget = (job: string) => env.server.filter((entry) => entry.job === job && entry.at >= anchor && entry.at < anchor + 10);
    // AC-08: je Auftrag höchstens 15 Navigationen in [A, A + 10 s), gezählt am Server.
    expect(inBudget("job-a").length).toBeLessThanOrEqual(15);
    expect(inBudget("job-b").length).toBeLessThanOrEqual(15);
    // As GET nach der Öffnung lag im Fenster: entweder gar nicht gestartet oder gezählt (dann bleibt As Rest im Budget).
    const aEarly = env.server.filter((entry) => entry.job === "job-a" && entry.at >= opensAt && entry.at < opensAt + 1);
    expect(aEarly.length + inBudget("job-a").filter((entry) => entry.at >= opensAt + 1).length).toBeLessThanOrEqual(15);
    // Server-Zähler = Summe der Gate-Starts (jede gebuchte Navigation protokolliert das Gate als `gate.navigate`).
    expect(env.events.filter(({ event }) => event === "gate.navigate")).toHaveLength(env.server.length);
    // Kein Start im Fenster fehlt im Gate: Jedes Gate hat mindestens so viele Fensterstarts gezählt, wie der Server von
    // seinem Auftrag in [A, A + 10 s) gesehen hat (`gate.navigate` trägt den Gate-Zähler, Zuordnung über den Zeitpunkt).
    for (const job of ["job-a", "job-b"]) {
      const times = new Set(env.server.filter((entry) => entry.job === job).map((entry) => entry.at));
      const counted = env.events
        .filter(({ event, at }) => event === "gate.navigate" && times.has(at))
        .reduce((max, { fields }) => Math.max(max, typeof fields.inWindow === "number" ? fields.inWindow : 0), 0);
      expect(inBudget(job).length, job).toBeLessThanOrEqual(counted);
    }
  });
});
