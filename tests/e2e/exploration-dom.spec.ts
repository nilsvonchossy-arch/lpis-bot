import { readFileSync } from "node:fs";
import { chromium, expect, test, type Browser } from "./riegel.js";
import { inspectionWithObservationsScript, type InspectionWithObservations } from "../../src/core/lpis/exploration-dom.js";
import type { Inspection } from "../../src/core/lpis/exploration-projection.js";
import { structureScript, type CollectedPage } from "../../src/core/lpis/exploration-structure.js";
import { emptyExport, parseExport, parseStructure, schemaWords } from "../../src/shared/exploration-schema.js";

// D-024: In-Page-Hülle im echten Chromium (Playwright 1.65.1) gegen synthetische Fixtures, ohne jsdom.
const fixtures = ["studienplan", "lv-offen", "lv-gebucht", "lv-gesperrt"] as const;
const read = (name: string) =>
  readFileSync(new URL(`../fixtures/lpis/synthetisch/${name}.html`, import.meta.url), "utf8");

// Feindliches Zusatz-Markup: Würde irgendetwas davon aktiv, schlüge die Prüfung an.
const hostile = `
  <img src="https://example.invalid/x.png" onerror="window.__fired = (window.__fired || 0) + 1">
  <input autofocus onfocus="window.__fired = (window.__fired || 0) + 1">
  <form name="WLDEL_9001" method="post" action="https://example.invalid/del" class="b3k_alert_content">
    <input type="submit" name="LVDEL_9001" value="abmelden">
  </form>
  <script>window.__fired = (window.__fired || 0) + 1; document.forms[0]?.submit();</script>
  <meta http-equiv="refresh" content="0;url=https://example.invalid/">
  <iframe src="https://example.invalid/frame"></iframe>
  <video><source src="https://example.invalid/v.mp4"></video>`;

let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch();
});
test.afterAll(async () => {
  await browser?.close();
});

async function inspectInApp<T = Inspection>(html: string, script = inspectionWithObservationsScript(html)) {
  const page = await browser.newPage();
  const appUrl = "https://platzhirsch-app.invalid/";
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url() !== appUrl) {
      requests.push(request.url());
    }
  });
  await page.route("**/*", (route) => route.request().url() === appUrl
    ? route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'"><title>App</title></head><body></body></html>`,
    })
    : route.abort());
  await page.addInitScript(() => {
    const events: string[] = [];
    Reflect.set(window, "__events", events);
    for (const type of ["submit", "click", "focus", "beforeunload"]) {
      window.addEventListener(type, (event) => {
        events.push(type);
        event.preventDefault();
      }, true);
    }
    const wrap = (target: object, name: string) => {
      const original: unknown = Reflect.get(target, name);
      Reflect.set(target, name, function (this: unknown, ...args: unknown[]) {
        events.push(name);
        return typeof original === "function" ? original.apply(this, args) : undefined;
      });
    };
    wrap(HTMLFormElement.prototype, "submit");
    wrap(HTMLFormElement.prototype, "requestSubmit");
    wrap(HTMLElement.prototype, "click");
    wrap(HTMLElement.prototype, "focus");
  });
  await page.goto(appUrl);
  const urlBefore = page.url();
  const result = await page.evaluate(script) as T;
  await page.waitForTimeout(300);
  const observed = await page.evaluate(() => ({
    events: Reflect.get(window, "__events") as string[],
    fired: Reflect.get(window, "__fired") ?? null,
    forms: document.forms.length,
    body: document.body.innerHTML,
    title: document.title,
  }));
  const urlAfter = page.url();
  await page.close();
  return { result, observed, requests, urlBefore, urlAfter };
}

for (const name of fixtures) {
  test(`Fixture ${name}: kein Submit, kein Klick, kein Netz, keine Navigation`, async () => {
    const { result, observed, requests, urlBefore, urlAfter } = await inspectInApp(read(name) + hostile);
    // Gegenprobe: Die Instrumentierung war aktiv und hätte Ereignisse erfasst.
    expect(observed.events).toBeInstanceOf(Array);
    expect(observed).toEqual({ events: [], fired: null, forms: 0, body: "", title: "App" });
    expect(requests).toEqual([]);
    expect(urlAfter).toBe(urlBefore);
    expect(result.html).not.toBeNull();
    expect(result.html).not.toMatch(/window\.__fired|example\.invalid|DEMO-SEED|Test-LV|Lehrteam/);
    expect(result.html).toContain("default-src 'none'; form-action 'none'; base-uri 'none'");
    expect(result.html).toContain('<img src="⟨');
    expect(result.html).toContain('onerror="⟨');
    expect(result.html).toContain('<iframe src="⟨');
    expect(result.html).toContain('<script>⟨');
    expect(result.html).toMatch(/<form name="(?:WLDEL_&lt;lv\d+:4d&gt;|⟨[^⟩]+⟩)" method="[^"]+" action="⟨[^"]+" class="b3k_alert_content">/);
  });
}

test("Studienplan: Erkennung und Ansichtslinks im echten DOM", async () => {
  const { result } = await inspectInApp(read("studienplan"));
  expect(result.studyPlan).toBe(true);
  expect(result.links).toContainEqual({ page: "course", href: "DLVO?SPP=900001" });
  expect(result.links).toContainEqual({ page: "course", href: "DLVO?SPP=900002" });
  expect(result.links).toContainEqual({ page: "exam", href: "GP?SPP=900002" });
  expect(result.html?.match(/<tr>/g)).toHaveLength(2);
  expect(result.html?.match(/<td[ >]/g)).toHaveLength(8);
  expect(result.html).toContain('style="padding-left: 0px;"');
  expect(result.html).toContain('style="padding-left: 16px;"');
  expect(result.html).toContain('href="DLVO?SPP=&lt;spp1:6d&gt;"');
  expect(result.html).toContain('href="GP?SPP=&lt;spp2:6d&gt;"');
  expect(result.html).not.toContain("<span>1</span> / <span>3</span>");
  expect(result.html).toContain('id="S&lt;spp1:6d&gt;"');
  expect(result.html).not.toMatch(/900001|900002/);
});

test("Offene LV: Formularstruktur bleibt, Seed und Freitext verschwinden", async () => {
  const { result } = await inspectInApp(read("lv-offen"));
  expect(result.studyPlan).toBe(false);
  expect(result.links).toEqual([]);
  expect(result.html).toMatch(/<form name="other_&lt;lv\d+:4d&gt;"/);
  expect(result.html).toContain('<input type="hidden" name="seed" value="⟨');
  expect(result.html).toContain('<input type="submit" value="eintragen">');
  expect(result.html).toContain('<div class="capacity_entry">19 / 25</div>');
  expect(result.html).toContain('method="post" action="DLVO?SPP=&lt;spp1:6d&gt;"');
  expect(result.html).toContain('href="DLVO?SPP=&lt;spp1:6d&gt;&amp;LV=&lt;lv1:4d&gt;"');
  expect(result.html).toContain('<span>bis 10.12.2026 12:00</span>');
  expect(result.html).not.toMatch(/DEMO-SEED|DEMO-WERT|Lehrteam|900001|9001|9002/);
});

test("Gesperrte und gebuchte LVs erhalten Buttonzustand und Formularmerkmale", async () => {
  const { result: closed } = await inspectInApp(read("lv-gesperrt"));
  expect(closed.html).toContain('<form name="LVA_&lt;lv1:4d&gt;" method="post" action="DLVO?SPP=&lt;spp1:6d&gt;">');
  expect(closed.html).toContain('<input type="submit" value="anmelden" disabled="">');
  expect(closed.html).toContain('<div class="capacity_entry">25 / 25</div>');
  expect(closed.html).toContain('<span>ab 03.12.2026 16:30</span>');
  const { result: booked } = await inspectInApp(read("lv-gebucht"));
  expect(booked.html).toContain('<td class="box active">');
  expect(booked.html).toMatch(/<form name="WLDEL_&lt;lv\d+:4d&gt;" method="post" action="DLVO\?SPP=&lt;spp1:6d&gt;">/);
  expect(booked.html).toContain('<input type="submit" value="austragen">');
});

test("Synthetische Prüfung erhält GP-Pfadmuster und Anordnung der Zellen ohne Notenwerte", async () => {
  const input = '<form action="GP?SPP=900002&amp;LV=9002" method="get"><input type="text" value="h12345678"></form>' +
    '<table class="b3k-data"><tr><th>Plätze</th><th>Note</th></tr><tr><td>7 / 9</td><td>2</td></tr></table>';
  const { result, observed, requests, urlBefore, urlAfter } = await inspectInApp(input);
  expect(result.html).toContain('<form action="GP?SPP=&lt;spp1:6d&gt;&amp;LV=&lt;lv1:4d&gt;" method="get">');
  expect(result.html).toContain("<tr><th>Plätze</th><th>Note</th></tr>");
  expect(result.html?.match(/<td>/g)).toHaveLength(2);
  expect(result.html).not.toMatch(/h12345678|7 \/ 9|>2</);
  expect(observed.events).toEqual([]);
  expect(requests).toEqual([]);
  expect(urlAfter).toBe(urlBefore);
});

test("Gegenprobe: die Instrumentierung erkennt Klick, Submit und Netzanfragen", async () => {
  const misbehaving = `(() => {
    const form = document.createElement("form");
    form.action = "https://example.invalid/post";
    const button = document.createElement("button");
    form.append(button);
    document.body.append(form);
    button.click();
    form.requestSubmit();
    new Image().src = "https://example.invalid/pixel.png";
    return { html: null, studyPlan: false, links: [] };
  })()`;
  const { observed, requests } = await inspectInApp("", misbehaving);
  expect(observed.events).toEqual(expect.arrayContaining(["click", "submit", "requestSubmit"]));
  expect(requests.length).toBeGreaterThan(0);
});

test("Aktionszellen erfassen nur Token in passivem Text und passiven spans", async () => {
  const input = `<table><tr><td class="action">Abmeldung bis MARKER
    <span>austragen</span><span onclick="alert(1)">WLDEL</span><span role="button">WLDEL</span>
    <button><span>WLDEL</span></button><a href="/WLDEL">WLDEL</a></td><td class="action"><span>Neutral</span></td></tr></table>`;
  const { result, observed, requests, urlBefore, urlAfter } = await inspectInApp(input);
  expect((result as InspectionWithObservations).actionCells).toEqual([
    [{ element: "text", token: "abmeld" }, { element: "span", token: "austrag" }], [],
  ]);
  expect(result.html).not.toContain("MARKER");
  expect(observed.events).toEqual([]);
  expect(requests).toEqual([]);
  expect(urlBefore).toBe(urlAfter);
});

// LB-33 T6 (D-093): der Struktur-Collector im echten Chromium-Parser, mit derselben Instrumentierung.
const words = schemaWords();
// T2 (D-105): Zahlen nur als Ganzzahl mit höchstens 3 Stellen.
const foreignWords = (value: unknown): string[] => typeof value === "string" ? (words.has(value) ? [] : [value])
  : typeof value === "number" ? (Number.isInteger(value) && value >= 0 && value <= 999 ? [] : [String(value)])
  : Array.isArray(value) ? value.flatMap(foreignWords)
  : typeof value === "object" && value !== null
    ? Object.entries(value).flatMap(([key, item]) => [...(words.has(key) ? [] : [key]), ...foreignWords(item)])
    : [];

for (const name of fixtures) {
  test(`Struktur ${name}: nur Schema-Vokabular, kein Submit, kein Klick, kein Netz, keine Navigation`, async () => {
    const html = read(name) + hostile;
    const { result, observed, requests, urlBefore, urlAfter } = await inspectInApp<CollectedPage>(html, structureScript(html));
    expect(observed).toEqual({ events: [], fired: null, forms: 0, body: "", title: "App" });
    expect(requests).toEqual([]);
    expect(urlAfter).toBe(urlBefore);
    const page = name === "studienplan" ? "plan" : "course";
    const parsed = parseStructure({ ...result.structure, page, alerts: [], alertsTruncated: false });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parseExport({ ...emptyExport, structures: [parsed.value] }).ok).toBe(true);
    expect(foreignWords(parsed.value)).toEqual([]);
    expect(JSON.stringify(parsed.value)).not.toMatch(/window\.__fired|example\.invalid|DEMO-SEED|Test-LV|Lehrteam|9001|9002|900001|WS 2026/);
    expect(parsed.value).toMatchObject({ metaRefresh: true, counts: { scripts: 1, iframes: 1 } });
    expect(parsed.value.outsideForms).toContainEqual(expect.objectContaining({ placement: "outside", prefix: { source: "name", class: "WLDEL" } }));
    expect(result.navigation.studyPlan).toBe(name === "studienplan");
    if (name === "lv-offen") {
      expect(parsed.value.detected).toBe("course");
      expect(parsed.value.rows.map((row) => row.forms[0]?.prefix.class ?? "none")).toEqual(["none", "WLADD"]);
      expect(parsed.value.rows[0]).toMatchObject({ linkAction: true, timestamp: { format: "bis-exact" } });
      expect(parsed.value.rows[1].submits[0]).toMatchObject({ tag: "input", type: "submit", label: "eintragen" });
    }
  });
}

