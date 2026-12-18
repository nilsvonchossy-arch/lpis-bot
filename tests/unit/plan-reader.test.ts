import { readFileSync } from "node:fs";
import type { BrowserContext } from "@playwright/test";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { studyPlanPage } from "../../fakelpis/pages.js";
import { createElectronPlanReader } from "../../src/adapters/electron-plan-reader.js";
import type { JobWindowFactory } from "../../src/adapters/electron-page-adapter.js";
import { createPlaywrightPlanReader } from "../../src/adapters/playwright-plan-reader.js";
import { engineConfig } from "../../src/core/config.js";
import { courseReader } from "../../src/core/lpis/course-page.js";
import type { InspectNode } from "../../src/core/lpis/exploration-projection.js";
import { parseStudyPlanPage } from "../../src/core/lpis/study-plan-page.js";
import type { PlanReader, Result } from "../../src/core/ports.js";
import { canLoadCourseRequest, lpisOrigin } from "../../src/main/login-policy.js";
import { planLimits } from "../../src/shared/app-bridge.js";
import { FakeCdp } from "../gemeinsam/fake-cdp.js";
import { fakeContents } from "../gemeinsam/fake-electron.js";
import { login, setup, testScenario } from "../gemeinsam/fake-lpis-http.js";
import { elements, parseHtml } from "../gemeinsam/html-tree.js";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/lpis/synthetisch/${name}.html`, import.meta.url), "utf8");
const plan = fixture("studienplan");
const course = fixture("lv-offen");
const root = lpisOrigin + "/kdcs/demo/session/";
const href = "DLVO?SPP=900001";
const local = "http://127.0.0.1:1234";
const error = (details: string) => ({ ok: false, error: { code: "invalid-state", details } });
afterEach(() => vi.useRealTimers());

interface Reply { body?: string; status?: number; redirect?: string }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type ReplyFor = (url: string) => Reply | Promise<Reply>;

/** Keine Netzverbindung. Nur ein explizit fortgesetzter Request erreicht den simulierten Server.
 * Die Antwort bleibt bis zum Ersetzen des Dokuments angehalten. */
function harness(replyFor: ReplyFor = (url) => ({ body: url.endsWith("/") ? plan : course })) {
  const tabs: ReturnType<typeof fakeContents>[] = [];
  const requests: { method: string; url: string }[] = [];
  const documents: InspectNode[] = [];
  const open = () => {
    const fake = new FakeCdp({}, "about:blank");
    const entry = fakeContents(fake);
    tabs.push(entry);
    let response: Reply | undefined;
    let request = { url: "", method: "GET" };
    let id = 0;
    const event = () => ({ requestId: String(id), frameId: "f", resourceType: "Document", request });
    const pause = (url: string) => {
      request = { url, method: "GET" };
      id++;
      response = undefined;
      fake.emit("Fetch.requestPaused", event());
    };
    const loaded = deferred<unknown>();
    fake.behave["Page.navigate"] = ({ url }) => {
      expect(fake.calls).toContain("Fetch.enable");
      pause(String(url));
      return loaded.promise;
    };
    fake.behave["Fetch.continueRequest"] = async () => {
      if (response?.redirect) return pause(new URL(response.redirect, request.url).href);
      requests.push(request);
      response = await replyFor(request.url);
      fake.emit("Fetch.requestPaused", {
        ...event(), responseStatusCode: response.status ?? (response.redirect ? 302 : 200),
        responseHeaders: response.redirect ? [{ name: "Location", value: response.redirect }] : [],
      });
    };
    fake.behave["Fetch.getResponseBody"] = () => ({
      body: Buffer.from(response?.body ?? "").toString("base64"), base64Encoded: true,
    });
    fake.behave["Fetch.fulfillRequest"] = ({ body }) => {
      expect(Buffer.from(String(body), "base64").toString()).toBe("<!doctype html>");
      loaded.resolve(fake.standard("Page.navigate", { url: request.url }));
    };
    fake.behave["Runtime.evaluate"] = ({ expression }) => {
      const template = {
        content: parseHtml(""),
        set innerHTML(html: string) {
          this.content = parseHtml(html);
          documents.push(this.content);
        },
      };
      const document = { createElement: (name: string) => {
        expect(name).toBe("template");
        return template;
      } };
      return { result: { value: Function("document", `return (${expression});`)(document) } };
    };
    return entry;
  };
  const create: JobWindowFactory = (options) => {
    expect(options).toMatchObject({ show: false, webPreferences: {
      partition: "persist:wu", contextIsolation: true, sandbox: true, nodeIntegration: false,
    } });
    const entry = open();
    return { webContents: entry.contents, destroy: entry.destroy, isDestroyed: entry.contents.isDestroyed };
  };
  const context = {
    newPage: async () => {
      const entry = open();
      return { close: entry.destroy, fake: entry.fake };
    },
    newCDPSession: async ({ fake }: { fake: FakeCdp }) => {
      const transport = fake.transport();
      const off = new Map<unknown, () => void>();
      return {
        send: transport.send,
        on: (name: string, handler: (data: unknown) => void) => off.set(handler, transport.on(name, handler)),
        off: (_name: string, handler: unknown) => off.get(handler)?.(),
      };
    },
  } as unknown as BrowserContext;
  return { tabs, requests, documents, context, create, reader: createElectronPlanReader(root, create) };
}

describe("PlanReader D-362", () => {
  test("nur Leseknoten im Port und zur Laufzeit, keine Formulardaten, Klicks oder POSTs", async () => {
    const { reader, tabs, documents, requests } = harness();
    expectTypeOf<keyof PlanReader>().toEqualTypeOf<"readPlan" | "readCourse">();
    expectTypeOf(reader.readCourse).returns.toEqualTypeOf<Promise<Result<InspectNode>>>();
    const result = await reader.readPlan();
    expect(result.ok && parseStudyPlanPage(result.value)).toMatchObject({ ok: true, value: { study: "Teststudium" } });
    const page = await reader.readCourse(href);
    expect(page.ok && courseReader().readPlanGroups(page.value)).toMatchObject({ ok: true, value: { groups: [{ lv: "9001" }, { lv: "9002" }] } });
    if (!page.ok) throw new Error("LV fehlt");
    for (const el of elements(page.value)) {
      expect(el).not.toHaveProperty("click");
      expect(el.hasAttribute("value")).toBe(false);
    }
    expect(documents.flatMap((doc) => [...elements(doc)]).some((el) => el.clicked)).toBe(false);
    expect(requests).toEqual([root, root + href].map((url) => ({ method: "GET", url })));
    for (const { contents, dbg, loads, fake } of tabs) {
      expect(fake.clicks).toBe(0);
      expect(contents.isDestroyed()).toBe(true);
      expect(dbg.listenerCount).toBe(0);
      expect(loads).toEqual(["about:blank"]);
    }
    expect(requests.every(({ url, method }) => canLoadCourseRequest(url, method, "mainFrame"))).toBe(true);
  });

  test("Übungs-LPIS im HTTP-Speicherstream, nach Sessionwechsel kein Folge-GET zum Login", async () => {
    const point = testScenario.planPoints[0];
    const server = setup({ ...testScenario, planPoints: [point, { ...point, sppId: "900002", groups: [] }] });
    const path = await login(server);
    const { context, requests } = harness(async (url) => {
      const reply = await server.request(url.slice(local.length));
      return { ...reply, redirect: reply.headers.location };
    });
    const reader = createPlaywrightPlanReader(local + path, context);
    expect((await reader.readPlan()).ok).toBe(true);
    expect((await reader.readCourse(href)).ok).toBe(true);
    await login(server);
    expect(await reader.readCourse("DLVO?SPP=900002")).toEqual(error("plan-login"));
    expect(requests).toHaveLength(3);
    expect(server.getRequests().every(({ method }) => method === "GET")).toBe(true);
  });

  test("nur bestätigte Wurzel, für das Übungs-LPIS nur 127.0.0.1", async () => {
    const { tabs, create, context } = harness();
    for (const bad of [null, "", root + "#", root + "?", root + "?code=1", root + href,
      root + "../session/", lpisOrigin + "/kdcs/demo/logout/", local + "/kdcs/fake/session/"]) {
      expect(await createElectronPlanReader(bad, create).readPlan()).toEqual(error("session-root-failed"));
    }
    for (const bad of [root, "http://localhost/kdcs/fake/session/", "http://127.0.0.1.example/kdcs/fake/session/"]) {
      expect(await createPlaywrightPlanReader(bad, context).readPlan()).toEqual(error("session-root-failed"));
    }
    expect(tabs).toHaveLength(0);
  });

  test("nur relative DLVO-Links aus diesem Plan, jede Ansicht einmal", async () => {
    const { reader, requests } = harness();
    expect(await reader.readCourse(href)).toEqual(error("plan-target"));
    expect((await reader.readPlan()).ok).toBe(true);
    expect(await reader.readPlan()).toEqual(error("plan-target"));
    for (const bad of [root + href, "//example.invalid/" + href, "/" + href, "../" + href, "GP?SPP=900001",
      "DLVO?SPP=123", href + "&LV=9001", href + ";WLDEL=2", href + "#", href + "\n"]) {
      expect(await reader.readCourse(bad)).toEqual(error("plan-target"));
    }
    expect((await reader.readCourse(href)).ok).toBe(true);
    expect(await reader.readCourse(href)).toEqual(error("plan-target"));
    expect(requests).toHaveLength(2);
  });

  test.each(["https://example.invalid/", root + "../neu/", lpisOrigin + "/kdcs/demo/neu/",
    root + "WLDEL", root + href, root + "?code=1", root + "#", "//example.invalid/"])(
    "Umleitung gesperrt vor dem Folge-GET %s", async (redirect) => {
      const { reader, requests } = harness(() => ({ redirect }));
      expect(await reader.readPlan()).toEqual(error("plan-redirect"));
      expect(requests).toHaveLength(1);
    },
  );

  test("einmalige Weiterleitung auf dieselbe Ansicht derselben Session", async () => {
    const original = href + ";ASPP=12";
    const canonical = root + "DLVO?ASPP=12&SPP=900001";
    const { reader, requests } = harness((url) => url === root ? { body: plan.replace(href, original) }
      : url === canonical ? { body: course } : { redirect: canonical });
    expect((await reader.readPlan()).ok).toBe(true);
    expect((await reader.readCourse(original)).ok).toBe(true);
    expect(requests.map(({ url }) => url)).toEqual([root, root + original, canonical]);
  });

  test.each([
    ["<h1>Ihre Sitzung ist abgelaufen</h1>", "plan-logout"],
    ['<form><input type="email"><input type="password"></form>', "plan-login"],
    ["<p>?</p>", "layout-unknown"],
  ])("L5 bei Sitzungswechsel oder unbekannter Antwort %s", async (body, details) => {
    const { reader, requests } = harness((url) => ({ body: url === root ? plan : body }));
    expect((await reader.readPlan()).ok).toBe(true);
    expect(await reader.readCourse(href)).toEqual(error(details));
    expect(await reader.readCourse("DLVO?SPP=900002")).toEqual(error("plan-stopped"));
    expect(requests).toHaveLength(2);
  });

  test("seriell, Abbruch beendet das Fenster und verwirft die späte Antwort", async () => {
    vi.useFakeTimers();
    const delayed = deferred<Reply>();
    const { reader, tabs, requests } = harness(() => delayed.promise);
    const controller = new AbortController();
    expect(await reader.readPlan(AbortSignal.abort())).toEqual(error("plan-aborted"));
    expect(tabs).toHaveLength(0);
    const pending = reader.readPlan(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    expect(await reader.readPlan()).toMatchObject({ ok: false, error: { code: "busy" } });
    expect(await harness().reader.readPlan()).toMatchObject({ ok: false, error: { code: "busy" } });
    controller.abort();
    expect(await pending).toEqual(error("plan-aborted"));
    delayed.resolve({ body: plan });
    expect(tabs[0].contents.isDestroyed()).toBe(true);
    expect(tabs[0].dbg.listenerCount).toBe(0);
    expect(tabs[0].fake.calls).not.toContain("Runtime.evaluate");
  });

  test("ein angehaltener Formular-POST wird nie freigegeben", async () => {
    const { reader, tabs, requests } = harness();
    const pending = reader.readPlan();
    const { fake } = tabs[0];
    fake.behave["Page.navigate"] = () => {
      fake.emit("Fetch.requestPaused", {
        requestId: "1", frameId: "f", resourceType: "Document", request: { url: root, method: "POST" },
      });
      return new Promise(() => undefined);
    };
    expect(await pending).toEqual(error("plan-request"));
    expect(requests).toEqual([]);
    expect(fake.calls).not.toContain("Fetch.continueRequest");
  });

  test("Netzsperre wird ohne Ausweichweg und ohne Adresse gemeldet", async () => {
    const { reader, tabs, requests } = harness();
    const pending = reader.readPlan();
    tabs[0].fake.behave["Page.navigate"] = () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT " + root });
    expect(await pending).toEqual(error("plan-filter"));
    expect(requests).toEqual([]);
    expect(tabs).toHaveLength(1);
  });

  test("eine zweite Umleitung wird vor dem dritten GET gestoppt", async () => {
    const { reader, requests } = harness(() => ({ redirect: root }));
    expect(await reader.readPlan()).toEqual(error("plan-redirect"));
    expect(requests).toHaveLength(2);
  });

  test("Zeitlimit umfasst auch die hängende Antwort", async () => {
    vi.useFakeTimers();
    const { reader, tabs } = harness(() => new Promise<Reply>(() => undefined));
    const pending = reader.readPlan();
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000);
    expect(await pending).toEqual({ ok: false, error: { code: "timeout", details: "plan-timeout" } });
    expect(tabs[0].contents.isDestroyed()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("höchstens Planpunkte + 1 GET einschließlich Weiterleitung", { timeout: 30_000 }, async () => {
    const points = Array.from({ length: planLimits.planPoints }, (_, i) => ({ sppId: String(i + 1), type: "PI", name: "Test", groups: [] }));
    const body = studyPlanPage(points, "demo");
    let first = true;
    const { reader, requests } = harness((url) => {
      if (first) {
        first = false;
        return { redirect: root };
      }
      return { body: url === root ? body : '<table class="b3k-data"><tbody></tbody></table>' };
    });
    expect((await reader.readPlan()).ok).toBe(true);
    for (const { sppId } of points.slice(0, -1)) expect((await reader.readCourse("DLVO?SPP=" + sppId)).ok).toBe(true);
    expect(await reader.readCourse("DLVO?SPP=" + points.length)).toEqual(error("plan-limit"));
    expect(requests).toHaveLength(planLimits.planPoints + 1);
  });
});
