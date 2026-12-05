import { Server } from "node:http";
import { expect, test, vi } from "vitest";
import { openingStamp } from "../../fakelpis/pages.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { courseReader, snapshotFromScan } from "../../src/core/lpis/course-page.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { courses, initialClientTime, login, parseForm, setup, testScenario } from "../gemeinsam/fake-lpis-http.js";

test("stiller Login erzeugt einen Studienplan und ersetzt die alte Session", async () => {
  const fake = setup();
  const first = await login(fake);
  const plan = await fake.request(first);
  expect(plan.status).toBe(200);
  expect(plan.body).toContain('name="ea_stupl"');
  expect(plan.body).toMatch(/<select name="studium_[a-f0-9]{32}"/);
  expect(plan.body).toContain('href="DLVO?SPP=900001"');
  const second = await login(fake);
  expect(second).not.toBe(first);
  expect((await fake.request(courses(first))).headers.location).toBe("/login/keycloak");
  expect((await fake.request(second)).status).toBe(200);
});

test("interaktiver Testlogin wartet auf Bestätigung, die Session läuft ab", async () => {
  const fake = setup({ ...testScenario, session: { mode: "interactive", ttlSec: 1 } });
  fake.moveTo(-2_000);
  const page = await fake.request("/login/microsoft");
  expect(page.body).toContain("Testanmeldung fortsetzen");
  expect(page.headers.location).toBeUndefined();
  const loginResponse = await fake.request("/login/microsoft", "POST");
  expect(loginResponse.status).toBe(303);
  const path = loginResponse.headers.location;
  fake.moveTo(-1_001);
  expect((await fake.request(path)).status).toBe(200);
  fake.moveTo(-1_000);
  expect((await fake.request(path)).headers.location).toBe("/login/keycloak");
});

test("ein vor der Öffnung geladenes Formular bleibt gesperrt", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  fake.moveTo(-0.25);
  const closed = await fake.request(path);
  expect(closed.body).toContain('class="timestamp"><span>ab ');
  expect(closed.body).toContain('value="anmelden" disabled');
  const fields = parseForm(closed.body, "9001");
  fake.moveTo(0);
  const result = await fake.request(path, "POST", fields.toString());
  expect(result.status).toBe(409);
  expect(fake.getRequests().at(-1)?.rejection).toBe("locked");
  const open = await fake.request(path);
  expect(open.body).toContain('value="anmelden">');
  expect(open.body).toContain('value="eintragen">');
});

test("HEAD lädt kein Formular und ein POST ohne Seitenabruf wird gezählt", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  fake.moveTo(0);
  expect((await fake.request(path, "HEAD")).status).toBe(200);
  const body = new URLSearchParams({ lv: "9001", action: "anmelden", seed: "DEMO-SEED" });
  expect((await fake.request(path, "POST", body.toString())).status).toBe(409);
  expect(fake.getRequests().at(-1)?.rejection).toBe("no-form");
});

test("frische Formulare wechseln Seed und Feldnamen und veraltete POSTs werden gezählt", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  fake.moveTo(1);
  const old = parseForm((await fake.request(path)).body, "9001");
  const fresh = parseForm((await fake.request(path)).body, "9001");
  expect(old.get("seed")).not.toBe(fresh.get("seed"));
  const oldHidden = [...old.keys()].find((key) => key.startsWith("f_"));
  const newHidden = [...fresh.keys()].find((key) => key.startsWith("f_"));
  expect(oldHidden).toBeDefined();
  expect(newHidden).toBeDefined();
  expect(oldHidden).not.toBe(newHidden);
  expect((await fake.request(path, "POST", old.toString())).status).toBe(409);
  expect(fake.getRequests().filter(({ rejection }) => rejection === "stale-form")).toHaveLength(1);

  const incomplete = new URLSearchParams(fresh);
  incomplete.delete(newHidden!);
  expect((await fake.request(path, "POST", incomplete.toString())).status).toBe(400);
  incomplete.delete("seed");
  expect((await fake.request(path, "POST", incomplete.toString())).status).toBe(400);
  expect(fake.getRequests().slice(-2).map(({ rejection }) => rejection)).toEqual(["invalid-form", "missing-fields"]);

  const registered = await fake.request(path, "POST", fresh.toString());
  expect(registered.body).toContain("Testanmeldung erfolgreich.");
  expect(registered.body).toContain('value="abmelden"');
  expect((await fake.request(path, "POST", fresh.toString())).status).toBe(409);
  expect(fake.getRequests().filter(({ rejection }) => rejection === "stale-form")).toHaveLength(2);
});

test("Warteliste und Austrageformular sind sichtbar, Abmeldung und Austragen werden abgelehnt", async () => {
  const [point] = testScenario.planPoints;
  const fake = setup({
    ...testScenario,
    planPoints: [{ ...point, groups: [point.groups[0]] }, { ...point, sppId: "900002", groups: [point.groups[1]] }],
  });
  const base = await login(fake);
  const path = courses(base);
  const other = courses(base, "900002");
  fake.moveTo(0);
  const initial = await fake.request(path);
  const seat = await fake.request(path, "POST", parseForm(initial.body, "9001").toString());
  const full = await fake.request(other);
  const waiting = await fake.request(other, "POST", parseForm(full.body, "9002").toString());
  expect(waiting.body).toContain('name="WLDEL_9002"');
  expect(waiting.body).toContain('value="austragen"');
  expect(waiting.body).toContain("aktuelle Wartelistenposition");
  expect((await fake.request(path, "POST", parseForm(seat.body, "9001").toString())).status).toBe(403);
  expect((await fake.request(other, "POST", parseForm(waiting.body, "9002").toString())).status).toBe(403);
  expect(fake.getRequests().filter(({ rejection }) => rejection === "forbidden-action")).toHaveLength(2);
});

test("der Zähler erfasst Hinweg, Ankunft und Abschluss mit getrennten Latenzhälften", async () => {
  const fake = setup({ ...testScenario, latency: { normalMs: [10, 10], atOpeningMs: [30, 30], spikeSec: 2 } });
  const base = await login(fake);
  const path = courses(base);
  expect(fake.opensAtMs % 60_000).toBe(0);
  fake.moveTo(-12.125);
  const before = await fake.request(path);
  fake.moveTo(17.375);
  const after = await fake.request(path);
  expect(before.body).toContain('value="anmelden" disabled');
  expect(after.body).toContain('value="anmelden">');
  expect(fake.delays.slice(-4)).toEqual([5, 5, 15, 15]);
  expect(fake.getRequests().slice(-2)).toEqual([
    {
      method: "GET", path, sessionId: base.split("/")[3], forwardMs: 5, processingMs: 0, arrivedAtMs: fake.opensAtMs - 7.125,
      relativeToOpeningMs: -7.125, completedAtMs: fake.opensAtMs - 2.125, inFlightAtArrival: 1,
    },
    {
      method: "GET", path, sessionId: base.split("/")[3], forwardMs: 15, processingMs: 0, arrivedAtMs: fake.opensAtMs + 32.375,
      relativeToOpeningMs: 32.375, completedAtMs: fake.opensAtMs + 47.375, inFlightAtArrival: 1,
    },
  ]);
});

const fixedRtt = { normalMs: [200, 200], atOpeningMs: [200, 200], spikeSec: 6 };

test.each([
  { name: "70/30 aus dem Szenario", startLatency: undefined, forwardMs: 140, returnMs: 60 },
  { name: "30/70 über die Startoption", startLatency: { forwardShare: 0.3 }, forwardMs: 60, returnMs: 140 },
  { name: "0/100", startLatency: { forwardShare: 0 }, forwardMs: 0, returnMs: 200 },
  { name: "100/0", startLatency: { forwardShare: 1 }, forwardMs: 200, returnMs: 0 },
])("teilt 200 ms RTT in $name", async ({ startLatency, forwardMs, returnMs }) => {
  const fake = setup({ ...testScenario, latency: { ...fixedRtt, forwardShare: 0.7 } }, undefined, { latency: startLatency });
  const path = courses(await login(fake));
  const waitsBefore = fake.delays.length;
  fake.moveTo(900);

  const reply = await fake.request(path);
  expect(reply.status).toBe(200);
  expect(fake.delays.slice(waitsBefore)).toEqual([forwardMs, returnMs].filter((ms) => ms > 0));
  const arrivedAtMs = fake.opensAtMs + 900 + forwardMs;
  expect(fake.getRequests().at(-1)).toMatchObject({
    forwardMs, arrivedAtMs, relativeToOpeningMs: 900 + forwardMs, completedAtMs: fake.opensAtMs + 1100,
  });
  expect(reply.headers.date).toBe(new Date(arrivedAtMs).toUTCString());
});

test("der Hinweg verlängert sich um 30 ms, sobald seine reguläre Ankunft die Öffnung erreicht", async () => {
  const fake = setup({ ...testScenario, latency: fixedRtt }, undefined, { latency: { forwardExtraMsAfterOpening: 30 } });
  const path = courses(await login(fake));
  const waitsBefore = fake.delays.length;

  fake.moveTo(-100.25);
  expect((await fake.request(path)).body).toContain('value="anmelden" disabled');
  fake.moveTo(-100);
  expect((await fake.request(path)).body).toContain('value="anmelden">');
  fake.moveTo(0);
  expect((await fake.request(path)).body).toContain('value="anmelden">');

  expect(fake.delays.slice(waitsBefore)).toEqual([100, 100, 130, 100, 130, 100]);
  expect(fake.getRequests().slice(-3)).toMatchObject([
    { forwardMs: 100, relativeToOpeningMs: -0.25, completedAtMs: fake.opensAtMs + 99.75 },
    { forwardMs: 130, relativeToOpeningMs: 30, completedAtMs: fake.opensAtMs + 130 },
    { forwardMs: 130, relativeToOpeningMs: 130, completedAtMs: fake.opensAtMs + 230 },
  ]);
});

test("bei der Warteseite erreicht auch der letzte Antwortteil den Client nach dem kürzeren Rückweg", async () => {
  const fake = setup({
    ...testScenario,
    latency: { ...fixedRtt, forwardShare: 0.7, forwardExtraMsAfterOpening: 30 },
    faults: { ...testScenario.faults, busyPageSec: 1, queueInResponse: true },
  });
  const path = courses(await login(fake));
  const waitsBefore = fake.delays.length;
  fake.moveTo(0);

  const reply = await fake.request(path);
  expect(reply.body).toContain("Bitte warten");
  expect(reply.body).toContain('class="b3k-data"');
  expect(fake.delays.slice(waitsBefore)).toEqual([170, 60, 830]);
  expect(fake.getRequests().at(-1)).toMatchObject({
    forwardMs: 170, relativeToOpeningMs: 170, completedAtMs: fake.opensAtMs + 1060,
  });
});

test("ein Reload vor der Öffnung erreicht mit halber RTT die offene Seite", async () => {
  const latency = { normalMs: [100, 100], atOpeningMs: [100, 100], spikeSec: 6 };
  const fake = setup({ ...testScenario, latency });
  const path = courses(await login(fake));
  fake.moveTo(-30);
  const page = await fake.request(path);
  expect(page.body).toContain('value="anmelden">');
  expect(fake.getRequests().at(-1)).toMatchObject({
    relativeToOpeningMs: 20,
    completedAtMs: fake.opensAtMs + 70,
  });
  expect(fake.delays.slice(-2)).toEqual([50, 50]);
});

test("eine exakte Öffnung folgt drei Sekunden nach dem verschobenen Serverstart", async () => {
  const fake = setup({ ...testScenario, opensInSec: 3, openingAlignment: "exact" });
  const path = courses(await login(fake));
  expect(fake.opensAtMs).toBe(initialClientTime + testScenario.serverClockOffsetMs + 3000);
  fake.moveTo(-0.25);
  expect((await fake.request(path)).body).toContain('value="anmelden" disabled');
  fake.moveTo(0);
  expect((await fake.request(path)).body).toContain('value="anmelden">');
});

test("Z4: bei exakter Öffnung zeigt die Seite kein abgerundetes „ab hh:mm“; der Parser lehnt den Wert laut ab", async () => {
  const fake = setup({ ...testScenario, opensInSec: 3.25, openingAlignment: "exact" });
  const path = courses(await login(fake));
  expect(fake.opensAtMs % 60_000).not.toBe(0);
  fake.moveTo(-1_000);
  const body = (await fake.request(path)).body;
  const stamp = /class="timestamp"><span>ab ([^<]+)</.exec(body)?.[1];
  expect(stamp).toBe(openingStamp(fake.opensAtMs));
  expect(stamp).toMatch(/^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}(,\d{3})?$/);
  // Derselbe Parser wie in der Engine, mit der Stempelzeile der Fake-Seite (Knotenmodell wie tests/unit/opening.test.ts).
  const row = root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [el("div", { class: "timestamp" }, [el("span", {}, [text(`ab ${stamp}`)])])]),
  ])]));
  expect(snapshotFromScan(courseReader().scan(row), 1)).toMatchObject({ kind: "GROUPS", opensAt: null, openingRejected: `ab ${stamp}` });
});

test("HEAD liefert die verschobene Serverzeit in ganzen HTTP-Sekunden", async () => {
  const fake = setup({ ...testScenario, serverClockOffsetMs: 2_350 });
  const response = await fake.request("/", "HEAD");
  expect(response.status).toBe(200);
  expect(response.body).toBe("");
  expect(response.headers.date).toBe(new Date(initialClientTime + 2_350).toUTCString());
  expect(fake.getRequests()[0].arrivedAtMs).toBe(initialClientTime + 2_350);
});

test.each(["HEAD", "GET"])("%s stempelt Date 15 ms nach der erfassten Ankunft", async (method) => {
  const useStartOption = method === "HEAD";
  const fake = setup(
    { ...testScenario, latency: fixedRtt, processingMsBeforeDate: useStartOption ? 5 : 15 },
    undefined,
    useStartOption ? { processingMsBeforeDate: 15 } : {},
  );
  const path = method === "HEAD" ? "/" : courses(await login(fake));
  const waitsBefore = fake.delays.length;
  // Ankunft vor dem Sekundenwechsel, Date nach dem Sekundenwechsel.
  fake.moveTo(-110);
  const response = await fake.request(path, method);

  const arrivedAtMs = fake.opensAtMs - 10;
  expect(response.status).toBe(200);
  expect(response.headers.date).toBe(new Date(arrivedAtMs + 15).toUTCString());
  expect(response.headers.date).not.toBe(new Date(arrivedAtMs).toUTCString());
  expect(fake.delays.slice(waitsBefore)).toEqual([100, 15, 100]);
  expect(fake.getRequests().at(-1)).toMatchObject({
    method, path, forwardMs: 100, processingMs: 15, arrivedAtMs,
    relativeToOpeningMs: -10, completedAtMs: fake.opensAtMs + 105,
  });
  if (method === "GET") {
    expect(response.body).toContain('value="anmelden" disabled');
  }
});

test("der Bereich von 0 bis 15 ms ist mit einem festen Seed reproduzierbar", async () => {
  async function measure() {
    let seed = 42;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const fake = setup(testScenario, undefined, { processingMsBeforeDate: [0, 15], random });
    for (let request = 0; request < 4; request++) {
      await fake.request("/", "HEAD");
    }
    return fake.getRequests().map(({ processingMs }) => processingMs);
  }

  const observed = await measure();
  expect(await measure()).toEqual(observed);
  expect(new Set(observed).size).toBe(4);
  for (const ms of observed) {
    expect(ms).toBeGreaterThanOrEqual(0);
    expect(ms).toBeLessThanOrEqual(15);
  }
});

test("das Szenario steuert Warteseite, Dialog und erste simulierte Ablehnung", async () => {
  const fake = setup({
    ...testScenario,
    faults: { busyPageSec: 1, dialogOnRegister: true, rejectFirstClicks: { "9001": 1 } },
  });
  const path = courses(await login(fake));
  fake.moveTo(0);
  expect((await fake.request(path)).body).toContain("Bitte warten");
  fake.moveTo(1_000);
  const open = await fake.request(path);
  expect(open.body).toContain("Testanmeldung bestätigen?");
  const rejected = await fake.request(path, "POST", parseForm(open.body, "9001").toString());
  expect(rejected.status).toBe(503);
  expect(fake.getRequests().at(-1)?.rejection).toBe("simulated-rejection");
  const accepted = await fake.request(path, "POST", parseForm(rejected.body, "9001").toString());
  expect(accepted.body).toContain("Testanmeldung erfolgreich.");
});

test("ein simuliertes Verbindungsende gibt den Tab für den nächsten Request frei", async () => {
  const fake = setup({ ...testScenario, faults: { ...testScenario.faults, disconnectFirstLoads: 1 } });
  const path = courses(await login(fake));
  const meta = { "x-fake-job": "job-a", "x-fake-tab": "tab-a" };
  fake.moveTo(0);
  expect((await fake.request(path, "GET", "", meta)).status).toBe(0);
  expect((await fake.request(path, "GET", "", meta)).status).toBe(200);
  expect(fake.getRequests().slice(-2).map(({ completedAtMs, inFlightAtArrival }) => [completedAtMs, inFlightAtArrival])).toEqual([
    [fake.opensAtMs, 1], [fake.opensAtMs, 1],
  ]);
  expect(fake.getGentleness()).toMatchObject([{ pageLoadsFirst10s: 2, maxConcurrentRequests: 1, passed: true }]);
});

test("Z1: 15 Kurs-GETs plus 1 POST im Öffnungsfenster → Sanftheit verletzt (POST zählt als Navigation)", async () => {
  const fake = setup();
  const path = courses(await login(fake));
  const meta = { "x-fake-job": "job-a", "x-fake-tab": "tab-a" };
  let last = "";
  for (let n = 0; n < 15; n++) {
    fake.moveTo(n * 200);
    last = (await fake.request(path, "GET", "", meta)).body;
  }
  expect(fake.getGentleness()).toMatchObject([{ jobPageLoadsFirst10s: 15, jobNavigationsFirst10s: 15, passed: true }]);
  fake.moveTo(3_100);
  expect((await fake.request(path, "POST", parseForm(last, "9001").toString(), meta)).status).toBe(200);
  expect(fake.getGentleness()).toMatchObject([{ jobPageLoadsFirst10s: 15, jobNavigationsFirst10s: 16, passed: false }]);
});

test("die HTTP-Auswertung erfasst Keepalives, parallele Requests und einen HEAD getrennt", async () => {
  const fake = setup(testScenario);
  const path = courses(await login(fake));
  const meta = { "x-fake-job": "job-a", "x-fake-tab": "tab-a" };
  const keepalive = { ...meta, "x-fake-purpose": "keepalive" };
  fake.moveTo(-120_000);
  await fake.request(path, "GET", "", keepalive);
  fake.moveTo(0);
  await Promise.all([fake.request(path, "GET", "", keepalive), fake.request(path, "HEAD", "", meta)]);
  expect(fake.getGentleness()).toMatchObject([{
    jobId: "job-a", pageLoadsFirst10s: 1, minKeepaliveGapMs: 120_000, maxConcurrentRequests: 2, passed: false,
  }]);
  expect(fake.getRequests().at(-1)).toMatchObject({ tabId: "tab-a", jobId: "job-a", method: "HEAD" });
  expect(fake.getRequests().slice(-2).map(({ completedAtMs, inFlightAtArrival }) => [completedAtMs, inFlightAtArrival])).toEqual([
    [fake.opensAtMs, 1], [fake.opensAtMs, 2],
  ]);
});

test("ein laufender Rückweg bleibt bis zum HTTP-Abschluss im Protokoll offen", async () => {
  const latency = { normalMs: [0, 0], atOpeningMs: [20, 20], spikeSec: 6 };
  let markResponseStarted!: () => void;
  let finishResponse!: () => void;
  const responseStarted = new Promise<void>((resolve) => { markResponseStarted = resolve; });
  const responseCanFinish = new Promise<void>((resolve) => { finishResponse = resolve; });
  let waits = 0;
  const fake = setup({ ...testScenario, latency }, async () => {
    if (++waits === 2) {
      markResponseStarted();
      await responseCanFinish;
    }
  });
  const path = courses(await login(fake));
  fake.moveTo(0);
  const pending = fake.request(path);
  await responseStarted;
  try {
    expect(fake.getRequests().at(-1)).toMatchObject({
      arrivedAtMs: fake.opensAtMs + 10, completedAtMs: null, inFlightAtArrival: 1,
    });
  } finally {
    finishResponse();
    await pending;
  }
  expect(fake.getRequests().at(-1)?.completedAtMs).toBe(fake.opensAtMs + 20);
});

test("der Server übergibt ausschließlich Loopback und einen freien Port an Node", async () => {
  const blocked = new Error("Bind-Probe beendet");
  const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(() => {
    throw blocked;
  });
  try {
    await expect(startFakeLpis()).rejects.toBe(blocked);
    expect(listen).toHaveBeenCalledOnce();
    expect(listen).toHaveBeenCalledWith(0, "127.0.0.1", expect.any(Function));
  } finally {
    listen.mockRestore();
  }
});

test("der TCP-Listener bindet an 127.0.0.1, beantwortet HEAD und lässt sich beenden", async (context) => {
  const fake = await startFakeLpis({ scenario: testScenario }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EPERM" && error.syscall === "listen" && process.env.FAKELPIS_ALLOW_SKIP_TCP === "1") {
      context.skip("Sandbox verweigert TCP-Bind an 127.0.0.1");
    }
    throw error;
  });
  console.log(`Fake-LPIS TCP ${fake.address}:${fake.port}, PID ${process.pid}`);
  try {
    expect(fake.address).toBe("127.0.0.1");
    expect(fake.port).toBeGreaterThan(0);
    expect(fake.baseUrl).toBe(`http://127.0.0.1:${fake.port}`);
    const response = await fetch(fake.baseUrl, { method: "HEAD", signal: AbortSignal.timeout(2000) });
    expect(response.status).toBe(200);
  } finally {
    await Promise.all([fake.close(), fake.close()]);
    console.log(`Fake-LPIS TCP ${fake.address}:${fake.port} beendet`);
  }
});
