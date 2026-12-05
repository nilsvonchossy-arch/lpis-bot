import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { inspectionScript } from "../../src/core/lpis/exploration-dom.js";
import { structureScript, type CollectedPage } from "../../src/core/lpis/exploration-structure.js";
import { emptyExport, parseExport, parseStructure } from "../../src/shared/exploration-schema.js";
import { lpisEntry } from "../../src/main/exploration-policy.js";

/**
 * Electron-Rauchtest unter dem Testschalter PLATZHIRSCH_TESTNETZ=sperren (LB-CI2, D-077, P-001): Jede Session der App
 * bricht alles außer file:, devtools: und Loopback ab und zählt es. Jeder Test endet mit „0 externe Anfragen“; die
 * Gegenprobe löst `login` aus und belegt, dass die Anfrage an lpisEntry abgebrochen wird und den Runner nie verlässt.
 */
const launch = (args: string[]) =>
  electron.launch({ args, env: { ...process.env, PLATZHIRSCH_TESTNETZ: "sperren" } });
type ElectronApp = Awaited<ReturnType<typeof launch>>;
/** D-250 F2: Marker des Host-Moduls im Hauptprozess (nur ein Boolean). */
const hostLoaded = (application: ElectronApp) =>
  application.evaluate(() => Reflect.get(globalThis, "__platzhirschHostLoaded") === true);
/** Abgebrochene Anfragen laut Riegel im Hauptprozess; null, wenn der Riegel nicht aktiv ist. */
const blockedIn = (application: ElectronApp) =>
  application.evaluate(() => (globalThis.__platzhirschTestnetz ? [...globalThis.__platzhirschTestnetz.blocked] : null));

/**
 * UI-3-ANSCHLUSS (D-244): Mit angeschlossenem Host liefert `app.snapshot` den Startzustand, die Oberfläche (UI-4)
 * ersetzt den Startbildschirm „Hallo, Platzhirsch!“ (Erwartung bewusst geändert, Regel 6; der Startbildschirm ohne Host
 * bleibt in `ui-app.spec.ts` belegt). Frisches Testprofil → keine Aufträge; kein Netz außer Loopback (Riegel).
 */
test("Platzhirsch öffnet das Startfenster mit angeschlossenem Host (Übersicht, keine Aufträge)", async ({}, testInfo) => {
  const application = await launch(["."]);
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "Aufträge" })).toBeVisible();
    await expect(window.getByRole("navigation", { name: "Hauptnavigation" })).toBeVisible();
    await expect(window.getByRole("heading", { name: "Hallo, Platzhirsch!" })).toHaveCount(0);
    await expect(window).toHaveTitle("Platzhirsch");
    expect(await window.evaluate(() => typeof Reflect.get(globalThis, "require"))).toBe("undefined");
    for (const colorScheme of ["light", "dark"] as const) {
      await window.emulateMedia({ colorScheme });
      await window.screenshot({ path: testInfo.outputPath(`startfenster-${colorScheme}.png`) });
    }
    expect(await blockedIn(application)).toEqual([]);
  } finally {
    await application.close();
  }
});

test("Erkundungsmodus zeigt den Rundgang und verarbeitet nur inertes HTML", async ({}, testInfo) => {
  const application = await launch([".", "--erkundung"]);
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "LPIS-Erkundung" })).toBeVisible();
    await expect(window.getByRole("button", { name: "Neustart prüfen" })).toBeDisabled();

    const html = `
      <form name="ea_stupl" onsubmit="document.title='invalid'">
        <input type="hidden" name="seed" value="TEST-SECRET">
      </form>
      <table class="b3k-data"><tbody><tr><td>Beispiel Person</td></tr></tbody></table>
      <script>document.title = 'invalid'</script>`;
    const snapshot = await application.evaluate(({ BrowserWindow }, script) => {
      return BrowserWindow.getAllWindows()[0].webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: script }]);
    }, inspectionScript(html));
    expect(snapshot.studyPlan).toBe(true);
    expect(snapshot.html).toContain('class="b3k-data"');
    // Strukturnamen erlaubt nach D-065 B2, Inhalte nie (D-083).
    expect(snapshot.html).not.toMatch(/TEST-SECRET|Beispiel Person|document\.title|invalid/);
    expect(snapshot.html).toContain('onsubmit="⟨');
    expect(snapshot.html).toContain('<script>⟨');
    await expect(window).toHaveTitle("Platzhirsch");

    for (const colorScheme of ["light", "dark"] as const) {
      await window.emulateMedia({ colorScheme });
      await window.screenshot({ path: testInfo.outputPath(`erkundung-${colorScheme}.png`) });
    }
    expect(await blockedIn(application)).toEqual([]);
  } finally {
    await application.close();
  }
});

// LB-33 (F5): der neue Exportpfad genau dort, wo er bei Nils läuft – Isolated World 1001 im Electron-Fenster.
test("Erkundungsexport v3: structureScript im Isolated World ergibt eine gültige Struktur ohne Seiteninhalte", async () => {
  const application = await launch([".", "--erkundung"]);
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "LPIS-Erkundung" })).toBeVisible();
    const html = `
      <table class="b3k-data"><tbody><tr>
        <td class="ver_id"><a href="#LV4711">4711</a><span>Beispiel Person</span></td>
        <td class="capacity"><div class="capacity_entry">7 / 9</div></td>
        <td class="action"><form name="WLADD_4711" method="post" action="DLVO?SPP=900001" onsubmit="document.title='invalid'">
          <input type="hidden" name="seed" value="TEST-SECRET"><input type="submit" value="eintragen"></form>
          <span class="timestamp">ab 03.12.2026 16:30</span></td>
      </tr></tbody></table>
      <script>document.title = 'invalid'</script>`;
    const collected: CollectedPage = await application.evaluate(({ BrowserWindow }, script) => {
      return BrowserWindow.getAllWindows()[0].webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: script }]);
    }, structureScript(html));
    const structure = parseStructure({ ...collected.structure, page: "course", alerts: [], alertsTruncated: false });
    expect(structure.ok).toBe(true);
    if (!structure.ok) return;
    const report = parseExport({ ...emptyExport, structures: [structure.value] });
    expect(report.ok).toBe(true);
    const json = JSON.stringify(report);
    // H3 (PR-10, D-083 Auflage 2): jeder Marker einzeln, damit ein Treffer ihn benennt.
    for (const marker of ["TEST-SECRET", "Beispiel Person", "document.title", "invalid", "4711", "900001", "7 / 9", "03.12.2026"]) {
      expect(json, marker).not.toContain(marker);
    }
    expect(structure.value.rows[0]).toMatchObject({
      forms: [{ prefix: { class: "WLADD" }, seedInput: true }], submits: [{ tag: "input", label: "eintragen" }],
      capacity: { counterFormat: true }, timestamp: { format: "ab-exact" },
    });
    await expect(window).toHaveTitle("Platzhirsch");
    expect(await blockedIn(application)).toEqual([]);
  } finally {
    await application.close();
  }
});

// LB-45 (Weg B, E-024): Start aus dem App-Bündel (dist + minimale package.json, ohne node_modules), so wie Nils es mit
// dem offiziellen Electron-Binary startet. Setzt `npm run build` voraus (im CI-Job vor diesem Test).
// LB-45c (F4 aus LB-W1-GP5): Das Bündel entsteht in einem neuen Ordner unter os.tmpdir(), also außerhalb des Checkouts.
// Node sucht Pakete in node_modules aller Elternordner; im Checkout fände ein neuer Paketimport die CI-Abhängigkeiten
// und der Test bliebe grün, obwohl das Bündel bei Nils scheiterte. Geprüft wird deshalb auch die Elternkette.
test("Start aus Bündel: electron <app-bundle> --erkundung zeigt die LPIS-Erkundung", async () => {
  // realpath: macOS liefert os.tmpdir() über den Link /var → /private/var, Windows ggf. als 8.3-Kurzname.
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "platzhirsch-bundle-")));
  const bundle = join(outside, "app-bundle");
  try {
    const checkout = realpathSync.native(process.cwd());
    const fromCheckout = relative(checkout.toLowerCase(), bundle.toLowerCase());
    expect(fromCheckout.startsWith("..") || isAbsolute(fromCheckout), `${bundle} liegt im Checkout ${checkout}`).toBe(true);
    const assembled = spawnSync(process.execPath, ["scripts/app-bundle.mjs", bundle], { encoding: "utf8" });
    expect(assembled.status, assembled.stderr).toBe(0);
    for (let dir = bundle; ; dir = dirname(dir)) {
      expect(existsSync(join(dir, "node_modules")), `node_modules in ${dir}`).toBe(false);
      if (dirname(dir) === dir) break;
    }
    const application = await launch([bundle, "--erkundung"]);
    try {
      const window = await application.firstWindow();
      await expect(window.getByRole("heading", { name: "LPIS-Erkundung" })).toBeVisible();
      await expect(window).toHaveTitle("Platzhirsch");
      expect(await application.evaluate(({ app }) => app.getAppPath())).toBe(bundle);
      // PR-55 H3 / D-250 F2: auch aus dem Bündel lädt die Erkundung keinen Host.
      expect(await hostLoaded(application)).toBe(false);
      expect(await blockedIn(application)).toEqual([]);
    } finally {
      await application.close();
    }
  } finally {
    // Nur der eigene, eben angelegte Temp-Ordner dieses Tests.
    rmSync(outside, { recursive: true, force: true });
  }
});

// Bestätigt (D-077, Nachtrag 2 zu LB-CI2): Dieser IPC-login unter aktivem Riegel ist der einzige zulässige Fall, in dem
// ein Test lpisEntry anfordert – und nur mit der Vorbedingung unten, dass der Riegel nachweislich aktiv ist. Sonst
// steuert kein Test eine wu.ac.at-Adresse an (LB-CI1).
test("Gegenprobe: login unter dem Testschalter → Anfrage an lpisEntry abgebrochen und gezählt", async () => {
  const application = await launch([".", "--erkundung"]);
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "LPIS-Erkundung" })).toBeVisible();

    // Vorbedingung, bevor irgendetwas Richtung LPIS geht: Riegel aktiv, auch in der Erkundungs-Partition
    // (Probe an eine erfundene .invalid-Domain muss dort abgebrochen und gezählt werden). Sonst endet der Test hier.
    const before = await application.evaluate(async ({ session }) => {
      const state = globalThis.__platzhirschTestnetz;
      if (!state) {
        return null;
      }
      const outcome = await session.fromPartition("persist:wu-erkundung").fetch("https://riegel-probe.invalid/")
        .then(() => "erreicht", () => "abgebrochen");
      return { sessions: state.sessions, outcome, blocked: [...state.blocked] };
    });
    expect(before).not.toBeNull();
    expect(before?.sessions).toBeGreaterThanOrEqual(2);
    expect(before).toMatchObject({ outcome: "abgebrochen", blocked: ["https://riegel-probe.invalid/"] });

    // IPC-Befehl login wie aus dem Renderer; nicht abwarten (er endet erst, wenn das Login-Fenster schließt).
    await window.evaluate(() => {
      const bridge = Reflect.get(globalThis, "exploration") as { run(command: unknown): Promise<unknown> };
      void bridge.run({ action: "login", names: [] });
    });
    await expect.poll(async () => (await blockedIn(application))?.some((url) => url.startsWith(lpisEntry)) ?? false,
      { timeout: 15_000 }).toBe(true);
    const blocked = (await blockedIn(application)) ?? [];
    console.log(`Testschalter: abgebrochen ${JSON.stringify(blocked)}`);
    expect(blocked.every((url) => ["riegel-probe.invalid", new URL(lpisEntry).hostname].includes(new URL(url).hostname))).toBe(true);
  } finally {
    await application.close();
  }
});

/**
 * D-250 F2 (OR-ANSCHLUSS): Laufzeit-Nachweis im gebauten Programm. Das Host-Modul setzt bei seiner Auswertung
 * `__platzhirschHostLoaded`. Im Erkundungsstart darf das nie geschehen, auch nicht nach dem Öffnen des Login-Fensters
 * (unter aktivem Riegel, gleiche Vorbedingung wie die Gegenprobe oben, D-077). Gegenprobe: Produktstart → gesetzt.
 */

test("D-250 F2: Erkundung lädt keinen Host (Marker nicht gesetzt, auch nach dem Login-Fenster)", async () => {
  const application = await launch([".", "--erkundung"]);
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "LPIS-Erkundung" })).toBeVisible();
    expect(await hostLoaded(application)).toBe(false);
    // Vorbedingung: Riegel aktiv, sonst kein login (D-077).
    const active = await application.evaluate(() => (globalThis.__platzhirschTestnetz?.sessions ?? 0) >= 2);
    expect(active).toBe(true);
    await window.evaluate(() => {
      const bridge = Reflect.get(globalThis, "exploration") as { run(command: unknown): Promise<unknown> };
      void bridge.run({ action: "login", names: [] });
    });
    await expect.poll(async () => (await blockedIn(application))?.some((url) => url.startsWith(lpisEntry)) ?? false,
      { timeout: 15_000 }).toBe(true);
    expect(await hostLoaded(application)).toBe(false);
  } finally {
    await application.close();
  }
});

test("D-250 F2 Gegenprobe: Produktstart lädt den Host (Marker gesetzt)", async () => {
  const application = await launch(["."]);
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "Aufträge" })).toBeVisible();
    expect(await hostLoaded(application)).toBe(true);
    expect(await blockedIn(application)).toEqual([]);
  } finally {
    await application.close();
  }
});
