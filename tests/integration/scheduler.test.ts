import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { engineConfig } from "../../src/core/config.js";
import type { JobSpec } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { exactInstant, type ExactInstant } from "../../src/core/lpis/opening.js";
import type { PageAdapter } from "../../src/core/ports.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { OPEN_LIMIT } from "../gemeinsam/frist.js";

/** AC-08 (Sanftheitszähler je Auftrag) und AC-10 (Auslösung derselben Öffnung innerhalb von 10 ms). */
const acLoadLimit = 15;
const acFireSpreadMs = 10;
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };

function s18(): MatrixScenario {
  return { ...loadScenario("S18"), latency };
}
const jobsFor = (count = 5): JobSpec[] => Array.from({ length: count }, (_, index) => ({
  id: `job-${index + 1}`, sppId: `90000${index + 1}`, groups: [`900${index + 1}`], waitlist: "firstChoice",
}));

function scheduler(h: ReturnType<typeof engineHarness>, createPage: (jobId: string) => PageAdapter = (id) => h.newPage(id)) {
  return new Scheduler({ clock: h.clock, session: h.session, clockService: h.clockService, createPage, sink: h.sink, logger: h.logger });
}

/** Erster Kurs-GET je Auftrag ab der Öffnung, laut Server-Zähler. */
function firstArrivals(h: ReturnType<typeof engineHarness>) {
  const arrivals = new Map<string, number>();
  for (const entry of h.fake.getRequests()) {
    if (entry.method === "GET" && entry.path.includes("DLVO") && entry.relativeToOpeningMs >= 0 && entry.jobId && !arrivals.has(entry.jobId)) {
      arrivals.set(entry.jobId, entry.relativeToOpeningMs);
    }
  }
  return arrivals;
}

function expectGentle(h: ReturnType<typeof engineHarness>) {
  for (const entry of h.fake.getGentleness()) {
    expect(entry.jobPageLoadsFirst10s).toBeLessThanOrEqual(acLoadLimit);
    expect(entry.maxConcurrentRequests).toBeLessThanOrEqual(1);
    expect(entry.passed).toBe(true);
  }
}

describe("Scheduler gegen den Fake-LPIS (Fake-Uhr)", () => {
  test("S18: fünf Aufträge derselben Öffnung → Auslösung innerhalb 10 ms in fester Reihenfolge, je eigenes Ergebnis, Sanftheit", async () => {
    const h = engineHarness(s18());
    const plan = scheduler(h);
    for (const spec of jobsFor()) expect(plan.add(spec).ok).toBe(true);
    const results = await plan.run().all;
    expect([...results].map(([id, report]) => [id, report.state.phase, report.state.outcome?.lv])).toEqual(
      jobsFor().map((spec) => [spec.id, "REGISTERED", spec.groups[0]]));
    const arrivals = firstArrivals(h);
    const times = jobsFor().map((spec) => arrivals.get(spec.id) ?? Number.NaN);
    console.log(JSON.stringify({ arrivals: Object.fromEntries(arrivals) }));
    expect(times.every(Number.isFinite)).toBe(true);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(acFireSpreadMs);
    // Reihenfolge laut Ankunftsfolge beim Server (getRequests ist chronologisch): Platz 1 zuerst. Die virtuelle Uhr
    // springt bei gleichzeitigem Schlafen, daher sind die Zeitwerte hier gleich; die echte Spanne misst der
    // Playwright-Lauf (tests/e2e/scheduler.spec.ts).
    const order = h.fake.getRequests()
      .filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") && entry.relativeToOpeningMs >= 0)
      .map((entry) => entry.jobId)
      .filter((id, index, all) => all.indexOf(id) === index);
    expect(order).toEqual(jobsFor().map((spec) => spec.id));
    expect(h.fake.getGentleness().map((entry) => entry.jobId).sort()).toEqual(jobsFor().map((spec) => spec.id).sort());
    expectGentle(h);
    expect(h.fake.getRequests().filter((entry) => entry.method === "POST" && entry.path.includes("DLVO"))).toHaveLength(5);
    // D-049 a: Im Normalbetrieb greift die Session-Fehlerbremse nie; die Auslösereihenfolge steht in der Timeline.
    expect(h.events).not.toContain("gate.session-brake");
    expect(h.events).toContain("scheduler.fire-order");
  });

  test("hängender Tab beim Feuern blockiert die anderen nicht", async () => {
    const h = engineHarness(s18());
    let opensAt = Number.POSITIVE_INFINITY;
    const plan = scheduler(h, (id) => {
      const real = h.newPage(id);
      if (id !== "job-2") return real;
      return {
        loadAndScan: async (url, admit) => {
          const result = await real.loadAndScan(url, admit, OPEN_LIMIT);
          if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
          return h.clock.time >= opensAt - 1 ? new Promise(() => undefined) : result;
        },
        scan: () => real.scan(OPEN_LIMIT),
        clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
      };
    });
    for (const spec of jobsFor()) plan.add(spec);
    const { each } = plan.run();
    const others = await Promise.all(["job-1", "job-3", "job-4", "job-5"].map((id) => each.get(id)));
    expect(others.map((report) => report?.state.phase)).toEqual(["REGISTERED", "REGISTERED", "REGISTERED", "REGISTERED"]);
    const pending = Symbol("pending");
    expect(await Promise.race([each.get("job-2"), Promise.resolve(pending)])).toBe(pending);
    expect(plan.phaseOf("job-2")).toBe("FIRING");
    expectGentle(h);
  });

  test("AC-29: abgestürzter Tab wird neu erzeugt, der Auftrag läuft weiter; die anderen sind unberührt", async () => {
    const h = engineHarness(s18());
    let crashes = 0;
    let created = 0;
    const plan = scheduler(h, (id) => {
      const real = h.newPage(id);
      if (id !== "job-3") return real;
      created += 1;
      if (created > 1) return real;
      let loads = 0;
      return {
        loadAndScan: async (url, admit) => {
          loads += 1;
          if (loads === 2) {
            crashes += 1;
            return { ok: false, error: { code: "crashed" } };
          }
          return real.loadAndScan(url, admit, OPEN_LIMIT);
        },
        scan: () => real.scan(OPEN_LIMIT),
        clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
      };
    });
    for (const spec of jobsFor()) plan.add(spec);
    const results = await plan.run().all;
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("REGISTERED"));
    expect(crashes).toBe(1);
    expect(created).toBe(2);
    expect(h.notices).toContainEqual(expect.objectContaining({ kind: "notify", jobId: "job-3", code: "job.tab-recreated" }));
    expectGentle(h);
  });

  test("AC-29: Ausnahme in einem Auftrag → nur dieser NEEDS_ATTENTION mit Alarm", async () => {
    const h = engineHarness(s18());
    let opensAt = Number.POSITIVE_INFINITY;
    const plan = scheduler(h, (id) => {
      const real = h.newPage(id);
      if (id !== "job-4") return real;
      return {
        loadAndScan: async (url, admit) => {
          const result = await real.loadAndScan(url, admit, OPEN_LIMIT);
          if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
          if (h.clock.time >= opensAt - 1) throw new TypeError("kaputt");
          return result;
        },
        scan: () => real.scan(OPEN_LIMIT),
        clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
      };
    });
    for (const spec of jobsFor()) plan.add(spec);
    const results = await plan.run().all;
    expect(results.get("job-4")?.state).toMatchObject({ phase: "NEEDS_ATTENTION", attention: { reason: "exception", details: "kaputt" } });
    expect([...results].filter(([id]) => id !== "job-4").map(([, report]) => report.state.phase)).toEqual(Array(4).fill("REGISTERED"));
    expect(h.notices).toContainEqual(expect.objectContaining({ kind: "notify", jobId: "job-4", level: "alarm", code: "job.attention.exception" }));
  });

  test("Fehler beim Erzeugen eines Tabs trifft nur diesen Auftrag", async () => {
    const h = engineHarness(s18());
    const plan = scheduler(h, (id) => {
      if (id === "job-5") throw new Error("kein Tab");
      return h.newPage(id);
    });
    for (const spec of jobsFor()) plan.add(spec);
    const results = await plan.run().all;
    expect(results.get("job-5")?.state.phase).toBe("DRAFT");
    expect([...results].filter(([id]) => id !== "job-5").map(([, report]) => report.state.phase)).toEqual(Array(4).fill("REGISTERED"));
    expect(h.events).toContain("scheduler.job-failed");
    expect(h.notices).toContainEqual(expect.objectContaining({ jobId: "job-5", code: "job.attention.exception" }));
  });

  test("L6: zwei Aufträge zum selben Planpunkt → nur einer läuft, der andere wird laut abgewiesen", async () => {
    const h = engineHarness(s18());
    const plan = scheduler(h);
    plan.add({ id: "erst", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" });
    plan.add({ id: "zweit", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" });
    const results = await plan.run().all;
    expect(results.get("erst")?.state.phase).toBe("REGISTERED");
    expect(results.get("zweit")?.state.phase).toBe("DRAFT");
    expect(h.notices).toContainEqual(expect.objectContaining({ jobId: "zweit", code: "job.guard-failed" }));
    expect(h.fake.getRequests().filter((entry) => entry.method === "POST" && entry.path.includes("DLVO"))).toHaveLength(1);
  });

  test("höchstens 10 Aufträge, keine doppelte Kennung", () => {
    const h = engineHarness(s18());
    const plan = scheduler(h);
    for (const spec of jobsFor(engineConfig.maxParallelJobs)) expect(plan.add({ ...spec, sppId: `9${spec.id}` }).ok).toBe(true);
    expect(plan.add({ id: "elf", sppId: "x", groups: ["1"], waitlist: "none" })).toEqual({ ok: false, error: { code: "invalid-state", details: "too-many-jobs" } });
    const small = scheduler(h);
    small.add(jobsFor(1)[0] as JobSpec);
    expect(small.add(jobsFor(1)[0] as JobSpec)).toEqual({ ok: false, error: { code: "invalid-state", details: "duplicate-job" } });
    expect(engineConfig.maxParallelJobs).toBe(10);
    expect(engineConfig.fireStagger * (engineConfig.maxParallelJobs - 1) * 1000).toBeLessThanOrEqual(acFireSpreadMs);
  });
});

describe("LB-40c-A A8 (E-031, D-172): höchstens 5 Aufträge je Öffnung", () => {
  test("Anlage mit bekannter Öffnung: 10 Aufträge auf 2 Öffnungen angenommen, der 6. derselben Öffnung laut abgelehnt", () => {
    const h = engineHarness(s18());
    const plan = scheduler(h);
    const first = exactInstant(h.fake.opensAtMs / 1000);
    const second = exactInstant(h.fake.opensAtMs / 1000 + 3600);
    const specs = (opensAt: ExactInstant, from: number) => jobsFor(5).map((spec, index) => ({ ...spec, id: `job-${from + index}`, opensAt }));
    for (const spec of [...specs(first, 1), ...specs(second, 6)]) expect(plan.add(spec).ok, spec.id).toBe(true);
    const plan2 = scheduler(h);
    for (const spec of specs(first, 1)) expect(plan2.add(spec).ok).toBe(true);
    expect(plan2.add({ ...jobsFor(1)[0]!, id: "job-6", opensAt: first })).toEqual({ ok: false, error: { code: "invalid-state", details: "opening-full" } });
    expect(h.events).toContain("scheduler.opening-full");
    expect(h.notices).toContainEqual(expect.objectContaining({ kind: "notify", jobId: "job-6", level: "alarm", code: "job.opening-full" }));
    expect(engineConfig.maxJobsPerOpening).toBe(5);
  });

  test("PR-28 G3: stop() eines noch nicht laufenden Auftrags gibt seinen Platz frei; ein neuer Auftrag derselben Öffnung wird angenommen", () => {
    const h = engineHarness(s18());
    const plan = scheduler(h);
    const first = exactInstant(h.fake.opensAtMs / 1000);
    const specs = jobsFor(5).map((spec, index) => ({ ...spec, id: `job-${index + 1}`, opensAt: first }));
    for (const spec of specs) expect(plan.add(spec).ok).toBe(true);
    const sixth = { ...jobsFor(1)[0]!, id: "job-6", opensAt: first };
    expect(plan.add(sixth).ok).toBe(false);
    plan.stop("job-3");
    expect(plan.add({ ...sixth, id: "job-7" }).ok).toBe(true);
  });

  test("PR-28 G3: beendete Aufträge geben ihre Plätze am Ende des Laufs frei (auch eine laufende Öffnung bleibt bis dahin voll)", async () => {
    const h = engineHarness(s18());
    const plan = scheduler(h);
    const first = exactInstant(h.fake.opensAtMs / 1000);
    for (const spec of jobsFor(5).map((spec, index) => ({ ...spec, id: `job-${index + 1}`, opensAt: first }))) expect(plan.add(spec).ok).toBe(true);
    const running = plan.run();
    // Während des Laufs: ein gestoppter, laufender Auftrag hält seinen Platz (kein sechster Schuss derselben Öffnung).
    plan.stop("job-5");
    expect(plan.add({ ...jobsFor(1)[0]!, id: "job-6", opensAt: first }).ok).toBe(false);
    const results = await running.all;
    // Bekannte Öffnung zählt beim Scharfschalten nicht doppelt: die vier nicht gestoppten feuern.
    expect([...results].filter(([, report]) => report.state.phase === "REGISTERED").map(([id]) => id)).toEqual(["job-1", "job-2", "job-3", "job-4"]);
    expect(plan.add({ ...jobsFor(1)[0]!, id: "job-7", opensAt: first }).ok).toBe(true);
  });

  test("Öffnung erst aus der Seite: der 6. Auftrag derselben Öffnung wird beim Scharfschalten laut abgelehnt, die 5 anderen feuern", async () => {
    const base = s18();
    const extra = { ...base.planPoints[0]!, sppId: "900006", name: "Synthetischer Planpunkt 6", groups: [{ ...base.planPoints[0]!.groups[0]!, lv: "9006" }] };
    const h = engineHarness({ ...base, planPoints: [...base.planPoints, extra] });
    const plan = scheduler(h);
    for (const spec of jobsFor(6)) expect(plan.add(spec).ok).toBe(true);
    const results = await plan.run().all;
    expect([...results].map(([id, report]) => [id, report.state.phase])).toEqual([
      ["job-1", "REGISTERED"], ["job-2", "REGISTERED"], ["job-3", "REGISTERED"], ["job-4", "REGISTERED"], ["job-5", "REGISTERED"], ["job-6", "READY"],
    ]);
    expect(h.notices).toContainEqual(expect.objectContaining({ kind: "notify", jobId: "job-6", level: "alarm", code: "job.opening-full" }));
    const job6 = h.fake.getRequests().filter((entry) => entry.jobId === "job-6" && entry.path.includes("DLVO"));
    expect(job6).toHaveLength(1);
    expect(job6.every((entry) => entry.method === "GET")).toBe(true);
  });

  test("A7 (PR-18 N1): createPage wirft ein unbeschreibbares Objekt → Auftrag endet laut, Bericht wird nicht abgelehnt", async () => {
    const h = engineHarness(s18());
    const plan = scheduler(h, () => { throw { [Symbol.toPrimitive]() { throw new Error("nein"); } }; });
    expect(plan.add(jobsFor(1)[0]!).ok).toBe(true);
    const results = await plan.run().all;
    expect(results.get("job-1")?.state.phase).toBe("DRAFT");
    expect(h.notices).toContainEqual(expect.objectContaining({ kind: "notify", jobId: "job-1", level: "alarm", code: "job.attention.exception" }));
  });
});
