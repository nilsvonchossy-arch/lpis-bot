import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { nextOpeningMs, remainingSeats, requestDelayMs, standardScenario, type Scenario } from "../../fakelpis/scenario.js";
import { openingStamp } from "../../fakelpis/pages.js";
import { createFakeLpis } from "../../fakelpis/server.js";
import { courses, login, setup, testScenario } from "../gemeinsam/fake-lpis-http.js";

test("die Öffnung liegt auf der nächsten vollen Serverminute", () => {
  expect(nextOpeningMs(60_350, 20)).toBe(120_000);
  expect(nextOpeningMs(120_000, 0)).toBe(120_000);
  expect(nextOpeningMs(119_999, 0.002)).toBe(180_000);
  expect(nextOpeningMs(60_350, 3.125, "exact")).toBe(63_475);
});

test("Z4: „ab …“ zeigt volle Minuten unverändert, sonst Sekunden und Millisekunden (Europe/Vienna)", () => {
  const minute = Date.UTC(2026, 11, 3, 15, 30);
  expect(openingStamp(minute)).toBe("03.12.2026 16:30");
  expect(openingStamp(minute + 15_000)).toBe("03.12.2026 16:30:15");
  expect(openingStamp(minute + 15_250)).toBe("03.12.2026 16:30:15,250");
  expect(openingStamp(minute + 250)).toBe("03.12.2026 16:30:00,250");
});

test("die Latenzspitze beginnt an der Öffnung und endet am Rand des Fensters", () => {
  const latency = { normalMs: [10, 20], atOpeningMs: [1000, 2000], spikeSec: 6 };
  expect(requestDelayMs(latency, -0.001, () => 0.5)).toBe(15);
  expect(requestDelayMs(latency, 0, () => 0)).toBe(1000);
  expect(requestDelayMs(latency, 5999.999, () => 0.5)).toBe(1500);
  expect(requestDelayMs(latency, 6000, () => 0.5)).toBe(15);
});

test("die Nachfragekurve berücksichtigt Serverzeit und den eigenen Platz", () => {
  const group = standardScenario.planPoints[0].groups[0];
  expect(remainingSeats(group, 2999.9, false)).toBe(25);
  expect(remainingSeats(group, 3000, false)).toBe(15);
  expect(remainingSeats(group, 3000, true)).toBe(14);
  expect(remainingSeats({ ...group, free: 1 }, 3000, true)).toBe(0);
});

test.each([
  ["forwardShare", -0.1],
  ["forwardShare", 1.1],
  ["forwardShare", NaN],
  ["forwardExtraMsAfterOpening", -1],
  ["forwardExtraMsAfterOpening", Infinity],
] as const)("lehnt ungültige Startlatenz für %s ab (%s)", (key, value) => {
  expect(() => createFakeLpis({ latency: { [key]: value } })).toThrow(RangeError);
});

test.each([
  { name: "negativer Wert", value: -1 },
  { name: "Wert über 100 ms", value: 101 },
  { name: "nicht endlicher Wert", value: Infinity },
  { name: "umgekehrte Grenzen", value: [15, 0] },
  { name: "zu kleine Untergrenze", value: [-1, 15] },
  { name: "zu große Obergrenze", value: [0, 101] },
  { name: "zusätzliche Grenze", value: [0, 15, 100] },
  { name: "falscher Datentyp", value: ["0", 15] },
  { name: "null", value: null },
])("lehnt ungültige Verarbeitungszeit ab ($name)", ({ value }) => {
  const processingMsBeforeDate = value as Scenario["processingMsBeforeDate"];
  expect(() => createFakeLpis({ processingMsBeforeDate })).toThrow(RangeError);
});

test("akzeptiert 0 und 100 ms als Verarbeitungszeit und als Bereichsgrenzen", () => {
  expect(() => createFakeLpis({ processingMsBeforeDate: 0 })).not.toThrow();
  expect(() => createFakeLpis({ processingMsBeforeDate: 100 })).not.toThrow();
  expect(() => createFakeLpis({ processingMsBeforeDate: [0, 100] })).not.toThrow();
});

test.each([
  { name: "ohne Refresh", queueInResponse: false, refreshSec: undefined, refreshTags: [] },
  { name: "mit Refresh statt Antwortschlange", queueInResponse: true, refreshSec: 2,
    refreshTags: ['<meta http-equiv="refresh" content="2">'] },
])("liefert während BUSY eine Warteseite $name", async ({ queueInResponse, refreshSec, refreshTags }) => {
  const fake = setup({
    ...testScenario,
    faults: { ...testScenario.faults, busyPageSec: 5, busyPageRefreshSec: refreshSec, queueInResponse },
  });
  const path = courses(await login(fake));

  fake.moveTo(0);
  const waiting = await fake.request(path);
  expect(waiting.status).toBe(200);
  expect(waiting.body).toContain("Bitte warten …");
  expect(waiting.body).not.toContain('class="b3k-data"');
  expect(waiting.body.match(/<meta http-equiv="refresh"[^>]*>/g) ?? []).toEqual(refreshTags);

  fake.moveTo(5000);
  const ready = await fake.request(path);
  expect(ready.body).toContain('class="b3k-data"');
  expect(ready.body).not.toContain('http-equiv="refresh"');
  expect(fake.getGentleness()).toMatchObject([{ pageLoadsFirst10s: 2 }]);
});

test.each([0, -1, 0.5, Infinity])("lehnt ein ungültiges Meta-Refresh-Intervall ab (%s)", (busyPageRefreshSec) => {
  const scenario = { ...standardScenario, faults: { ...standardScenario.faults, busyPageRefreshSec } };
  expect(() => createFakeLpis({ scenario })).toThrow(RangeError);
});

test("alle vier HTML-Fixtures sind als synthetisch gekennzeichnet", () => {
  const directory = new URL("../fixtures/lpis/synthetisch/", import.meta.url);
  const fixtures = readdirSync(directory).filter((filename) => filename.endsWith(".html"));
  expect(fixtures).toHaveLength(4);
  for (const fixture of fixtures) {
    const meta = readFileSync(new URL(fixture.replace(/\.html$/, ".meta.json"), directory), "utf8");
    expect(JSON.parse(meta)).toMatchObject({ synthetisch: true });
    const html = readFileSync(new URL(fixture, directory), "utf8");
    expect(html).not.toMatch(/https?:\/\/|@|[a-z]?[0-9]{7,8}/i);
  }
});
