# 03 – Architektur und Tech-Stack

> Empfehlung mit Begründung. Technische Detailwahl innerhalb dieses Rahmens ist **Stufe 1** (Team entscheidet, Eintrag in `decisions.md`). Ein Wechsel der Grundform (z. B. weg von Electron) ist **Stufe 2** (nur Nils).

## 1. Grundentscheidung: lokale Desktop-App auf Electron-Basis

### 1.1 Anforderungen, die die Form bestimmen
1. **Login mit Microsoft-2FA** muss der Nutzer selbst in einem echten Browser machen können (→ eingebetteter Chromium nötig).
2. **Echter DOM-Klick** auf frisch geladenen Seiten (→ volle Browser-Engine mit Skriptzugriff).
3. **Millisekunden-Timing**, zuverlässige Timer auch im Hintergrund, eigener Uhrabgleich per UDP/NTP.
4. **Für Laien teilbar**: Doppelklick-Installer für Windows und macOS (Apple Silicon), keine Python-/Node-Installation beim Nutzer.
5. **Alles lokal**: keine Zugangsdaten oder Sessions auf fremden Servern.
6. **Fat-Man-tauglich**: Der Großteil muss in Ubuntu/Sandbox ohne Netz zu LPIS baubar und testbar sein.

### 1.2 Variantenvergleich

| Kriterium | **Electron + TS** (Empfehlung) | Tauri (Rust + System-WebView) | Python + Playwright + PyInstaller | Browser-Erweiterung | Cloud/Web-App |
|---|---|---|---|---|---|
| 2FA-Login im echten Browser | ✅ eingebauter Chromium | 🟡 WebView2/WKWebView, weniger Kontrolle über Cookies/Tabs | ✅ (Chrome muss installiert sein oder ~150 MB Chromium mitliefern) | ✅ eigener Browser | ❌ Session müsste auf Server → Sicherheitsproblem; Anbieter „LPIS Ninja" ist genau daran gescheitert |
| DOM-Klick, Dialoge, Netzwerk-Timing | ✅ `executeJavaScript`, CDP über `webContents.debugger` | 🟡 eingeschränkt, plattformabhängig | ✅ | ✅ | – |
| Timing/Hintergrund | ✅ Main-Prozess, `backgroundThrottling: false` | ✅ | ✅ | ❌ Hintergrund-Tabs/Service-Worker werden gedrosselt/schlafen gelegt (PreyMa warnt davor), kein UDP | – |
| Teilbarkeit für Laien | ✅ NSIS/DMG, Auto-Update | ✅ kleine Installer | ❌ Antivirus-Fehlalarme, Signier-Chaos, Browser-Abhängigkeit | 🟡 Web-Store-Prüfung riskant, „entpackt laden" laienfeindlich | ✅ |
| Eine Sprache für alles | ✅ TypeScript | ❌ Rust + TS | ❌ Python + UI-Technik | ✅ | – |
| Fat-Man-tauglich | ✅ Kern mit Node/Vitest/Playwright testbar (vorhandenes Werkzeug) | 🟡 Rust-Toolchain fehlt in der Sandbox | ✅ | 🟡 | – |
| Größe | 🟡 ~90–110 MB Installer | ✅ ~10 MB | ❌ groß | ✅ | ✅ |

**Belege aus dem Markt:** lpisbot.app (Desktop, eingebettetes WU-Login, nur Cookies lokal, ~86 MB Installer, App-Ordner `lpis-copilot-app` – typisch Electron) und Semestria (Desktop, eingebauter Browser) haben dieselbe Grundform gewählt. Die Skript-Bots (discreteagent, kursfix) beweisen die Engine-Logik mit Playwright/Chromium.

**Entscheidung (Vorschlag):** Electron + TypeScript + React. Größe ist der einzige echte Nachteil und für eine Desktop-App unkritisch.

## 2. Prozessmodell

```
┌──────────────────────────────── Electron App ────────────────────────────────┐
│                                                                              │
│  MAIN-Prozess (Node)                                                         │
│   ├─ Engine (Scheduler, JobRunner, ClockService, RunRecorder)   ← core/      │
│   ├─ SessionManager (Partition "persist:wu", stiller Re-Login)  ← adapters/  │
│   ├─ Store (JSON, atomar), Logger, Notifier, PowerGuard, Updater, Tray       │
│   └─ IPC-Router (typisierter Vertrag, Validierung jeder Nachricht)           │
│        │                         │                         │                 │
│        ▼                         ▼                         ▼                 │
│  App-Fenster (Renderer)   Login-Fenster              Job-Tabs (je Auftrag)   │
│  React-UI, sandboxed,     eigene Kopfleiste (Host,   WebContentsView in      │
│  kein Node, nur           Schloss, Hinweis) +        "persist:wu", kein      │
│  window.api (Preload)     WebContentsView mit        Preload mit Rechten,    │
│                           echter WU/Microsoft-Seite  backgroundThrottling    │
│                                                      aus; optional sichtbar  │
│                                                      in der „Live-Ansicht"   │
└──────────────────────────────────────────────────────────────────────────────┘
        Netz: lpis.wu.ac.at, bach-id.wu.ac.at, login.microsoftonline.com (+ MS-Assets),
              timeserver.wu.ac.at (UDP 123) + Fallback-NTP, Update-Quelle. Sonst nichts.
```

- **Ein** Session-Container (`session.fromPartition("persist:wu")`) für Login-Fenster und alle Job-Tabs → eine LPIS-Session (WU erlaubt nur eine).
- **User-Agent:** Electron hängt `Electron/x.y` und den App-Namen an. Für den Microsoft-Login auf den reinen Chrome-UA derselben Engine-Version kürzen (`session.setUserAgent`). Keinen fremden Browser vortäuschen. → in T0-2 prüfen.
- **Job-Tabs** brauchen `webPreferences.backgroundThrottling = false`, sonst drosselt Chromium Timer/Rendering unsichtbarer Inhalte.
- **„Live-Ansicht" (SOLL):** Der Nutzer kann die echte LPIS-Seite jedes Job-Tabs in der App sehen (wubot wirbt mit „sieh live zu"). Eingaben in diese Ansicht sind während `FIRING` gesperrt (transparente Sperrschicht), damit der Nutzer nicht dazwischenklickt.
- **Dialoge:** Electron hat kein Playwright-artiges Dialog-Event. Optionen: (a) per `webContents.debugger` (CDP) `Page.javascriptDialogOpening` abfangen und `Page.handleJavaScriptDialog` antworten, (b) `window.confirm` in der Hauptwelt der LPIS-Seite überschreiben. Empfehlung (a), weil der Dialogtext sauber protokolliert werden kann.
- **Netzwerk-Timeline:** CDP-`Network`-Events (oder `session.webRequest`) liefern präzise Sende-/Antwortzeiten für die Lauf-Timeline.

## 3. Code-Struktur (Vorschlag)

```
lpis-bot/                       (Repo-Name = Fat-Man-Projektname, ^[a-z0-9][a-z0-9-]{1,40}$)
  src/
    core/                       REIN: kein Electron, kein Playwright, kein Netz → 100 % unit-testbar
      ports.ts                  PageAdapter, SessionPort, TimeTransport, Notifier, Store, Logger, Clock
      lpis/
        scan-script.ts          DOM-Skript (als String) für scan(); EINE Quelle für alle Selektoren
        click-script.ts         DOM-Skript für click(lv) – nutzt dieselben Hilfsfunktionen
        model.ts                PageSnapshot, GroupRow, StudyPlan, PlanPoint …
        texts.ts                Regex-Listen DE/EN (Warteliste, bereits, Fehler …)
        parse.ts                Snapshot → Domänenobjekte, Öffnungszeit-Parser (Europe/Vienna, "ab"/"bis")
      engine/
        job-machine.ts          Zustandsautomat Auftrag (reine Übergangsfunktion)
        session-machine.ts      Zustandsautomat Session
        choose-target.ts        Gruppenwahl + Wartelistenregeln
        classify.ts             Ergebnisauswertung
        scheduler.ts            Zeitplan eines Laufs (Preflight, Keepalive, Final-Sync, Feuer)
        job-runner.ts           Feuer-Schleife (nur gegen Ports)
      clock/
        clock-math.ts           HTTP-Schranken, Kombination, fireAt – reine Funktionen
        clock-service.ts        Messablauf gegen TimeTransport
    adapters/
      electron/                 electron-page-adapter.ts, session-manager.ts, ntp-udp.ts, http-date.ts,
                                notifier.ts, power-guard.ts, store-fs.ts, cdp.ts
      playwright/               playwright-page-adapter.ts (Tests + Entwicklung in Ubuntu)
    main/                       main.ts, windows.ts, tray.ts, ipc-router.ts, updater.ts, security.ts
    preload/                    preload.ts (contextBridge → window.api, nur Vertragsfunktionen)
    renderer/                   React-UI: screens/, components/, texte.ts (alle Texte), theme.css,
                                demo-bridge.ts (Schein-API für Entwurf, Fotos, UI-Tests im Browser)
    shared/                     ipc-contract.ts (Befehle, Events, Validierung), version.ts
  fakelpis/                     server.ts (node:http, ohne Fremdpakete), scenarios/*.json, pages/*.ts
  tests/
    unit/  integration/  e2e/  fixtures/lpis/*.html (synthetisch, Rundweg gegen T0-2-Export)  gemeinsam/*.json
  build/                        electron-builder.yml, Icons, Installer-Texte
  .github/workflows/            ci.yml (Tests), release.yml (Installer Win/Mac)
  docs/
    plan/                       dieser Plan (Kopie)
    architektur.md  adr/        Entscheidungen (für Portfolio und Nachvollziehbarkeit)
  README.md                     Portfolio-tauglich (siehe 07_…)
```

**Abhängigkeitsregel:** `core` importiert nichts aus `adapters/main/renderer`. `renderer` spricht nur über `window.api` (Preload). Prüfbar per einfachem Import-Test in der CI.

## 4. IPC-Vertrag (Skizze)

Alle Nachrichten in `shared/ipc-contract.ts` typisiert und **zur Laufzeit validiert** (der Main-Prozess traut dem Renderer nicht).

| Befehle (Renderer → Main) | Events (Main → Renderer) |
|---|---|
| `session.openLogin()`, `session.logout()`, `session.status()` | `session.changed {state, since, user?}` |
| `plan.refresh()`, `plan.get()` | `plan.updated {programs, planPoints, groups, fetchedAt}` |
| `job.create/update/delete(job)`, `job.list()` | `job.changed {id, state, message, groups[]}` |
| `job.arm(id)`, `job.disarm(id)`, `job.runNow(id)` | `run.timeline {runId, event}` |
| `run.check(ids)` (Prüflauf), `run.dry(ids)` (Trockenlauf) | `run.finished {runId, results[]}` |
| `clock.measure()` | `clock.changed {offset, uncertainty, trip, source, at}` |
| `settings.get/update()`, `notify.test()` | `notice {level, text, action?}` (Alarm, Hinweis) |
| `diagnostics.export({includeHtml})`, `data.deleteAll()` | `update.status {available, version, notes}` |

## 5. Datenhaltung

| Was | Wo | Inhalt |
|---|---|---|
| Einstellungen | `<userData>/settings.json` | Sprache, Thema, Benachrichtigungen, Parameter-Overrides (nur Experten) |
| Aufträge | `<userData>/jobs.json` | stabile IDs (Studium, Planpunkt, LV-Nummern), Regeln – **keine URLs, keine Namen anderer** |
| Läufe | `<userData>/runs/<runId>.json` | Timeline, Ergebnis (Rotation, z. B. letzte 50) |
| Studienplan-Cache | `<userData>/plan-cache.json` | zuletzt gelesener Plan (für Offline-Anzeige, mit Zeitstempel) |
| Logs | `<userData>/logs/` | rotierend, lokal |
| Browser-Session | Chromium-Partition `persist:wu` | Cookies (inkl. Microsoft „angemeldet bleiben") |

- Alle Dateien mit `schemaVersion` + Migrationen; Schreiben **atomar** (temp-Datei + rename).
- **Nie gespeichert:** Passwörter, 2FA-Codes. Die App fasst Login-Felder nicht an.
- **Cookie-Verschlüsselung:** Electron-Fuse `EnableCookieEncryption` einschalten (Cookies dann per DPAPI/Keychain verschlüsselt). → in T0-2/T6 prüfen.
- „Alle Daten löschen" leert Store **und** Partition (`session.clearStorageData()`).

## 6. Sicherheits-Härtung (Checkliste)

- Renderer: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strenge CSP, keine Fremdinhalte im App-UI.
- WU-Views: Navigation nur zu Allowlist-Hosts (`*.wu.ac.at`, `login.microsoftonline.com`, `login.microsoft.com`, `login.live.com` und die von Microsoft geladenen Asset-Hosts – Liste in T0-2 erheben); alles andere blockieren oder im System-Browser öffnen; `setWindowOpenHandler` kontrolliert Popups.
- `session.setPermissionRequestHandler` → alles ablehnen (Kamera, Mikro, Standort …).
- Electron-Fuses: `RunAsNode` aus, `EnableNodeOptionsEnvironmentVariable` aus, `EnableNodeCliInspectArguments` aus, `EnableCookieEncryption` an, `OnlyLoadAppFromAsar` an, `EnableEmbeddedAsarIntegrityValidation` an.
- `app.requestSingleInstanceLock()` (zwei Instanzen = zwei Sessions = Rauswurf).
- Keine Telemetrie, keine Fremd-Analytics. Netzverkehr nur zu den Hosts in §2.
- Updates nur über HTTPS mit Prüfsumme (electron-updater prüft sha512 aus `latest.yml`).
- Diagnose-Export anonymisiert (Name, Matrikelnummer, E-Mail, Session-Pfad ersetzt).

## 7. Entwicklungsumgebung mit Fat Man (wichtig!)

Fat-Man-Rollen arbeiten in Ubuntu (WSL2) in einer Sandbox. Daraus folgen feste Arbeitswege:

| Gegebenheit | Folge | Lösung |
|---|---|---|
| Sandbox-Netz nur `registry.npmjs.org`, PyPI | Electron lädt sein Binary per postinstall von **GitHub** → scheitert; electron-builder lädt Werkzeuge von GitHub | In der Sandbox mit `ELECTRON_SKIP_BINARY_DOWNLOAD=1` installieren (Typen kommen trotzdem aus dem npm-Paket). Electron-Shell nur auf Windows/CI starten und bauen. Alternative: Nils füllt den Electron-Cache einmal außerhalb der Sandbox (Stufe 3, eigene Freigabe). |
| LPIS, Microsoft, NTP nicht erreichbar | Keine Live-Tests im Team | **Gewollt.** Kern gegen Fake-LPIS + Fake-Uhr + Fixtures; Live-Erhebung nur durch Nils (Erkundungs-Build, Prüflauf). |
| Playwright-Chromium 1.65.1 liegt in `~/.cache/ms-playwright`, `@playwright/test 1.65.1` bei Fat Man bereits freigegeben | Engine-Integrationstests und UI-Fotos ohne Electron möglich | `PlaywrightPageAdapter` + `demo-bridge.ts` (UI im Browser mit Schein-API). |
| Schreiben nach `/mnt/**` gesperrt, Projekte liegen in `~/projekte/<p>` | Team kann nichts auf Windows ablegen | Windows-Läufe: CI-Artefakt herunterladen **oder** `werkzeuge/windows-testlauf.cmd` (von Nils doppelgeklickt: holt den Stand in eine Windows-Arbeitskopie, `npm ci`, startet die App). |
| `git push` nur mit Nils' Ja | CI läuft erst nach Push | Pushes je Etappe bündeln; lokal alles grün, bevor um Push gebeten wird. |
| Jedes neue Paket braucht Nils' Freigabe | Abhängigkeiten minimal halten | Paketliste unten **einmal gesammelt** freigeben lassen; weitere nur einzeln mit Begründung. |
| Python nur Standardbibliothek, Node-Server ohne Fremdpakete (Fat-Man-Stil) | – | Fake-LPIS mit `node:http`, eigener kleiner Logger, eigene Validierung statt zod. |

### 7.1 Paketliste zur Freigabe (Vorschlag, Stufe 3)

| Paket | Zweck | Quelle | Größe (ca.) |
|---|---|---|---|
| `electron` | Laufzeit (Binary ~100 MB lädt **nur** auf Windows/CI) | npm + GitHub-Release | Paket klein, Binary ~100 MB |
| `electron-builder` | Installer (NSIS, DMG), Fuses | npm (lädt Hilfswerkzeuge von GitHub beim Bauen, nur CI) | ~20–40 MB inkl. Abhängigkeiten |
| `electron-updater` | Auto-Update (Windows), Update-Prüfung | npm | ~1–2 MB |
| `react`, `react-dom` | UI | npm | ~1 MB |
| `vite`, `@vitejs/plugin-react` | Build/Dev-Server (bei Fat Man bekannt) | npm | ~30 MB inkl. esbuild/rollup |
| `typescript` | Typen | npm | ~20 MB |
| `vitest` | Unit-/Integrationstests (bei Fat Man bekannt) | npm | ~10–20 MB |
| `@playwright/test` **1.65.1** | Fake-LPIS-Integration, UI-Fotos, E2E (bei Fat Man freigegeben) | npm | klein (Browser schon vorhanden) |
| `@types/node`, `@types/react`, `@types/react-dom` | Typen | npm | klein |

Optional (nur mit gesonderter Begründung): ESLint/Prettier (Portfolio-Qualität), `@electron/fuses` (falls electron-builder-Fuses nicht reichen).

## 8. Technische Leitlinien

- TypeScript `strict`, keine `any` im Kern. Englische Bezeichner, deutsche Texte (Fat-Man-Grundregel 1).
- Reine Funktionen für alles Rechenbare (Zeit, Wahl, Klassifikation, Übergänge) → Unit-Tests.
- Zeit: intern Engine-Uhr (Sekunden als `number`, monoton), Anzeige immer **Europe/Vienna** (auch wenn der PC in anderer Zeitzone steht – Austauschstudierende!).
- Fehler sind Werte (`Result`-Typ) an Modulgrenzen; Ausnahmen nur für echte Programmierfehler.
- Jede Benutzer-sichtbare Meldung kommt aus `texte.ts` (Englisch als späterer Umschalter).
- Logs: maschinenlesbar (JSONL) + menschenlesbare Zeile; nie Cookies, Session-Pfade oder Namen loggen (Session-Pfad maskieren).
