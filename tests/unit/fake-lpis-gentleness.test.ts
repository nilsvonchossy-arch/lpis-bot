import { expect, test } from "vitest";
import { createGentlenessCounter } from "../../fakelpis/gentleness.js";

type Activity = Parameters<ReturnType<typeof createGentlenessCounter>["start"]>[0];

const request = (relative: number, overrides?: Partial<Activity>): Activity => ({
  sessionId: "session-a",
  jobId: "job-a",
  tabId: "tab-a",
  pageLoad: true,
  keepalive: false,
  arrivedAtMs: 1_000_000 + relative,
  relativeToOpeningMs: relative,
  ...overrides,
});

test("15 Aufrufe im halboffenen 10-s-Fenster sind erlaubt, der 16. verletzt die Grenze", () => {
  const counter = createGentlenessCounter();
  for (const relative of [-0.125, ...Array.from({ length: 14 }, (_, index) => index), 9_999.875, 10_000]) {
    counter.start(request(relative))();
  }
  counter.start(request(1, { pageLoad: false }))();
  expect(counter.report()[0]).toMatchObject({ pageLoadsFirst10s: 15, passed: true });
  counter.start(request(9_000))();
  expect(counter.report()[0]).toMatchObject({ pageLoadsFirst10s: 16, passed: false });
  counter.start(request(1, { jobId: "job-b" }))();
  counter.start(request(1, { sessionId: "session-b" }))();
  expect(counter.report().slice(1)).toMatchObject([
    { sessionId: "session-a", jobId: "job-b", pageLoadsFirst10s: 1, passed: true },
    { sessionId: "session-b", jobId: "job-a", pageLoadsFirst10s: 1, jobPageLoadsFirst10s: 17, passed: false },
  ]);
});

test("120 Sekunden Keepalive-Abstand sind erlaubt, eine Millisekunde weniger wird gemeldet", () => {
  const counter = createGentlenessCounter();
  counter.start(request(-300_000, { keepalive: true }))();
  counter.start(request(-200_000))();
  counter.start(request(-180_000, { keepalive: true }))();
  expect(counter.report()[0]).toMatchObject({ minKeepaliveGapMs: 120_000, passed: true });
  counter.start(request(-60_001, { keepalive: true }))();
  expect(counter.report()[0]).toMatchObject({ minKeepaliveGapMs: 119_999, passed: false });
  counter.start(request(60_000, { sessionId: "session-b", keepalive: true }))();
  expect(counter.report()[1]).toMatchObject({ minKeepaliveGapMs: null, jobMinKeepaliveGapMs: 119_999, passed: false });
});

test("Parallele Tabs sind erlaubt, Überschneidungen im selben Tab zählen für beide Aufträge", () => {
  const counter = createGentlenessCounter();
  const first = counter.start(request(0));
  const otherTab = counter.start(request(0, { tabId: "tab-b" }));
  const otherSession = counter.start(request(0, { sessionId: "session-b", tabId: "tab-c" }));
  expect(counter.report().every(({ passed }) => passed)).toBe(true);

  const clash = counter.start(request(1, { jobId: "job-b", pageLoad: false }));
  expect(counter.report()).toMatchObject([
    { jobId: "job-a", sessionId: "session-a", maxConcurrentRequests: 2, passed: false },
    { jobId: "job-a", sessionId: "session-b", maxConcurrentRequests: 1, passed: true },
    { jobId: "job-b", sessionId: "session-a", maxConcurrentRequests: 2, passed: false },
  ]);
  for (const end of [first, otherTab, otherSession, clash]) {
    end();
    end();
  }
  counter.start(request(1, { jobId: "job-c" }))();
  expect(counter.report().at(-1)).toMatchObject({ maxConcurrentRequests: 1, passed: true });
});

test("ein laufender Request im selben Tab bleibt beim Sessionwechsel sichtbar", () => {
  const counter = createGentlenessCounter();
  const first = counter.start(request(0));
  const second = counter.start(request(1, { sessionId: "session-b" }));
  expect(counter.report()).toMatchObject([
    { sessionId: "session-a", maxConcurrentRequests: 2, passed: false },
    { sessionId: "session-b", maxConcurrentRequests: 2, passed: false },
  ]);
  first();
  second();
});

test("Z1: 15 GET plus 1 POST im Öffnungsfenster verletzen die Grenze, POST zählt als Navigation", () => {
  const counter = createGentlenessCounter();
  for (let n = 0; n < 15; n++) counter.start(request(n * 100, { navigation: true }))();
  expect(counter.report()[0]).toMatchObject({ pageLoadsFirst10s: 15, navigationsFirst10s: 15, jobNavigationsFirst10s: 15, passed: true });
  counter.start(request(1_600, { pageLoad: false, navigation: true }))();
  expect(counter.report()[0]).toMatchObject({ pageLoadsFirst10s: 15, navigationsFirst10s: 16, jobNavigationsFirst10s: 16, passed: false });
});

test("Z1: POST vor der Öffnung, nach dem Fenster und HEAD zählen nicht", () => {
  const counter = createGentlenessCounter();
  for (let n = 0; n < 15; n++) counter.start(request(n * 100))();
  counter.start(request(-1, { pageLoad: false, navigation: true }))();
  counter.start(request(10_000, { pageLoad: false, navigation: true }))();
  counter.start(request(500, { pageLoad: false, navigation: false }))();
  expect(counter.report()[0]).toMatchObject({ navigationsFirst10s: 15, passed: true });
});
