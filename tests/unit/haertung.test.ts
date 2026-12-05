import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

/**
 * Härtung (AC-18, OR-SHELL §6, UI-3-H5), statisch geprüft. Der Hauptprozess läuft nur in Electron (CI, P-008); dieser Test
 * hält die Einstellungen im Quelltext fest, der Electron-Rauchtest prüft das Verhalten auf der CI.
 */
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const main = read("src/main/main.cts");
const exploration = read("src/main/exploration-electron.cts");
const html = read("src/renderer/index.html");
const release = read(".github/workflows/release.yml");
const guide = read("docs/anleitungen/erkundung-ohne-installer.md");

describe("Fenster", () => {
  test("jedes Fenster und jede WebContentsView mit contextIsolation, sandbox und ohne nodeIntegration", () => {
    const windows = [...`${main}\n${exploration}`.matchAll(/new (?:BrowserWindow|WebContentsView)\(\{([\s\S]*?)\n\s*\}\);?/g)].map(([, body]) => body);
    expect(windows.length).toBeGreaterThanOrEqual(3);
    for (const body of windows) {
      expect(body).toMatch(/contextIsolation: true/);
      expect(body).toMatch(/sandbox: true/);
      expect(body).toMatch(/nodeIntegration: false/);
      expect(body).not.toMatch(/nodeIntegration: true|contextIsolation: false|sandbox: false|webSecurity: false/);
    }
  });

  test("Hauptfenster: keine Webviews, keine Unterrahmen- und Worker-Node-Integration, keine unsicheren Inhalte", () => {
    for (const setting of [
      "nodeIntegrationInSubFrames: false", "nodeIntegrationInWorker: false", "webviewTag: false", "webSecurity: true",
      "allowRunningInsecureContent: false",
    ]) {
      expect(main).toContain(setting);
    }
  });

  test("Navigations-Allowlist des Hauptfensters ist leer, neue Fenster und Webviews werden abgewiesen", () => {
    expect(main).toMatch(/window\.webContents\.on\("will-frame-navigate", \(event\) => event\.preventDefault\(\)\)/);
    expect(main).toMatch(/app\.on\("web-contents-created"[\s\S]*?will-attach-webview", \(event\) => event\.preventDefault\(\)[\s\S]*?setWindowOpenHandler\(\(\) => \(\{ action: "deny" \}\)\)/);
  });
});

describe("Sitzung und Start", () => {
  test("Berechtigungen abgelehnt, Downloads gesperrt", () => {
    expect(main).toContain("setPermissionCheckHandler(() => false)");
    expect(main).toMatch(/setPermissionRequestHandler\([^)]*\) => \{\s*respond\(false\);/);
    expect(main).toContain('session.defaultSession.on("will-download", (event) => event.preventDefault())');
  });

  test("Single-Instance: ohne Sperre beendet sich die zweite Instanz", () => {
    expect(main).toMatch(/else if \(app\.requestSingleInstanceLock\(\)\) \{[\s\S]*\} else \{\s*app\.quit\(\);\s*\}/);
  });

  test("kein Remote-Debugging oder Inspect außer in der ungepackten App unter dem Testschalter", () => {
    expect(main).toMatch(/const underTest = !app\.isPackaged && process\.env\[testNetworkVariable\] === "sperren";/);
    for (const name of ["remote-debugging-port", "remote-debugging-pipe", "inspect", "inspect-brk", "inspect-port"]) {
      expect(main).toContain(`"${name}"`);
    }
    // Der Abbruch steht vor jedem Fensteraufbau und schließt den normalen Start aus.
    expect(main).toMatch(/if \(debugRequested && !underTest\) \{\s*console\.error\("[^"]*"\);\s*app\.exit\(1\);\s*\} else if \(app\.requestSingleInstanceLock\(\)\)/);
    expect(main).not.toMatch(/appendSwitch\("remote-debugging/);
  });
});

describe("Inhaltsrichtlinie (CSP) im Renderer", () => {
  const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? "";
  const directives = Object.fromEntries(csp.split(";").map((part) => part.trim().split(/\s+/)).filter((part) => part[0]).map(([name, ...values]) => [name, values]));

  test("default-src höchstens 'self', Skripte nur aus der App, kein eval, kein Inline", () => {
    expect(csp).not.toBe("");
    expect(["'none'", "'self'"]).toContain(directives["default-src"]?.join(" "));
    expect(directives["script-src"]).toEqual(["'self'"]);
    expect(csp).not.toMatch(/unsafe-eval|unsafe-inline|wasm-unsafe-eval|\*|https?:|data:/);
  });

  test("Gegenprobe: eine CSP mit unsafe-eval fällt auf", () => {
    expect("default-src 'self'; script-src 'self' 'unsafe-eval'").toMatch(/unsafe-eval|unsafe-inline/);
  });
});

describe("Fuses in der CI und Hinweis für Weg B", () => {
  test("Installer-Job prüft die Fuses nach dem Bauen", () => {
    const build = release.indexOf("Installer bauen");
    const check = release.indexOf("node scripts/fuses-pruefen.mjs");
    expect(build).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(build);
    expect(release.indexOf("SHA-256-Prüfsummen erzeugen")).toBeGreaterThan(check);
  });

  test("Anleitung Weg B nennt fehlende Fuses, unverschlüsselte Cookies, bleibendes Profil, Härtung erst mit signiertem Installer", () => {
    const note = /\*\*Gut zu wissen \(E-032\):\*\*([\s\S]*?)\n## /.exec(guide)?.[1] ?? "";
    expect(note).toMatch(/keine Fuses/);
    expect(note).toMatch(/Cookies liegen unverschlüsselt/);
    expect(note).toMatch(/Profil bleibt beim Beenden erhalten/);
    expect(note).toMatch(/signierten Installer/);
  });
});
