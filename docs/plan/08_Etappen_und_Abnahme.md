# 08 – Bauplan: Etappen und Abnahme (Fat-Man-Format)

Stand 2026-12-03 · Entwurf zur Freigabe durch Nils · Grundlage: Auftrag von Nils („wubot.at nachbauen, kommerzielles Niveau, mit Freunden teilbar"), Antworten vom 03.12. (nur Freundeskreis, privates Repo, Windows + Mac Apple Silicon, unsigniert), Recherche in `02_…`, Architektur in `03_…`.

## Kurzfassung (für Nils)
1. **Was:** Eine Desktop-App für Windows und Mac, die dich und deine Freunde auf die Millisekunde genau für LPIS-Kurse anmeldet.
2. **Was sie kann:** Einmal selbst bei der WU einloggen (mit 2FA), Kurse aus dem Studienplan wählen, Ausweichgruppen und Warteliste festlegen, scharf schalten – die App loggt sich vorher selbst frisch ein, gleicht die Uhr mit der WU ab, klickt zur Öffnung und meldet das Ergebnis.
3. **Was sie nie kann:** dein Passwort sehen oder speichern, Daten an fremde Server schicken, dich abmelden, LPIS mit Anfragen fluten, Sicherheitsabfragen umgehen. Das Fat-Man-Team selbst kommt nie an das echte LPIS – echte Proben machst nur du.
4. **Womit:** Electron + TypeScript + React; neue Pakete laut Liste in `03_…` §7.1 (einmal gesammelt freigeben); privates GitHub-Repo mit automatischen Builds; Installer unsigniert.
5. **Deine Entscheidung:** Bauplan und Paketliste freigeben (und Release-Kanal A oder B, siehe `07_…` §2).

## 1. Zielbild / Aufbau

```
 Nils (Windows-Laptop)                              Freunde (Windows / Mac AS)
   │ App: echte Läufe, Prüflauf, Erkundung              │ App (Installer aus Release-Kanal)
   │ gibt frei: Pakete, Push, Releases                  │
   ▼                                                    ▼
 lpis.wu.ac.at · bach-id · login.microsoftonline.com · timeserver.wu.ac.at   ◄── nur die App spricht mit diesen Hosts
 ════════════════════════════════════ Sandbox-Grenze ════════════════════════════════════
 Fat-Man-Team (Ubuntu/WSL2, Netz nur npm/PyPI)
   orchestrator │ taskmanager │ brücke
   worker-1..n  │ prüfer │ tester
   ▼
 ~/projekte/lpis-bot           (Repo: src/core, adapters, main, renderer, fakelpis, tests, docs/plan)
 ~/projekte/lpis-bot-control   (Register, Aufträge, Rückgaben, decisions.md, evidence/)
   │ push (nur mit Nils' Ja)
   ▼
 GitHub privat: lpis-bot ── Actions ──► Installer ──► Release-Kanal (A: Releases-Repo / B: OneDrive)
```

Grundsätze:
- Das Team testet ausschließlich gegen Fake-LPIS, Fake-Uhr und anonymisierte Fixtures (Projektregel P-001).
- Electron-Binary und Installer entstehen nur auf Windows/CI (Sandbox lädt nichts von GitHub).
- Leitplanken L1–L6 aus `04_…` sind Pflichtkriterien in jeder Prüfung.

## 2. Datenquellen und Schnittstellen

| Quelle/Datei | liest | schreibt | Format |
|---|---|---|---|
| `tests/fixtures/lpis/*.html` + `.meta.json` | Tests, Fake-LPIS | Nils (Export aus Erkundung/Diagnose, nur Klassen und Zähler) → Worker baut daraus synthetische Fixtures, Rundweg-Test belegt die Gleichheit, Prüfer bestätigt (D-093, D-152) | HTML, JSON |
| `fakelpis/scenarios/*.json` | Fake-LPIS, Tests | Worker | JSON (Schema in `06_…` §2.2) |
| `tests/gemeinsam/*.json` | Unit-Tests | Worker | JSON-Fälle |
| `src/shared/ipc-contract.ts` | Main, Preload, Renderer | Worker (Änderung → Version erhöhen) | TS-Typen + Validierung |
| `<userData>/settings.json, jobs.json, runs/` | App | App (einziger Schreiber: Main-Prozess) | JSON mit `schemaVersion` |
| `notice.json` (Release-Kanal) | App | Nils/Integrator | JSON (`07_…` §5) |
| `evidence/LB-*.md` (Steuerordner) | Nils, Team | Taskmanager | Markdown |

## 3. Etappen

| Etappe | Inhalt | Abnahme (Beleg) | Abhängig | Wer |
|---|---|---|---|---|
| **T0-1 Baukette** | Privates Repo, Gerüst (Ordnerstruktur `03_…` §3), `ci.yml`, `release.yml`, „Hallo-Welt"-Electron mit Fuses; Installer Win (NSIS x64) + Mac (DMG arm64) | CI grün; Nils startet den Windows-Build über Weg B (offizielles Electron + CI-Bündel, D-126), ohne Smart App Control abzuschalten; **ein Mac-Nutzer** startet den DMG-Build (Gatekeeper-Weg dokumentiert, D-152) → `evidence/LB-T0-1-baukette.md` | – | Team + Nils + 1 Freund |
| **T0-2 Erkundungs-Build** | Minimal-App: Login-Fenster (Chrome-UA), Login-Erkennung, automatischer **Nur-Lese**-Rundgang (Studienplan, 2–3 LV-Seiten, 1 Prüfungsseite, Nummerneingabe-Seite), anonymer Strukturexport (nur Klassen und Zähler, D-093); Neustart-/Re-Login-/35-min-Session-Test; optional **Beobachter-Modus** (Nils meldet sich selbst für einen gewünschten Kurs an, App speichert nur die Antwortseite) | Antworten auf S-01 bis S-10 (`02_…` §8, `10_…` §3), je belegt oder begründet auf den ersten echten Lauf zurückgestellt (S-05, S-06, S-07, S-10 Öffnungsteil); ≥ 6 synthetische Fixtures aus ≥ 4 Seitenarten, deren Struktur im automatischen Rundweg dem anonymen Erkundungsexport entspricht, vom Prüfer bestätigt; keine echten Seiteninhalte im Repo (D-152) → `evidence/LB-T0-2-erkundung.md` | T0-1 | Team baut, **Nils führt aus** |
| **T0-3 Engine-Probe** | Mini-Fake-LPIS (1 Planpunkt, Öffnung in 15 s, Latenzmodell), `PlaywrightPageAdapter`, Uhr-Mathematik, Feuer-Schleife (vereinfachte Fassung) | 20 Läufe mit `arrivalOffset` +0,02 s, PC-Uhrfehler ±2 s und RTT 20–200 ms: Ankunft 0–60 ms nach der Server-Öffnung in ≥ 95 % (wie v001); Stichprobe mit −2 s nach AC-06: 0–60 ms nach dem Sollzeitpunkt Server-Öffnung + arrivalOffset (zielvertrag-v002, D-350, D-353) → `evidence/LB-T0-3-engine-probe.md` (Messtabelle) | – (parallel zu T0-1/2) | Team |
| **T1 Kern** | `src/core` vollständig (Parser auf Rundweg-Fixtures, Zustandsautomaten, Scheduler, Gruppenwahl inkl. Wartelistenregeln, Klassifikation, Clock-Service), Fake-LPIS vollständig, Szenarien S01–S26 | Unit + Fixture + Integration grün (Zahlen), Abdeckung Kern ≥ 90 %, Sanftheits-Zähler eingehalten, Import-Regel grün | T0-2, T0-3 | Team |
| **T2 Electron-Shell & Session** | Main-Prozess, Härtung (`03_…` §6), `SessionManager` (Login-Fenster, stiller Re-Login, Status), `ElectronPageAdapter` (+ CDP-Dialoge, Netzwerk-Timeline), NTP-/HTTP-Date-Adapter, Store, IPC-Vertrag, Tray, Standby-Sperre | Electron-Rauchtest CI Win + Mac grün; Trockenlauf in Electron grün; **Nils:** Login + Neustart + stiller Re-Login auf seinem PC ✓ (Protokoll) | T1 | Team + Nils |
| **T3 UI-Entwurf** | Klickdummy mit `demo-bridge`: Onboarding, Übersicht (scharf/läuft/Ergebnis), Studienplan, Auftrag bearbeiten, Live, Ergebnis mit Zeitstrahl, Alarm, Prüflauf-Bericht; Skills `impeccable` + `apple-design` | Fotos hell + dunkel (1280×800, 1024×700) → **Sichtabnahme Nils** vor dem Bau | T1 (parallel zu T2 möglich) | Team + Nils |
| **T4 UI-Bau & Integration** | Alle Screens an IPC; Studienplan-Import, Auftrags-Editor mit Klartext-Zusammenfassung, Dashboard/Countdown, Live-Ansicht, Ergebnis, Verlauf, Einstellungen, Hilfe/Glossar | UI-Tests grün, Fotos; **Nils:** kompletter Ablauf auf Windows: Trockenlauf ✓ + **Prüflauf gegen echtes LPIS** ✓ (Bericht) → **Sichtabnahme** | T2, T3 | Team + Nils |
| **T5 Härtung** | Netzverlust, Aufwachen aus Standby, Akku, Alarme/Töne/OS-Benachrichtigungen, Single-Instance, `notice.json`, Update-Prüfung, Diagnose-Export, Logs, Fehlertexte | Szenarien S14–S22 zusätzlich in Electron (CI-Trockenlauf); Checkliste `03_…` §6 abgehakt; 50 Trockenläufe mit Störungen ohne Absturz | T4 | Team |
| **T6 Verteilung & Doku** | electron-builder final, Release-Kanal (A/B), Auto-Update-Test (beta.1 → beta.2 auf Windows), Update-Hinweis Mac, Anleitungen mit Bildern, Download-Seite, Checkliste, Fehlerbericht-Vorlage, README/ADRs | **Beta mit 2–3 Freunden** (≥ 1 Mac): Installation bis „scharf" ohne Hilfe ≤ 10 min, Stolpersteine protokolliert → `evidence/LB-T6-beta.md` | T5 | Team + Nils + Freunde |
| **T7 Live-Bewährung** | Erstes echtes Anmeldefenster: Prüflauf Pflicht; echter Lauf nur für Kurse/Prüfungen, die Nils (oder ein Freund) wirklich will; Alert-Klassen in synthetische Fixtures nachziehen (Rundweg); Parameter nachjustieren | Timeline-Export + Ergebnis in LPIS gegengeprüft → `evidence/LB-T7-live-<datum>.md`; neue Fixtures im Repo | T6 | Nils (+ Team für Auswertung) |
| **T8 Release 1.0** | Stabil-Release, CHANGELOG, Portfolio-README, ADRs, Regelkandidaten (Fat Man) | Release veröffentlicht (Nils' Freigabe), Freunde aktualisiert | T7 | Team + Nils |
| **T9 Version 1.1** | F-20 Prüfungsanmeldung · F-21 Platz-Wächter · F-22 Handy-Push · F-23 Race-Erholung · F-24 Kalender · F-25 Englisch · F-26 Nummerneingabe (je eigene kleine Etappe, Spike falls nötig) | je Funktion: Tests + Szenarien + Fotos + Nils-Abnahme | T8 | Team |

**Aufwand (grobe Schätzung, Team-Arbeitsstunden):** T0 8–14 h · T1 15–25 h · T2 10–16 h · T3 6–10 h · T4 15–25 h · T5 8–12 h · T6 6–10 h · T7 Nils 1–2 h je Fenster · T8 3–5 h · T9 15–30 h.

### 3.1 Zeitanker (Vorschlag, nicht verpflichtend)
Reale Anmeldefenster sind die besten Tests (Termine in LPIS gegenprüfen):
- **11.01.2027 14:00** – Prüfungsanmeldung (3. Prüfungswoche WS): Ziel **Prüflauf** mit Beta (T4/T5 fertig). Echter Lauf nur, wenn Nils diese Prüfung wirklich ablegen will (Abmeldefristen/Sperren beachten).
- **Ende Jan./Feb. 2027** – LV-Anmeldungen SS 2027: Ziel **erster echter Einsatz** (T7) mit Beta/1.0 für Nils und Freunde.
- **15.02.2027 14:00** – Prüfungsanmeldung SS (1. Prüfungswoche): Kandidat für F-20 (Prüfungen).

Daraus ergibt sich als grobe Reihenfolge: T0 bis ~10.12. · T1/T2/T3 bis ~22.12. (Sichtabnahme Entwurf vor Weihnachten) · T4/T5 bis ~07.01. · T6 Beta ab ~08.01. · T7 im Januar/Februar.

### 3.2 Meilensteine (für den Zielvertrag)
| Meilenstein | Etappen | Abbruchkriterium (Stufe 2 an Nils) |
|---|---|---|
| **M1 Machbarkeit** | T0-1, T0-2, T0-3 | Microsoft-Login funktioniert in Electron nicht → Plan B (siehe Risiken) entscheiden |
| **M2 Kern & Shell** | T1, T2 | Treffgenauigkeit < 95 % im 0–60-ms-Fenster nach zwei Korrekturrunden |
| **M3 Produkt** | T3, T4, T5 | Sichtabnahme zweimal abgelehnt → Gestaltungsrichtung neu klären |
| **M4 Teilen** | T6 | Mac-Installer startet bei Freunden nicht → Apple-Signatur erwägen (Kosten) |
| **M5 Bewährung & 1.0** | T7, T8 | Live-Lauf scheitert durch App-Fehler → Ursache, Fix, nächstes Fenster |
| **M6 Ausbau 1.1** | T9 | – |

## 4. Freigabestufen / Rechte (nur Nils)

| Freigabe | Wofür | Ohne das |
|---|---|---|
| Paketliste (`03_…` §7.1), einmal gesammelt | Bauen überhaupt | kein Start |
| Privates GitHub-Repo anlegen, Actions aktivieren, Pushes je Etappe | CI, Installer | keine Installer, kein Windows-Test |
| Release-Kanal (A: Releases-Repo + Actions-Secret mit Token, legt Nils selbst an · B: OneDrive-Ordner) | Verteilung, Updates | nur manuelle Weitergabe |
| Windows-Arbeitskopie (`npm ci` auf Windows) – optional zu CI-Artefakten | schnellere Testläufe auf Windows | nur CI-Artefakte |
| Electron-Cache füllen bzw. Netz-Erweiterung der Sandbox – nur falls `ELECTRON_SKIP_BINARY_DOWNLOAD` nicht reicht | Electron-Typen/Tests in Ubuntu | Shell nur auf CI testbar |
| **Jeder Lauf gegen das echte LPIS** (Erkundung, Prüflauf, echter Lauf) | Live-Daten | – (Team darf das nie) |
| Release an Freunde veröffentlichen, `notice.json` ändern | Verteilung | – |

## 5. Risiken

| Risiko | Folge | Gegenmaßnahme |
|---|---|---|
| Microsoft-Login verweigert/stört im eingebetteten Chromium | Kernidee fällt | T0-2 zuerst; UA-Anpassung; **Plan B:** `PageAdapter` auf installierten Chrome/Edge per CDP (wie kursfix/discreteagent mit Playwright) umstellen – Engine bleibt unverändert |
| Stiller Re-Login klappt nicht (kurze Microsoft-Session) | Nutzer muss vor jeder Anmeldung einloggen | Erinnerung ≥ 30 min vorher + Login 15–25 min vorher als dokumentierter Normalweg; Keepalive |
| LPIS ändert Seiten/Login | Bot bricht zur Unzeit | Parser an einer Stelle, Prüflauf vor Saison, `notice.json`-Notbremse, schnelle Releases (Auto-Update Windows) |
| WU wertet Bots als „unzulässige Verwendung" (Account-Maßnahme) | Ärger für Nutzer | Sanftes Design (L1–L3), Einwilligung, ehrliche Hinweise, kleiner Nutzerkreis (`09_…`) |
| Treffgenauigkeit unter Last schlechter als im Fake | Plätze verloren | Timeline je Lauf, Nachjustieren der Marge, Messung echter Antwortzeiten in T7 |
| Mac-App startet unsigniert nicht / Warnungen schrecken ab | Mac-Freunde fallen weg | T0-1 mit echtem Mac-Freund, bebilderte Anleitung, `xattr`-Weg; Option Apple-Programm |
| Antivirus-Fehlalarm Windows | Installation blockiert | Prüfsummen, Standard-NSIS, kein Packer; ggf. Meldung an Hersteller |
| LPIS parallel am Handy geöffnet | Bot-Session fliegt raus | deutliche Warnung beim Scharfschalten; Logout-Erkennung + stiller Re-Login |
| Laptop schläft/zugeklappt | Lauf verpasst | Standby-Sperre, Warnungen, Aufwach-Erkennung |
| Prüfungsanmeldung beim Testen | Abmeldefrist/Sperre | Echte Klicks nur für wirklich gewollte Prüfungen; Hinweis in App und Anleitung |
| Actions-Minuten (privat) | Builds stocken | Mac-Builds nur bei Tags/`main`; Linux für Tests |
| Umfang wächst (Extras) | 1.0 verzögert sich | MoSCoW strikt; v1.1-Funktionen erst nach T8 |

## 6. Entscheidungen (Vorschläge)
Siehe `10_Entscheidungen_und_offene_Fragen.md`: D-001 Electron · D-002 Release-Kanal · D-003 Produktname · D-004 kein Direktschuss · D-005 Prüfungsanmeldung in 1.0 oder 1.1 · D-006 Handy-Push-Kanal.

## 7. Stand
**Stand 2026-12-03:** Plan erstellt, Recherche abgeschlossen (13 öffentliche Bots, 4 Anbieter, WU-Seiten). Noch nichts gebaut. Nächster Schritt: Nils' Freigabe → Projekt anlegen (`00_START_HIER.md`, Abschnitt „So startet Fat Man").
