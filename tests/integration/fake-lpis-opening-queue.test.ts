import { setImmediate } from "node:timers/promises";
import { expect, test } from "vitest";
import type { OpeningLoad } from "../../fakelpis/scenario.js";
import { courses, login, parseForm, setup, testScenario } from "../gemeinsam/fake-lpis-http.js";

const openingLoad: OpeningLoad = { fromMs: -2000, toMs: 2000, waitMs: [10_000, 40_000], decideAt: "processing" };

test.each([
  { sample: 0.25, expectedMs: 17_500 },
  { sample: 1, expectedMs: 40_000 },
])("zieht $expectedMs ms Lastwartezeit aus der konfigurierten Zufallsquelle", async ({ sample, expectedMs }) => {
  const fake = setup(testScenario, undefined, { openingLoad, random: () => sample });
  const path = courses(await login(fake));
  fake.moveTo(-2000);
  expect((await fake.request("/", "HEAD")).status).toBe(200);
  expect(fake.delays).toEqual([]);
  expect((await fake.request(path)).body).toContain('value="anmelden">');
  expect(fake.delays).toEqual([expectedMs]);
  expect(fake.getRequests().at(-1)).toMatchObject({
    relativeToOpeningMs: -2000,
    queuePosition: 1,
    responseAtMs: fake.opensAtMs - 2000 + expectedMs,
  });
  fake.moveTo(40_001);
  await fake.request(path);
  expect(fake.getRequests().at(-1)).toMatchObject({ queuePosition: null });
  expect(fake.delays).toEqual([expectedMs]);
});

test("ein kurz wartender GET überholt einen früheren POST bei der Platzvergabe nicht", async () => {
  const load: OpeningLoad = { fromMs: 1000, toMs: 2000, waitMs: [0, 400], decideAt: "processing" };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Drei Login-Aufrufe und der erste GET ziehen nur je die RTT. Danach zieht jeder Request auch seine Wartezeit.
  const draws = [0, 0, 0, 0, 0, 0.75, 0, 0.125].values();
  const fake = setup(testScenario, () => gate, { openingLoad: load, random: () => draws.next().value ?? 0 });
  const path = courses(await login(fake));
  fake.moveTo(900);
  const before = await fake.request(path);

  fake.moveTo(1100);
  const posting = fake.request(path, "POST", parseForm(before.body, "9001").toString(), { "x-fake-tab": "post" });
  let loading: ReturnType<typeof fake.request> | undefined;
  try {
    await setImmediate();
    expect(fake.delays).toEqual([300]);
    fake.moveTo(1200);
    loading = fake.request(path, "GET", "", { "x-fake-tab": "get" });
    await setImmediate();
    expect(fake.getRequests().slice(-2)).toMatchObject([
      { method: "POST", relativeToOpeningMs: 1100, queuePosition: 1, completedAtMs: null },
      { method: "GET", relativeToOpeningMs: 1200, queuePosition: 2, completedAtMs: null },
    ]);
  } finally {
    release();
    await Promise.all([posting, loading]);
  }
  expect((await posting).body).toContain("Testanmeldung erfolgreich");
  expect((await loading)?.body).toContain('value="abmelden"');
  expect(fake.getRequests().slice(-2)).toMatchObject([
    { method: "POST", processingStartedAtMs: fake.opensAtMs + 1400, placement: "seat" },
    { method: "GET", processingStartedAtMs: fake.opensAtMs + 1400 },
  ]);
});

test.each([
  { waitMs: [-1, 200] },
  { waitMs: [200, 100] },
  { waitMs: [0, 40_001] },
  { fromMs: 2000 },
] satisfies Partial<OpeningLoad>[])("weist ungültige Lastkonfiguration ab (%j)", (invalid) => {
  expect(() => setup({ ...testScenario, openingLoad: { ...openingLoad, ...invalid } })).toThrow(RangeError);
});
