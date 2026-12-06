import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build, createServer, type ViteDevServer } from "vite";
import type { AppSnapshot, JobView } from "../../src/shared/app-bridge.js";
import { createDemoBridge } from "../../src/renderer/demo-bridge.js";
import { chromium, expect, test, type Browser, type Page } from "./riegel.js";

/**
 * UI-4: Oberfläche im echten Chromium.
 * - Echter Einstieg (`index.html` + `main.tsx`, gebaut wie in der App, mit der CSP aus index.html) gegen eine
 *   nachgebildete `window.platzhirsch` (gleiche Form wie der Preload): Befehle werden aufgezeichnet, Ereignisse vom Test
 *   gesendet. So ist der Weg über die echte Bridge-Schnittstelle belegt, ohne Electron (P-008) und ohne Host (D-069).
 * - Klickdummy (`app/entwurf.html`, Vite-Dev-Server) für den Demo-Trockenlauf und den break-ui-Modus.
 * Server nur auf 127.0.0.1, Netzriegel für alles andere (P-001). Nur Demo-Daten (P-003).
 */
test.setTimeout(60_000);

let browser: Browser;
let outDir: string;
let staticServer: Server;
let staticBase: string;
let dev: ViteDevServer;
let devBase: string;
let snapshot: AppSnapshot;

const mime: Readonly<Record<string, string>> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

test.beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), "ui4-"));
  await build({
    configFile: false, root: resolve("src/renderer"), base: "./", plugins: [react()], logLevel: "error",
    build: { outDir, emptyOutDir: true, modulePreload: { polyfill: false } },
  });
  staticServer = createHttpServer((request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname)).replace(/^([/\\])+/, "");
    const file = join(outDir, path === "" ? "index.html" : path);
    if (!file.startsWith(outDir)) {
      response.writeHead(403).end();
      return;
    }
    readFile(file).then((body) => {
      response.writeHead(200, { "content-type": mime[extname(file)] ?? "application/octet-stream" }).end(body);
    }, () => response.writeHead(404).end());
  });
  await new Promise<void>((done) => staticServer.listen(0, "127.0.0.1", done));
  const address = staticServer.address();
  staticBase = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/`;

  dev = await createServer({
    configFile: false, root: resolve("src/renderer"), plugins: [react()], logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
  });
  await dev.listen();
  const devAddress = dev.httpServer?.address();
  devBase = `http://127.0.0.1:${typeof devAddress === "object" && devAddress ? devAddress.port : 0}/app/entwurf.html`;

  const reply = await createDemoBridge().invoke("app.snapshot", {});
  if (!reply.ok) throw new Error("Demo-Snapshot fehlt");
  snapshot = reply.value;
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
  await dev?.close();
  await new Promise((done) => staticServer?.close(done));
  rmSync(outDir, { recursive: true, force: true });
});

interface FakeOptions {
  readonly snapshot: AppSnapshot | null;
  /** `reject`: invoke wirft (kein IPC-Handler, Host nicht angeschlossen). */
  readonly mode: "ok" | "reject" | "none";
  readonly plan?: AppSnapshot["plan"];
  /** UI-3-ANSCHLUSS (GP24 G2): wie der Preload der App (`hostConfirmsDelete: true`); `deleteReply` = Antwort des Hosts. */
  readonly hostConfirmsDelete?: true;
  readonly deleteReply?: unknown;
  /** D-250 F5: Antwort des Hosts auf job.arm, wenn der native Dialog des Hauptprozesses abgebrochen wurde. */
  readonly armReply?: unknown;
}

/** Nachbildung des Preloads: `window.platzhirsch` mit `invoke`/`subscribe`; Aufrufe in `window.__fake.calls`. */
function installFake(options: FakeOptions): void {
  if (options.mode === "none") return;
  const listeners = new Set<(event: unknown) => void>();
  const calls: { type: string; payload: unknown }[] = [];
  const state = options.snapshot;
  const findJob = (id: unknown) => state?.jobs.find((job) => job.id === id);
  (window as unknown as { __fake: unknown }).__fake = { calls, emit: (event: unknown) => listeners.forEach((listener) => listener(event)) };
  (window as unknown as { platzhirsch: unknown }).platzhirsch = {
    invoke: async (type: string, payload: { id?: string; draft?: { sppId: string; groups: string[]; waitlist: string } }) => {
      calls.push({ type, payload });
      if (options.mode === "reject") throw new Error("No handler registered for 'platzhirsch:invoke'");
      if (type === "app.snapshot") return { ok: true, value: state };
      if (type === "plan.load") return { ok: true, value: options.plan };
      if (type === "alarm.acknowledge" || type === "alarm.test") return { ok: true, value: {} };
      if (type === "app.openLogFolder") return { ok: false, error: { code: "unavailable" } };
      if (type === "job.delete" && options.deleteReply !== undefined) return options.deleteReply;
      if (type === "job.arm" && options.armReply !== undefined) return options.armReply;
      if (type === "job.create" && payload.draft) {
        return { ok: true, value: { ...state?.jobs[0], id: "neu-1", sppId: payload.draft.sppId, groups: payload.draft.groups, phase: "READY" } };
      }
      const job = findJob(payload.id);
      return job ? { ok: true, value: job } : { ok: false, error: { code: "unknown-job", id: String(payload.id) } };
    },
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ...(options.hostConfirmsDelete ? { hostConfirmsDelete: true } : {}),
  };
}

/** UI-5b: Nachbildung von `AudioContext`; gespielte Frequenzen und Stopps in `window.__audio`. */
function installFakeAudio(): void {
  const audio = { started: [] as number[], stopped: 0 };
  (window as unknown as { __audio: unknown }).__audio = audio;
  class FakeAudioContext {
    currentTime = 0;
    state = "running";
    destination = {};
    resume() { return Promise.resolve(); }
    createOscillator() {
      const oscillator = {
        type: "", frequency: { value: 0 }, onended: null, connect: () => undefined,
        start: () => audio.started.push(oscillator.frequency.value),
        stop: (at?: number) => { if (at === undefined) audio.stopped++; },
      };
      return oscillator;
    }
    createGain() {
      return { gain: { value: 0, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined }, connect: () => undefined };
    }
  }
  (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
}

interface Opened {
  readonly page: Page;
  readonly problems: string[];
}

async function openApp(options: FakeOptions, viewport = { width: 1280, height: 800 }): Promise<Opened> {
  const context = await browser.newContext({ viewport, locale: "de-AT", timezoneId: "Europe/Vienna" });
  await context.addInitScript(installFake, options);
  await context.addInitScript(installFakeAudio);
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || /Content Security Policy/i.test(message.text())) problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.goto(staticBase);
  // Bereit, wenn die App ihren Zustand hat (dann ist auch `subscribe` schon gerufen) oder der Startbildschirm steht.
  await page.locator(".app, h1").first().waitFor();
  return { page, problems };
}

const audio = (page: Page) => page.evaluate(() => (window as unknown as { __audio: { started: number[]; stopped: number } }).__audio);
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fake: { calls: { type: string; payload: unknown }[] } }).__fake.calls);
const emit = (page: Page, event: unknown) => page.evaluate((value) => (window as unknown as { __fake: { emit: (event: unknown) => void } }).__fake.emit(value), event);
const card = (page: Page, title: string) => page.locator("article.card").filter({ has: page.getByRole("heading", { name: title }) });
const jobById = (id: string): JobView => {
  const found = snapshot.jobs.find((job) => job.id === id);
  if (!found) throw new Error(id);
  return found;
};

test("echter Einstieg mit window.platzhirsch: Übersicht ohne Entwurfskennzeichen, keine CSP-Verstöße, keine Seitenfehler", async () => {
  const { page, problems } = await openApp({ snapshot, mode: "ok" });
  await expect(page.getByRole("heading", { name: "Aufträge" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Hauptnavigation" })).toBeVisible();
  await expect(page.getByText("Demo-Daten", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/Studienplan: 4 Planpunkte/)).toBeVisible();
  expect((await calls(page)).map((call) => call.type)).toEqual(["app.snapshot"]);
  // Die CSP aus index.html gilt (meta), und die App kommt ohne Lockerung aus.
  expect(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content")).toContain("default-src 'none'");
  expect(problems).toEqual([]);
  await page.context().close();
});

test("ohne Host: abgelehnter Startzustand oder fehlende Bridge → Startbildschirm wie bisher (electron-smoke)", async () => {
  for (const mode of ["reject", "none"] as const) {
    const { page, problems } = await openApp({ snapshot: null, mode });
    await expect(page.getByRole("heading", { name: "Hallo, Platzhirsch!" })).toBeVisible();
    await expect(page.locator(".app")).toHaveCount(0);
    expect(problems).toEqual([]);
    await page.context().close();
  }
});

test("Scharf schalten geht über job.arm; ein job.changed-Ereignis aktualisiert die Karte", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  const ready = card(page, "Demo-Kurs F · bereit");
  await ready.getByRole("button", { name: "Scharf schalten" }).click();
  expect(await calls(page)).toContainEqual({ type: "job.arm", payload: { id: "demo-ready" } });
  await emit(page, { type: "job.changed", job: { ...jobById("demo-ready"), phase: "ARMED" } });
  await expect(ready.locator(".badge")).toHaveText(/^●\s*Scharf$/);
  await expect(ready.getByRole("button", { name: "Entschärfen" })).toBeVisible();
  await page.context().close();
});

test("Alarm-Ereignis öffnet den Alarm (AC-09/AC-16): Fokus auf „Bestätigen“, Rest nicht bedienbar, Eintrag im Verlauf", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  await emit(page, { type: "notify", notice: { source: "job", jobId: "demo-attention", level: "alarm", code: "job.attention.login" } });
  const dialog = page.getByRole("alertdialog", { name: "Platzhirsch braucht dich" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Bestätigen" })).toBeFocused();
  await expect(page.locator(".app")).toHaveAttribute("inert", "");
  await dialog.getByRole("button", { name: "Bestätigen" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Verlauf" }).click();
  await expect(page.getByRole("heading", { name: "Abgeschlossene Aufträge" })).toBeFocused();
  const row = page.locator(".protocol-row").first();
  await expect(row).toContainText("Alarm");
  await expect(row).toContainText("Demo-Kurs S · braucht dich");
  await expect(row).toContainText("Die LPIS-Anmeldung ist abgelaufen.");
  await page.context().close();
});

test("UI-5b: Alarmton aus dem Host spielt; „Bestätigen“ ruft alarm.acknowledge für genau diesen Auftrag; Stopp beendet den Ton", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  await emit(page, { type: "notify", notice: { source: "job", jobId: "demo-attention", level: "alarm", code: "job.attention.login" } });
  await emit(page, { type: "alarm.sound", sound: "alarm" });
  expect((await audio(page)).started.length).toBeGreaterThan(0);
  const dialog = page.getByRole("alertdialog", { name: "Platzhirsch braucht dich" });
  expect((await calls(page)).map((call) => call.type)).not.toContain("alarm.acknowledge");
  await dialog.getByRole("button", { name: "Bestätigen" }).click();
  expect(await calls(page)).toContainEqual({ type: "alarm.acknowledge", payload: { jobId: "demo-attention" } });
  // Der Host antwortet mit dem Stopp, wenn kein Alarm mehr offen ist.
  await emit(page, { type: "alarm.sound", sound: null });
  expect((await audio(page)).stopped).toBeGreaterThan(0);
  // Alarm- und Strom-Ereignisse sind keine Protokolleinträge.
  await page.getByRole("button", { name: "Verlauf" }).click();
  await expect(page.locator(".protocol-row")).toHaveCount(1);
  await page.context().close();
});

test("UI-5b: Testalarm in den Einstellungen ruft alarm.test und sagt, was geprüft wird (AC-16)", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  await page.getByRole("button", { name: "Einstellungen" }).click();
  await page.getByRole("button", { name: "Alarm testen" }).click();
  expect(await calls(page)).toContainEqual({ type: "alarm.test", payload: {} });
  await expect(page.getByText(/Testalarm gesendet/)).toBeVisible();
  await page.context().close();
});

test("LB-OBS1: „Log-Ordner öffnen“ in den Einstellungen ruft app.openLogFolder; Fehlschlag wird gesagt", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  await page.getByRole("button", { name: "Einstellungen" }).click();
  await page.getByRole("button", { name: "Log-Ordner öffnen" }).click();
  expect(await calls(page)).toContainEqual({ type: "app.openLogFolder", payload: {} });
  await expect(page.getByText("Der Log-Ordner ließ sich nicht öffnen.")).toBeVisible();
  await page.context().close();
});

test("UI-5b: Strom- und Netzhinweise (AC-14) mit Symbol und Text; „wieder da“ ersetzt „keine Verbindung“", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  const notices = page.getByRole("status", { name: "Hinweise zu Strom und Netz" });
  await emit(page, { type: "power.changed", kind: "show", code: "battery-unknown" });
  await emit(page, { type: "power.changed", kind: "show", code: "network-lost" });
  await expect(notices.locator("li")).toHaveText([/^⚠ Der Rechner läuft auf Akku/, /^⚠ Keine Internetverbindung/]);
  await emit(page, { type: "power.changed", kind: "clear", code: "network-lost" });
  await emit(page, { type: "power.changed", kind: "show", code: "network-back" });
  await expect(notices.locator("li")).toHaveText([/^⚠ Der Rechner läuft auf Akku/, /^✓ Die Internetverbindung ist wieder da/]);
  await emit(page, { type: "power.changed", kind: "clear", code: "battery-unknown" });
  await expect(notices.locator("li")).toHaveCount(1);
  await page.context().close();
});

test("Studienplan-Import und neuer Auftrag (AC-05): Plan laden, Reihenfolge per Tastatur, Klartext, job.create mit Reihenfolge", async () => {
  const { page } = await openApp({ snapshot: { ...snapshot, plan: null }, mode: "ok", plan: snapshot.plan });
  await expect(page.getByText("Studienplan noch nicht geladen")).toBeVisible();
  await page.getByRole("button", { name: "Neuer Auftrag" }).click();
  await expect(page.getByRole("heading", { name: "Zuerst den Studienplan laden" })).toBeFocused();
  await page.getByRole("button", { name: "Studienplan laden" }).click();
  expect((await calls(page)).map((call) => call.type)).toContain("plan.load");
  await expect(page.getByRole("heading", { name: "Neuer Auftrag" })).toBeVisible();
  await expect(page.getByLabel("Planpunkt", { exact: true })).toHaveValue("900101");
  // 9101 mit der Tastatur nach unten: Fokus auf den Knopf, Enter.
  await page.getByRole("button", { name: "Gruppe 9101 nach unten" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".group-lv")).toHaveText(["9102", "9101", "9103"]);
  await expect(page.locator(".summary")).toContainText("melde dich bei 9102 an. Ist 9102 voll, nehme ich 9101, dann 9103.");
  await page.getByRole("button", { name: "Speichern", exact: true }).click();
  expect(await calls(page)).toContainEqual({
    type: "job.create", payload: { draft: { sppId: "900101", groups: ["9102", "9101", "9103"], waitlist: "firstChoice", opensAt: null } },
  });
  await expect(page.getByRole("heading", { name: "Aufträge" })).toBeFocused();
  await page.context().close();
});

test("Löschen fragt zuerst; „Behalten“ bricht ab, „Ja, löschen“ ruft job.delete", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  const draft = card(page, "Demo-Kurs E · Entwurf");
  await draft.getByRole("button", { name: "Löschen" }).click();
  expect((await calls(page)).map((call) => call.type)).not.toContain("job.delete");
  await expect(draft.getByRole("button", { name: "Behalten" })).toBeFocused();
  await draft.getByRole("button", { name: "Behalten" }).click();
  await draft.getByRole("button", { name: "Löschen" }).click();
  await draft.getByRole("button", { name: "Ja, löschen" }).click();
  expect(await calls(page)).toContainEqual({ type: "job.delete", payload: { id: "demo-draft" } });
  await page.context().close();
});

test("GP24 G2: Bestätigt der Host (App), fragt die Oberfläche nicht selbst; „Behalten“ im Host → Hinweis, Karte bleibt", async () => {
  const { page } = await openApp({ snapshot, mode: "ok", hostConfirmsDelete: true, deleteReply: { ok: false, error: { code: "cancelled" } } });
  const draft = card(page, "Demo-Kurs E · Entwurf");
  await draft.getByRole("button", { name: "Löschen" }).click();
  // Kein eigener Bestätigungsschritt in der Oberfläche: job.delete geht sofort an den Host (nativer Dialog dort).
  expect(await calls(page)).toContainEqual({ type: "job.delete", payload: { id: "demo-draft" } });
  await expect(draft.getByRole("button", { name: "Ja, löschen" })).toHaveCount(0);
  await expect(page.getByText("Nichts geändert: Der Auftrag bleibt.")).toBeVisible();
  await expect(draft).toBeVisible();
  await page.context().close();
});

test("D-250 F5: Scharfschalten schickt nur ID (und Fassung); keine Rückfrage in der Oberfläche; Abbruch im Hauptprozess wird angezeigt", async () => {
  const { page } = await openApp({ snapshot, mode: "ok", armReply: { ok: false, error: { code: "cancelled" } } });
  const ready = card(page, "Demo-Kurs F · bereit");
  await ready.getByRole("button", { name: "Scharf schalten" }).click();
  // Der Renderer zeigt keinen eigenen Dialog und kann nichts bestätigen: genau eine Anfrage, nur mit der ID.
  await expect(page.getByText("Nichts geändert: Der Auftrag bleibt.")).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.locator(".app")).not.toHaveAttribute("inert", "");
  expect((await calls(page)).filter((call) => call.type === "job.arm")).toEqual([{ type: "job.arm", payload: { id: "demo-ready" } }]);
  // Meldung des Hosts zum Abbruch erscheint im Verlauf als Hinweis, nicht als Vollbild-Alarm.
  await emit(page, { type: "notify", notice: { source: "job", jobId: "demo-ready", level: "info", code: "job.arm-cancelled" } });
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  // Danach (bestätigt im Hauptprozess) dauerhafter Hinweis auf der Karte.
  await emit(page, { type: "job.changed", job: { ...jobById("demo-ready"), phase: "ARMED", hints: ["synthetic-signature"] } });
  await expect(ready.getByText("Für diese Aktion fehlt eine in LPIS bestätigte Schaltfläche.", { exact: false })).toBeVisible();
  await page.context().close();
});

test("D-250 F5: trägt die Karte eine Fassung, schickt job.arm sie mit (der Host prüft sie)", async () => {
  const withRevision = { ...snapshot, jobs: snapshot.jobs.map((job) => (job.id === "demo-ready" ? { ...job, revision: 4 } : job)) };
  const { page } = await openApp({ snapshot: withRevision, mode: "ok" });
  await card(page, "Demo-Kurs F · bereit").getByRole("button", { name: "Scharf schalten" }).click();
  await expect.poll(async () => (await calls(page)).filter((call) => call.type === "job.arm")).toEqual([{ type: "job.arm", payload: { id: "demo-ready", revision: 4 } }]);
  await page.context().close();
});

test("Sichtabnahme E-033: „Kein Platz“ nie grün; „Grenze erreicht“ sagt es nur einmal", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  const gaveUp = card(page, "Demo-Kurs Q · kein Platz").locator(".notice");
  await expect(gaveUp).toHaveClass(/tone-text-danger/);
  const color = await gaveUp.evaluate((element) => getComputedStyle(element).color);
  const success = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.className = "tone-text-success";
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  expect(color).not.toBe(success);
  // Fixplatz bleibt grün (Erfolg).
  await expect(card(page, "Demo-Kurs N · Fixplatz").locator(".notice")).toHaveClass(/tone-text-success/);
  const full = card(page, "Demo-Kurs L · Grenze erreicht");
  await expect(full.locator(".notice")).toHaveCount(0);
  await expect(full.locator(".hint")).toHaveCount(1);
  await expect(full.getByRole("button", { name: "Scharf schalten" })).toHaveCount(0);
  await page.context().close();
});

test("Einstellungen: Darstellung wird gemerkt; Trockenlauf in der App bis zum Anschluss gesperrt und sagt warum", async () => {
  const { page } = await openApp({ snapshot, mode: "ok" });
  await page.getByRole("button", { name: "Einstellungen" }).click();
  await page.getByLabel("Dunkel").check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Einstellungen" }).click();
  const start = page.getByRole("button", { name: "Trockenlauf starten" });
  await expect(start).toBeDisabled();
  await expect(start).toHaveAccessibleDescription(/Erst nach dem Anschluss/);
  await page.context().close();
});

test("Klickdummy: Trockenlauf mit Messexport zeigt Fortschritt und Ergebnis (AC-13, Demo-Werte)", async () => {
  const context = await browser.newContext({ locale: "de-AT", timezoneId: "Europe/Vienna" });
  const page = await context.newPage();
  await page.goto(`${devBase}?screen=settings&frozen=1`);
  await page.getByRole("button", { name: "Trockenlauf starten" }).click();
  await expect(page.getByText(/Lauf \d+ von 20/).first()).toBeVisible();
  await expect(page.getByText("Bestanden: 20 von 20 Läufen innerhalb von 10 ms.")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/h6-s18-electron\.json/)).toBeVisible();
  await context.close();
});

test("break-ui: lange Namen ohne waagrechten Überlauf in allen Screens (1024 px)", async () => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 }, locale: "de-AT", timezoneId: "Europe/Vienna" });
  const page = await context.newPage();
  for (const screen of ["overview", "history", "settings", "new", "result&job=demo-registered"]) {
    await page.goto(`${devBase}?stress=1&frozen=1&screen=${screen}`);
    await page.locator(".app").waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), screen).toBeLessThanOrEqual(0);
  }
  await context.close();
});

/**
 * UI-REASON (D-240, PR-44b M2-Rest): Nur eine Platzantwort des Kerns (`lastAnswer: "full"` → `endReason: "no-place"`)
 * zeigt „Kein Platz“. Netz, Schaltflächentausch und fehlender Grund zeigen „Nicht angemeldet“ + Grund, in Karte und Verlauf.
 */
for (const [reason, text] of [
  ["network", "Die Kursseite konnte zuletzt nicht geladen werden"],
  ["button-changed", "Die Schaltfläche für die Anmeldung hat sich vor dem Klick geändert"],
  ["other", "ohne Platzantwort von LPIS aufgehört"],
] as const) {
  test(`UI-REASON: Grund ${reason} → Karte und Verlauf „Nicht angemeldet“ mit Grund, nie „Kein Platz“`, async () => {
    const jobs = snapshot.jobs.map((job) => job.id === "demo-not-registered" && job.outcome
      ? { ...job, outcome: { ...job.outcome, endReason: reason } } : job);
    const { page } = await openApp({ snapshot: { ...snapshot, jobs }, mode: "ok" });
    const target = card(page, "Demo-Kurs V · nicht angemeldet");
    await expect(target.locator(".badge")).toHaveText(/Nicht angemeldet/);
    await expect(target.locator(".badge")).not.toHaveText(/Kein Platz/);
    await expect(target.locator("[data-end-reason]")).toHaveAttribute("data-end-reason", reason);
    await expect(target.locator("[data-end-reason]")).toContainText(text);
    await expect(target.locator("[data-end-reason]")).toHaveClass(/tone-text-danger/);
    // Die neutrale Kernmeldung zum Ergebnis steht nicht zusätzlich da (eine Aussage).
    await expect(target.locator(".notice")).toHaveCount(1);
    // Echte Platzantwort bleibt „Kein Platz“.
    await expect(card(page, "Demo-Kurs Q · kein Platz").locator(".badge")).toHaveText(/Kein Platz/);
    await page.getByRole("button", { name: "Verlauf" }).click();
    const row = page.locator(".history-row", { hasText: "Demo-Kurs V · nicht angemeldet" });
    await expect(row.locator(".badge")).toHaveText(/Nicht angemeldet/);
    await page.context().close();
  });
}
