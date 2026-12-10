import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { clockConfig } from "../../src/core/config.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import { deadlineAt, type PageAdapter, type SessionPort, type TimeTransport } from "../../src/core/ports.js";

/**
 * LB-16: Scheduler mit fünf Aufträgen derselben Öffnung (S18) im echten Browser, je Auftrag ein Tab, gegen den
 * Server-Zähler des Fake-LPIS (echter Loopback, ein Prozess). Nur mit ENGINE_PROBE=1.
 */
test.skip(!process.env.ENGINE_PROBE || !process.env.LB38_DIAG, "Nur mit ENGINE_PROBE=1 und LB38_DIAG=1 (LB-38 Diagnose)");
test.setTimeout(4 * 60 * 1000);

import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import type { JobClock } from "../../src/core/engine/job-runner.js";
/** PR-43 A1: Messung ohne Grenze nur ausdrücklich (vorher implizit über den Standardwert). */
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/** LB-38 Diagnose (nicht für den Gesamtlauf): S18 wie scheduler.spec.ts, zusätzlich Zeitstempel je Auftrag. */
const out = process.env.LB38_OUT ?? "lb38-diag.jsonl";
const wall = () => performance.timeOrigin + performance.now();

test("LB-38 S18-Diagnose", async () => {
  const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S18"), latency } });
  const browser = await chromium.launch();
  const gcs: { start: number; ms: number; kind: number }[] = [];
  const gcObs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) gcs.push({ start: performance.timeOrigin + e.startTime, ms: e.duration, kind: (e as unknown as { detail?: { kind?: number } }).detail?.kind ?? -1 });
  });
  gcObs.observe({ entryTypes: ["gc"] });
  const loop = monitorEventLoopDelay({ resolution: 1 });
  try {
    const context = await browser.newContext();
    const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
    const sessionPort: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      async silentLogin() {
        const response = await fetch(`${fake.baseUrl}/lpis`, { redirect: "follow" });
        const base = sessionBaseOf(response.url);
        return base ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since: clock.now() } } : { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      },
    };
    const transport: TimeTransport = {
      async measureHttpDate(target, limit) {
        const t0 = clock.now();
        const response = await fetch(probeUrl(target), { method: target.method });
        const t1 = clock.now();
        const date = response.headers.get("date");
        return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
      },
      measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
    };
    const ev: Record<string, unknown>[] = [];
    const inner = new ClockService(clock, transport, clockProbeFor(`${fake.baseUrl}/`));
    const traced: JobClock = {
      measure: async () => { const s = wall(); const r = await inner.measure(openDeadline); ev.push({ e: "measure", s, d: wall() - s }); return r; },
      current: async () => { const s = wall(); const r = await inner.current(openDeadline); ev.push({ e: "current", s, d: wall() - s }); return r; },
      fireAt: (o, sync, u) => { const r = inner.fireAt(o, sync, u); ev.push({ e: "fireAt", at: wall(), fireAt: r }); return r; },
      waitPrecisely: async (deadline) => {
        const s = wall();
        await clock.sleepUntil(deadline - clockConfig.spinLead);
        const spin = wall();
        const late = await inner.waitPrecisely(deadline);
        ev.push({ e: "wait", deadline, s, spin, end: wall(), lateMs: late * 1000 });
        return late;
      },
    };
    const tabs = new Map<string, PageAdapter>();
    for (let index = 1; index <= 5; index++) {
      const page = await context.newPage();
      await page.setExtraHTTPHeaders({ "x-fake-job": `job-${index}`, "x-fake-tab": `tab-${index}` });
      const adapter = new PlaywrightPageAdapter(page, undefined, "fake");
      const job = `job-${index}`;
      tabs.set(job, {
        loadAndScan: async (url, admit) => { const s = wall(); const p = adapter.loadAndScan(url, admit); const sync = wall() - s; const r = await p; ev.push({ e: "load", job, s, sync: Math.round(sync * 10) / 10, d: wall() - s }); return r; },
        scan: () => adapter.scan(),
        clickAndWait: (t, admit) => adapter.clickAndWait(t, admit),
        takeSelfNavigations: () => adapter.takeSelfNavigations(),
      });
    }
    const plan = new Scheduler({
      clock, session: new SessionManager(sessionPort), clockService: traced,
      createPage: (id) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`kein Tab für ${id}`);
        return tab;
      },
    });
    for (let index = 1; index <= 5; index++) {
      plan.add({ id: `job-${index}`, sppId: `90000${index}`, groups: [`900${index}`], waitlist: "firstChoice", arrivalOffset: 0.02 }); // D-348 Punkt 6: ausdrücklich +20 ms
    }
    loop.enable();
    const gaps: { at: number; ms: number }[] = [];
    let last = wall();
    const ticker = setInterval(() => { const now = wall(); if (now - last > 5) gaps.push({ at: last, ms: now - last }); last = now; }, 1);
    const results = await plan.run().all;
    loop.disable();
    clearInterval(ticker);
    const arrivals = new Map<string, number>();
    for (const entry of fake.getRequests()) {
      if (entry.method === "GET" && entry.path.includes("DLVO") && entry.relativeToOpeningMs >= 0 && entry.jobId && !arrivals.has(entry.jobId)) {
        arrivals.set(entry.jobId, Math.round(entry.relativeToOpeningMs * 10) / 10);
      }
    }
    const times = [...arrivals.values()];
    const spread = Math.max(...times) - Math.min(...times);
    const opensAtMs = (() => { const r = fake.getRequests()[0]; return r ? r.arrivedAtMs - r.relativeToOpeningMs : 0; })();
    const dlvo = fake.getRequests().filter((r) => Math.abs(r.relativeToOpeningMs) < 1500)
      .map((r) => ({ job: r.jobId, m: r.method, p: r.path.replace(/\/kdcs\/fake\/[^/]+/, "").slice(0, 40), rel: Math.round(r.relativeToOpeningMs * 10) / 10, fwd: r.forwardMs }));
    const rel = (t: number) => Math.round((t - opensAtMs) * 10) / 10;
    const near = (t: number) => Math.abs(t - opensAtMs) < 3000;
    const trace = ev.map((x) => {
      const y: Record<string, unknown> = { ...x };
      for (const k of ["s", "end", "at", "spin"]) if (typeof x[k] === "number") y[k] = rel(x[k] as number);
      for (const k of ["fireAt", "deadline"]) if (typeof x[k] === "number") y[k] = rel((x[k] as number) * 1000 + 0);
      if (typeof x.d === "number") y.d = Math.round(x.d as number);
      return y;
    }).filter((x) => x.e !== "load" || near(opensAtMs + (x.s as number)));
    const line = {
      phases: [...results.values()].map((r) => r.state.phase), arrivals: Object.fromEntries(arrivals), spread,
      pass: spread <= 10, dlvo, trace,
      gcNear: gcs.filter((g) => near(g.start)).map((g) => ({ at: rel(g.start), ms: Math.round(g.ms * 10) / 10, kind: g.kind })),
      gaps: gaps.filter((g) => near(g.at)).map((g) => ({ at: rel(g.at), ms: Math.round(g.ms * 10) / 10 })),
      loopMaxMs: Math.round(loop.max / 1e5) / 10, loopP99Ms: Math.round(loop.percentile(99) / 1e5) / 10,
    };
    appendFileSync(out, `${JSON.stringify(line)}\n`);
    console.log(`LB38 spread=${spread} pass=${spread <= 10}`);
  } finally {
    gcObs.disconnect();
    await browser.close();
    await fake.close();
  }
});
