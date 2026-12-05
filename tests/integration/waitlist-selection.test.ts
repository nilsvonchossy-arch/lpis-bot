import { expect, test } from "vitest";
import { loadScenario } from "../../fakelpis/scenario.js";
import { courseUrl, runJob, type JobSpec } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { OPEN, ANY_TIME } from "../gemeinsam/frist.js";

const spec: JobSpec = {
  id: "job-1", sppId: "900001", groups: ["9001", "9002"], waitlist: "firstChoice",
};
const posts = (h: ReturnType<typeof engineHarness>) =>
  h.fake.getRequests().filter(({ method, path }) => method === "POST" && path.includes("DLVO"));

test("S05: nach 400 ms bucht der Scheduler den freien Platz der Zweitwahl", async () => {
  const h = engineHarness({
    ...loadScenario("S05"),
    latency: { normalMs: [20, 20], atOpeningMs: [1000, 1000], spikeSec: 1 },
  });
  const scheduler = new Scheduler({
    ...h, createPage: (id) => h.newPage(id),
  });
  expect(scheduler.add(spec).ok).toBe(true);
  const report = (await scheduler.run().all).get(spec.id);
  expect(report?.state).toMatchObject({ phase: "REGISTERED", outcome: { lv: "9002" } });
  const firstLoad = h.fake.getRequests().find(({ path, method, relativeToOpeningMs }) =>
    path.includes("DLVO") && method === "GET" && relativeToOpeningMs >= 0);
  expect(firstLoad?.relativeToOpeningMs).toBeGreaterThanOrEqual(400);
  expect(report?.state.clicksByGroup).toEqual({ "9002": 1 });
  expect(posts(h)).toHaveLength(1);
});

test("S06: JobRunner nutzt nur die Warteliste der Erstwahl", async () => {
  const h = engineHarness(loadScenario("S06"));
  const report = await runJob(spec, h);
  expect(report.state).toMatchObject({ phase: "WAITLISTED", outcome: { lv: "9001" } });
  expect(report.state.clicksByGroup).toEqual({ "9001": 1 });
  expect(posts(h)).toHaveLength(1);
});

test.each([
  { situation: "alle Parallelgruppen bleiben voll", seatOpens: false },
  { situation: "in der Erstwahl wird ein Platz frei", seatOpens: true },
])("S07: zweite Warteliste ($situation)", async ({ seatOpens }) => {
  const scenario = loadScenario("S07");
  const h = engineHarness(seatOpens ? {
    ...scenario,
    planPoints: scenario.planPoints.map((point) => ({
      ...point,
      groups: point.groups.map((group) => group.lv === "9001"
        ? { ...group, free: 25, fillCurve: [[-60, 25], [1, 24]] } : group),
    })),
  } : scenario);
  const session = await h.session.ensure(spec.id, OPEN, ANY_TIME);
  if (!session.ok) throw new Error("Fake-Sitzung fehlt");
  const url = courseUrl(session.value, spec.sppId);
  const opensAt = h.fake.opensAtMs / 1000;
  await h.clock.sleepUntil(opensAt);
  const gate = boundGate(h.page, h.clock, { fireAt: opensAt }).gate;

  const first = await gate.load(course(url), "fire", OPEN);
  if (!first.ok || first.value.kind !== "GROUPS") throw new Error("Kursseite fehlt");
  expect(first.value.rowsByLv["9001"]?.free).toBe(0);
  expect(first.value.rowsByLv["9002"]?.free).toBe(0);
  const firstClick = await gate.submit({ snapshotId: first.value.snapshotId, lv: "9001", action: "waitlist" }, 0, OPEN, OPEN);
  expect(firstClick).toMatchObject({ ok: true, value: { rowsByLv: {
    "9001": { button: { action: "leave-waitlist" } },
    "9002": { button: { action: "waitlist" } },
  } } });
  expect(posts(h)).toHaveLength(1);

  await h.clock.sleepUntil(opensAt + 1);
  const next = await gate.load(course(url), "fire", OPEN);
  if (!next.ok || next.value.kind !== "GROUPS") throw new Error("Frische Kursseite fehlt");
  expect(next.value.rowsByLv["9001"]?.free).toBe(seatOpens ? 1 : 0);
  expect(next.value.rowsByLv["9002"]?.free).toBe(0);
  const secondClick = await gate.submit({ snapshotId: next.value.snapshotId, lv: "9002", action: "waitlist" }, 0, OPEN, OPEN);
  if (seatOpens) {
    expect(secondClick).toEqual({ ok: false, error: { code: "invalid-state", details: "no-button" } });
    expect(posts(h)).toHaveLength(1);
  } else {
    expect(secondClick).toMatchObject({ ok: true, value: { rowsByLv: {
      "9001": { button: { action: "leave-waitlist" } },
      "9002": { button: { action: "leave-waitlist" } },
    } } });
    expect(posts(h)).toHaveLength(2);
  }
});

test("S08: JobRunner wartet mit Regel none auf den später freien Platz", async () => {
  const h = engineHarness(loadScenario("S08"));
  // Der Platz wird bei +120 s frei. Der Versatz lässt einen Poll und Klick vor Ablauf des 120-s-Feuerfensters zu.
  const report = await runJob({ ...spec, waitlist: "none" }, { ...h, fireOffset: 2.5 });
  expect(report.state).toMatchObject({ phase: "REGISTERED", outcome: { lv: "9001" } });
  expect(posts(h)).toHaveLength(1);
  expect(posts(h)[0]?.relativeToOpeningMs).toBeGreaterThanOrEqual(120_000);
});
