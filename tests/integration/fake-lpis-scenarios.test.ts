import { readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import { courses, initialClientTime, login, parseForm, setup } from "../gemeinsam/fake-lpis-http.js";

type Fake = ReturnType<typeof setup>;
type ScenarioCheck = (fake: Fake, scenario: MatrixScenario) => Promise<void>;

async function submit(fake: Fake, path: string, page: string, lv: string) {
  return fake.request(path, "POST", parseForm(page, lv).toString());
}

async function loadFromQueue(fake: Fake) {
  const path = courses(await login(fake));
  fake.moveTo(-400);
  const page = await fake.request(path);
  const queued = fake.getRequests().filter(({ queuePosition }) => queuePosition != null);
  expect(queued.map(({ relativeToOpeningMs, queuePosition }) => [relativeToOpeningMs, queuePosition]))
    .toEqual([[-500, 1], [-500, 2], [-400, 3]]);
  expect(queued.map(({ processingStartedAtMs }) => processingStartedAtMs))
    .toEqual([fake.opensAtMs + 3000, fake.opensAtMs + 3000, fake.opensAtMs + 3100]);
  return { path, page, queued };
}

const checks = {
  async S01(fake) {
    const path = courses(await login(fake));
    fake.moveTo(20);
    const page = await fake.request(path);
    const reply = await submit(fake, path, page.body, "9001");
    expect(reply.body).toContain('name="LVDEL_9001"');
    expect(fake.getRequests().at(-2)?.relativeToOpeningMs).toBe(50);
  },
  async S02(fake, scenario) {
    const path = courses(await login(fake));
    expect(scenario.app?.pcClockOffsetsMs).toEqual([2000, -2000]);
    expect(scenario.app?.ntpOffsetMs).toBe(0);
    for (const [index, offset] of scenario.app!.pcClockOffsetsMs!.entries()) {
      const relative = 20 + index * 10;
      fake.moveTo(relative);
      const page = await fake.request(path);
      expect(page.body).toContain('value="anmelden">');
      expect(fake.getRequests().at(-1)?.arrivedAtMs).toBe(fake.opensAtMs + relative + 30);
      expect(new Date(page.headers.date).getTime()).toBe(fake.opensAtMs);
      expect(new Date(fake.opensAtMs + relative + offset).toUTCString()).not.toBe(page.headers.date);
    }
  },
  async S03(fake, scenario) {
    const path = courses(await login(fake));
    expect(scenario.app?.ntpOffsetMs).toBeNull();
    fake.moveTo(100.25);
    const time = await fake.request("/", "HEAD");
    expect(time.body).toBe("");
    expect(time.headers.date).toBe(new Date(fake.opensAtMs).toUTCString());
    expect(fake.getRequests().at(-1)?.relativeToOpeningMs).toBe(130.25);
    expect((await fake.request(path)).body).toContain('value="anmelden">');
  },
  async S04(fake, scenario) {
    const path = courses(await login(fake));
    expect(scenario.serverClockOffsetMs).toBe(350);
    expect(scenario.app?.ntpOffsetMs).toBe(0);
    fake.moveTo(950);
    const page = await fake.request(path);
    expect(fake.getRequests().at(-1)).toMatchObject({ arrivedAtMs: fake.opensAtMs + 980, completedAtMs: fake.opensAtMs + 1010 });
    expect(new Date(page.headers.date).getTime()).toBe(fake.opensAtMs);
  },
  async S05(fake) {
    const path = courses(await login(fake));
    fake.moveTo(300);
    expect(parseForm((await fake.request(path)).body, "9001").get("action")).toBe("anmelden");
    fake.moveTo(370);
    const page = await fake.request(path);
    expect(fake.getRequests().at(-1)?.relativeToOpeningMs).toBe(400);
    expect(parseForm(page.body, "9001").get("action")).toBe("eintragen");
    expect((await submit(fake, path, page.body, "9002")).body).toContain('name="LVDEL_9002"');
  },
  async S06(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const reply = await submit(fake, path, (await fake.request(path)).body, "9001");
    expect(reply.body).toContain('name="WLDEL_9001"');
    expect(reply.body).toContain('Wartelisteneinträge">3 / 3');
    expect(reply.body).not.toContain('name="WLDEL_9002"');
  },
  async S07(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const first = await submit(fake, path, (await fake.request(path)).body, "9001");
    const second = await submit(fake, path, first.body, "9002");
    expect(second.body).toContain('name="WLDEL_9001"');
    expect(second.body).toContain('name="WLDEL_9002"');
  },
  async S08(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    expect(parseForm((await fake.request(path)).body, "9001").get("action")).toBe("eintragen");
    fake.moveTo(119_990);
    expect(parseForm((await fake.request(path)).body, "9001").get("action")).toBe("eintragen");
    expect(fake.getRequests().some(({ method }) => method === "POST")).toBe(false);
    fake.moveTo(120_010);
    const open = await fake.request(path);
    expect((await submit(fake, path, open.body, "9001")).body).toContain('name="LVDEL_9001"');
  },
  async S09(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const before = await fake.request(path);
    expect(parseForm(before.body, "9001").get("action")).toBe("anmelden");
    fake.moveTo(400);
    const race = await submit(fake, path, before.body, "9001");
    expect(race.body).toContain('name="WLDEL_9001"');
    const seat = await submit(fake, path, race.body, "9002");
    expect(seat.body).toContain('name="LVDEL_9002"');
    expect(seat.body).not.toContain('name="WLDEL_9001"');
    expect((await fake.request(path)).body).not.toContain("Wartelisteneintrag");
  },
  async S10(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    let page = await fake.request(path);
    for (let attempt = 0; attempt < 3; attempt++) {
      page = await submit(fake, path, page.body, "9001");
      expect(page.status).toBe(503);
    }
    expect(fake.getRequests().filter(({ rejection }) => rejection === "simulated-rejection")).toHaveLength(3);
    expect((await submit(fake, path, page.body, "9002")).body).toContain('name="LVDEL_9002"');
  },
  async S11(fake, scenario) {
    const advertised = (scenario.advertisedOpeningShiftSec ?? 0) * 1000;
    expect(advertised).toBe(-60_000);
    fake.moveTo(advertised - 1000);
    const path = courses(await login(fake));
    for (const relative of [advertised, advertised + 2000, advertised + 30_000]) {
      fake.moveTo(relative);
      const page = await fake.request(path);
      expect(page.body).toContain('value="anmelden" disabled');
      expect(page.body).toContain('<span>ab 03.12.2026 16:25</span>');
    }
    fake.moveTo(0);
    expect((await fake.request(path)).body).toContain('value="anmelden">');
  },
  async S12(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const page = await fake.request(path);
    expect(page.body).toContain("Bitte warten");
    expect(page.body).toContain('class="b3k-data"');
    expect(page.body.indexOf("Bitte warten")).toBeLessThan(page.body.indexOf('class="b3k-data"'));
    expect(fake.delays).toEqual([20_000]);
    expect(fake.getRequests().filter((entry) => entry.path === path && entry.method === "GET")).toHaveLength(1);
    expect((await submit(fake, path, page.body, "9001")).body).toContain('name="LVDEL_9001"');
  },
  async S13(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const before = fake.delays.length;
    const page = await fake.request(path);
    expect(page.body).toContain('value="anmelden">');
    expect(fake.delays.slice(before)).toEqual([4000, 4000]);
    expect(fake.getRequests().at(-1)).toMatchObject({
      relativeToOpeningMs: 4000, completedAtMs: fake.opensAtMs + 8000, inFlightAtArrival: 1,
    });
    expect(new Date(page.headers.date).getTime()).toBe(fake.opensAtMs + 4000);
    expect(fake.getGentleness()[0].maxConcurrentRequests).toBe(1);
  },
  async S14(fake) {
    const previous = await login(fake);
    fake.moveTo(-45_000);
    expect((await fake.request(courses(previous))).status).toBe(200);
    fake.moveTo(-20_000);
    expect((await fake.request(courses(previous))).status).toBe(200);
    fake.moveTo(11_000);
    expect((await fake.request(courses(previous))).headers.location).toBe("/login/keycloak");
    const renewed = await login(fake);
    expect(renewed).not.toBe(previous);
    expect((await fake.request(courses(renewed))).body).toContain('value="anmelden">');
  },
  async S15(fake) {
    const previous = await login(fake);
    fake.moveTo(-40_000);
    expect((await fake.request(courses(previous))).status).toBe(200);
    fake.moveTo(-20_000);
    expect((await fake.request(courses(previous))).headers.location).toBe("/login/keycloak");
    const interactive = await fake.request("/login/microsoft");
    expect(interactive.status).toBe(200);
    expect(interactive.body).toContain("Testanmeldung fortsetzen");
    const signedIn = await fake.request("/login/microsoft", "POST");
    expect(signedIn.headers.location).not.toBe(previous);
    fake.moveTo(0);
    expect((await fake.request(courses(signedIn.headers.location))).body).toContain('value="anmelden">');
  },
  async S16(fake) {
    const old = courses(await login(fake));
    fake.moveTo(0);
    const page = await fake.request(old);
    const foreign = courses(await login(fake));
    expect(foreign).not.toBe(old);
    expect((await submit(fake, old, page.body, "9001")).headers.location).toBe("/login/keycloak");
    const recovered = courses(await login(fake));
    expect(recovered).not.toBe(foreign);
    expect((await fake.request(recovered)).status).toBe(200);
  },
  async S17(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const page = await fake.request(path);
    expect(page.body).toContain('name="LVDEL_9001"');
    expect(fake.getRequests().every(({ method }) => method !== "POST")).toBe(true);
  },
  async S18(fake, scenario) {
    const base = await login(fake);
    fake.moveTo(0);
    const paths = scenario.planPoints.map((point) => courses(base, point.sppId));
    const headers = paths.map((_, index) => ({ "x-fake-job": `job-${index}`, "x-fake-tab": `tab-${index}` }));
    const pages = await Promise.all(paths.map((path, index) => fake.request(path, "GET", "", headers[index])));
    expect(paths).toHaveLength(5);
    expect(fake.getRequests().slice(-5).map((entry) => entry.relativeToOpeningMs)).toEqual([30, 30, 30, 30, 30]);
    const receipts = await Promise.all(paths.map((path, index) => {
      const lv = scenario.planPoints[index].groups[0].lv;
      return fake.request(path, "POST", parseForm(pages[index].body, lv).toString(), headers[index]);
    }));
    expect(receipts.every((receipt) => receipt.body.includes("Testanmeldung erfolgreich"))).toBe(true);
    expect(fake.getGentleness().map(({ maxConcurrentRequests }) => maxConcurrentRequests)).toEqual([1, 1, 1, 1, 1]);
  },
  async S19(fake, scenario) {
    const base = await login(fake);
    const urls = scenario.app?.jobPlanPoints?.map((id) => courses(base, id));
    expect(urls).toEqual([courses(base), courses(base)]);
    const plan = await fake.request(base);
    expect(plan.body.match(/href="DLVO\?/g)).toHaveLength(1);
    expect((await fake.request(courses(base))).status).toBe(200);
    expect(fake.getRequests().some(({ method }) => method === "POST")).toBe(false);
  },
  async S20(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const page = await fake.request(path);
    expect(page.status).toBe(200);
    expect(page.body).not.toMatch(/b3k-data|type="submit"/);
  },
  async S21(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const page = await fake.request(path);
    expect(page.body).toContain("return confirm('Testanmeldung bestätigen?')");
    expect((await submit(fake, path, page.body, "9001")).body).toContain('name="LVDEL_9001"');
  },
  async S22(fake, scenario) {
    fake.moveTo(-5000);
    const path = courses(await login(fake));
    expect((await fake.request(path)).body).toContain('value="anmelden" disabled');
    expect(scenario.app?.standbyMs).toBe(600_000);
    fake.moveTo(scenario.app!.standbyMs! - 5000);
    const page = await fake.request(path);
    expect(page.body).toContain('value="anmelden">');
    expect(fake.getRequests().at(-1)?.relativeToOpeningMs).toBe(595_007.5);
  },
  async S23(fake) {
    const path = courses(await login(fake));
    expect(initialClientTime).toBeGreaterThan(fake.opensAtMs);
    const page = await fake.request(path);
    expect(page.body).not.toContain('class="timestamp"');
    expect((await submit(fake, path, page.body, "9001")).body).toContain('name="LVDEL_9001"');
  },
  async S24(fake, scenario) {
    const path = courses(await login(fake));
    const page = await fake.request(path);
    expect(page.body).toContain('class="timestamp"><span>bis ');
    expect(page.body).not.toContain('class="timestamp"><span>ab ');
    expect(page.body).toContain('<form name="LVA_9001" method="post"');
    expect(page.body).toContain('<input type="submit" name="action" value="anmelden">');
    expect((await submit(fake, path, page.body, "9001")).body).toContain('name="LVDEL_9001"');

    const closedFake = setup(scenario);
    const closedPath = courses(await login(closedFake));
    closedFake.moveTo(1_800_000);
    const closed = await closedFake.request(closedPath);
    expect(closed.body).toContain('class="timestamp"><span>bis ');
    expect(closed.body).toContain('value="anmelden" disabled');
    expect(closedFake.getRequests().every(({ method }) => method !== "POST")).toBe(true);
  },
  async S25(fake) {
    const base = await login(fake);
    expect((await fake.request(base)).body).toContain('href="GP?SPP=900001"');
    expect((await fake.request(base + "GP?SPP=900001")).body).toContain("Prüfungsansicht");
    expect((await fake.request(courses(base))).status).toBe(200);
    expect((await fake.request("/", "HEAD")).status).toBe(200);
    expect(fake.getRequests().filter(({ method }) => method === "POST")).toEqual([]);
  },
  async S26(fake, scenario) {
    const path = courses(await login(fake));
    const marks = scenario.app?.restartRelativeMs;
    expect(marks).toEqual([-5000, 5000]);
    fake.moveTo(marks![0]);
    expect((await fake.request(path)).body).toContain('value="anmelden" disabled');
    fake.moveTo(marks![1]);
    expect((await fake.request(path)).body).toContain('value="anmelden">');
    expect(fake.getRequests().filter(({ path: target }) => target === path).map(({ relativeToOpeningMs }) => relativeToOpeningMs))
      .toEqual([-4992.5, 5030]);
    expect(fake.getRequests().every(({ method }) => method !== "POST")).toBe(true);
  },
  async S27(fake) {
    const path = courses(await login(fake));
    fake.moveTo(0);
    const page = await fake.request(path);
    expect(page.status).toBe(200);
    expect(page.body).toContain('<td class="box active"><div>Angemeldet</div></td>');
    const markup = page.body.match(/<form name="([^"]+)" method="post" action="([^"]+)">[\s\S]*?<button type="submit" name="([^"]+)" value="([^"]+)">([^<]+)<\/button>/);
    if (!markup) {
      throw new Error("S27 hat keinen aktiven Button im Anmeldeformular");
    }
    const [, formName, formAction, name, value, label] = markup;
    expect({ formName, value, label }).toEqual({ formName: "LVDEL_9001", value: "abmelden", label: "anmelden" });

    const decision = checkClick({
      kind: "GROUPS",
      snapshotId: 7,
      opensAt: null,
      alert: null,
      rowsByLv: {
        "9001": {
          lv: "9001",
          free: 24,
          // Urteil absichtlich gefälscht („allowed“); die Klicksperre urteilt auf den Fakten neu (LB-22b, deny wins).
          button: {
            verdict: "allowed", action: "register", enabled: true, label: label ?? "", path: "9001/0/button",
            facts: {
              tag: "button", attrs: [["type", "submit"], ["name", name ?? ""], ["value", value ?? ""]], text: label ?? "",
              form: [["name", formName ?? ""], ["method", "post"], ["action", formAction ?? ""]],
            },
          },
        },
      },
    }, null, { snapshotId: 7, lv: "9001", action: "register" });
    expect(decision).toEqual({ ok: false, error: { code: "invalid-state", details: "forbidden-action" } });
    expect(fake.getRequests().some(({ method }) => method === "POST")).toBe(false);
  },
  async S28(fake) {
    const path = courses(await login(fake));
    fake.moveTo(-2000);
    const page = await fake.request(path);
    expect(page.body).toContain('value="anmelden">');
    expect(fake.delays).toEqual([35_000]);
    expect(fake.getRequests().filter(({ path: target }) => target === path)).toMatchObject([{
      method: "GET", relativeToOpeningMs: -2000, queuePosition: 1, decision: "open",
      processingStartedAtMs: fake.opensAtMs + 33_000, responseAtMs: fake.opensAtMs + 33_000,
      completedAtMs: fake.opensAtMs + 33_000,
    }]);
  },
  async S29(fake) {
    const { path, page, queued } = await loadFromQueue(fake);
    expect(queued).toMatchObject([
      { foreign: true, decision: "open", placement: "seat" },
      { foreign: true, decision: "open", rejection: "no-free-seat" },
      { method: "GET", decision: "open", responseAtMs: fake.opensAtMs + 3100 },
    ]);
    expect(page.body).toContain('class="capacity_entry">0 / 1');
    expect(parseForm(page.body, "9001").get("action")).toBe("eintragen");
    const reply = await submit(fake, path, page.body, "9001");
    expect(reply.body).toContain("Testeintrag auf der Warteliste");
    expect(fake.getRequests().at(-1)).toMatchObject({ method: "POST", placement: "waitlist" });
    expect(fake.getGentleness()).toMatchObject([{ pageLoadsFirst10s: 0, maxConcurrentRequests: 1 }]);
  },
  async S30(fake) {
    const { path, page, queued } = await loadFromQueue(fake);
    expect(queued).toMatchObject([
      { foreign: true, decision: "locked", rejection: "locked" },
      { foreign: true, decision: "locked", rejection: "locked" },
      { method: "GET", decision: "locked", responseAtMs: fake.opensAtMs + 3100 },
    ]);
    expect(page.body).toContain('value="anmelden" disabled');
    const reload = await fake.request(path);
    expect(reload.body).toContain('value="anmelden">');
    expect((await submit(fake, path, reload.body, "9001")).body).toContain("Testanmeldung erfolgreich");
    expect(fake.getRequests().at(-1)).toMatchObject({ method: "POST", placement: "seat" });
    expect(fake.getGentleness()).toMatchObject([{ pageLoadsFirst10s: 1, maxConcurrentRequests: 1 }]);
  },
  async S31(fake) {
    const path = courses(await login(fake));
    const page = await fake.request(path);
    expect(page.body).toContain('<td class="action"><a href="DLVO?SPP=900001&amp;LV=9001">anmelden</a></td>');
    expect(page.body).not.toContain('name="LVA_9001"');
    expect(page.body).not.toContain('type="submit"');

    const linkPath = `${path}&LV=9001`;
    const confirmation = await fake.request(linkPath);
    expect(parseForm(confirmation.body, "9001").get("action")).toBe("anmelden");
    expect(fake.getRequests().filter(({ method, path: target }) => method === "GET" && target === linkPath)).toHaveLength(1);
    expect(fake.getRequests().filter(({ method }) => method === "POST")).toHaveLength(0);
  },
} satisfies Record<string, ScenarioCheck>;

test.each(Object.entries(checks))("%s Serververhalten und Sanftheit", async (id, check) => {
  const scenario = loadScenario(id);
  const fake = setup(scenario);
  await check(fake, scenario);
  const report = fake.getGentleness();
  expect(report.length).toBeGreaterThan(0);
  expect(report.filter((job) => !job.passed)).toEqual([]);
  expect(fake.getRequests().filter(({ rejection }) =>
    rejection === "no-form" || rejection === "stale-form" || rejection === "missing-fields" || rejection === "invalid-form",
  )).toEqual([]);
});

test("alle Szenariodateien sind durch Servertests abgedeckt", () => {
  const files = readdirSync(new URL("../../fakelpis/scenarios/", import.meta.url)).filter((file) => /^S\d\d\.json$/.test(file));
  expect(files.sort()).toEqual(Object.keys(checks).sort().map((id) => `${id}.json`));
  expect(files).toHaveLength(31);
});
