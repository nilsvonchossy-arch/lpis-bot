# LPIS Bot – Bauplan für Fat Man · START HIER

Stand 2026-12-03 · Plan zum Nachbau von wubot.at (automatische LPIS-Anmeldung an der WU Wien) · gebaut wird von **Fat Man** (`C:\dev\fat-man`).

---

## Kurzfassung (für Nils)

1. **Was:** Eine Desktop-App für Windows und Mac (Apple Silicon), die dich und deine Freunde auf die Millisekunde genau für LPIS-Kurse anmeldet – mehrere Kurse gleichzeitig, mit Ausweichgruppen und Warteliste.
2. **Wie:** Du loggst dich einmal selbst im echten WU-Fenster ein (mit 2FA). Danach wählst du Kurse aus deinem Studienplan und schaltest scharf. Die App loggt sich vor der Öffnung selbst frisch ein, gleicht ihre Uhr mit der WU ab, lädt zur Öffnung neu, klickt „anmelden" und meldet das Ergebnis. Vorher kannst du alles gefahrlos prüfen (Prüflauf, Trockenlauf).
3. **Was sie nie tut:** dein Passwort sehen, Daten an fremde Server schicken, dich abmelden, LPIS fluten. Das Fat-Man-Team kommt nie ans echte LPIS – echte Proben machst nur du.
4. **Kosten/Technik:** 0 €. Electron + TypeScript + React, privates GitHub-Repo (fürs Bewerbungs-Portfolio), automatische Installer für Windows und Mac, unsigniert mit Bild-Anleitung.
5. **Deine nächste Handlung:** Projekt anlegen und Plan hineinkopieren (Schritte 1–2 unten), dann Team starten.

---

## So startet Fat Man (Schritt für Schritt)

| # | Wer | Was |
|---|---|---|
| 1 | Nils | Projekt anlegen (ohne Team): `werkzeuge\neues-projekt-wsl.cmd lpis-bot node` im Ordner `C:\dev\fat-man`. (Anderer Name? Dann überall `lpis-bot` ersetzen.) |
| 2 | Nils | **Doppelklick auf `fat-man-vorlagen\plan-uebernehmen.cmd`** (in diesem Ordner). Kopiert den Plan nach `~/projekte/lpis-bot/docs/plan/`, füllt den Projektbrief und legt den Startauftrag für den Orchestrator ab. Nötig, weil die Rollen-Sandbox deinen Windows-Ordner nicht lesen darf. Nichts wird committet. |
| 3 | Nils | Team im **Leitstand** starten mit der Besetzung aus **`11_Fat_Man_Einrichtung.md`** (Orchestrator + Taskmanager auf Claude Konto 2 · Opus, worker-1 Codex · GPT-6.2-Sol, worker-2 Claude Konto 1 · Opus, Prüfer Codex · GPT-6.2-Astra, Antigravity als Reserve; Grenzen 90 % / 85 %, Konto 1 70 % / 75 %). |
| 4 | Orchestrator | Liest den Plan, macht mit Skill `goal-engine` aus `fat-man-vorlagen/zielvertrag-v001.entwurf.json` den Zielvertrag und zeigt dir die Kurzfassung. Fragt gesammelt: Paketliste, Projektregeln P-001…P-013, Entscheidungen D-001…D-003. |
| 5 | Nils | Freigeben (oder ändern lassen) → `/goal` für Meilenstein **M1 Machbarkeit** bestätigen. |
| 6 | Team → Nils | Team baut Baukette + **Erkundungs-Build**; du führst die Erkundung auf Windows durch (~30–45 min, Anleitung kommt vom Team). Danach läuft der Bau weitgehend ohne dich – bis zu den Sichtabnahmen. |

---

## Was hier liegt

| Datei | Inhalt | Hauptleser |
|---|---|---|
| `00_START_HIER.md` | diese Seite | alle |
| `01_Produkt_und_Anforderungen.md` | Vision, Nutzer, Prinzipien, Funktionen (MUSS/SOLL/KANN mit IDs F-xx), Nicht-Ziele, messbare Erfolgskriterien, Wettbewerbs-Messlatte | Orchestrator, alle |
| `02_LPIS_Wissensbasis.md` | **alles über LPIS**: SSO-Kette mit 2FA, Session im URL-Pfad, Seitenstruktur/Selektoren, Buttons, Timing zur Öffnung, Wartelistenregeln, Kalender, was noch erhoben werden muss | Worker, Prüfer |
| `03_Architektur_und_Tech_Stack.md` | Entscheidung Electron (mit Vergleich), Prozessmodell, Code-Struktur, IPC, Datenhaltung, Sicherheits-Härtung, **Arbeiten in der Fat-Man-Sandbox**, **Paketliste zur Freigabe** | Orchestrator, Worker |
| `04_Anmelde_Engine.md` | das Herzstück: Leitplanken L1–L6, Zustandsautomaten, Uhrabgleich, Feuerzeitpunkt, Feuer-Schleife, Gruppenwahl, Ergebnisauswertung, Parameter | Worker, Prüfer |
| `05_UX_und_Oberflaeche.md` | Haltung, Navigation, alle Kernabläufe als Skizzen, Zustände, Fehlermeldungen, Barrierefreiheit, Arbeitsweise Entwurf → Sichtabnahme | Worker (UI), Tester |
| `06_Tests_und_Qualitaet.md` | Testpyramide, **Fake-LPIS-Spezifikation**, 26 Pflicht-Szenarien, Timing-Tests, Fixtures, CI, Live-Protokolle für Nils, Definition of Done | Tester, Prüfer, Worker |
| `07_Verteilung_Updates_Betrieb.md` | privates Repo + CI, Release-Kanal, unsigniert auf Win/Mac, Updates, Notbremse `notice.json`, Freunde-Paket, Support, Saisonbetrieb, Portfolio | Orchestrator, Integrator |
| `08_Etappen_und_Abnahme.md` | **Bauplan im Fat-Man-Format**: Etappen T0–T9 mit Abnahme-Belegen, Meilensteine M1–M6, Freigaben, Risiken, Zeitanker | Orchestrator, Taskmanager |
| `09_Recht_Risiko_Fairness.md` | WU-Regeln, Risikoeinschätzung, verbindliche Gestaltungsregeln, Datenschutz, Textvorlagen (Einwilligung, Datenschutz, Haftung), Fairness | Orchestrator, alle |
| `10_Entscheidungen_und_offene_Fragen.md` | Nils' Entscheidungen, Vorschläge D-001…D-007, offene Spike-Fragen S-01…S-09, Entscheidungsrahmen Stufe 1/2/3 | Orchestrator |
| `11_Fat_Man_Einrichtung.md` | **Team-Besetzung**: Rollen, Modelle, Konten je Rolle, Grenzen, Verbrauchsschätzung, Umbesetzung für M3, Start-Anleitung, Fragen in der App beantworten | Nils, Orchestrator, Taskmanager |
| `Anhang_Wettbewerb_und_Quellen.md` | Konkurrenten im Detail, Open-Source-Bots mit Lizenzen, alle Quellen | bei Bedarf |
| `fat-man-vorlagen/` | `projektbrief.md`, `zielvertrag-v001.entwurf.json` (32 AC, 6 Meilensteine), `projektregeln.md` (P-001…P-013), `startauftrag-orchestrator.txt`, `plan-uebernehmen.cmd/.sh`, **`fat-man-vorbereiten.cmd/.sh`** (Codex-Denktiefe, Regeln, Commit vor dem Start), **`helfer-chat-start.md` + `fat-man-waechter.sh`** (Fragen von Fat Man in einem App-Chat) | Nils, Orchestrator |

**Leseweg fürs Team:** Orchestrator alles in Nummernfolge · Worker 02 → 04 → 03 → 06 (+ 05 bei UI) · Prüfer 04 (Leitplanken) → 06 → 02 · Tester 06 → 05.

---

## Das Wichtigste in zwölf Zeilen (für Agenten)

1. LPIS-Login läuft seit 2026 über Keycloak (`bach-id.wu.ac.at`) → Microsoft Entra **mit Pflicht-2FA**. Passwort-Bots sind tot → Nutzer loggt sich selbst im eingebetteten Chromium ein; „Angemeldet bleiben" ermöglicht stillen Re-Login.
2. Die LPIS-Session steckt im URL-Pfad (`/kdcs/<instance>/<session>/`) und läuft nach ~30 min ab → stabile IDs speichern, URLs nach jedem Login neu auflösen; frischer Login ~10 min vor Öffnung.
3. **Nur eine LPIS-Session pro Account** – parallel am Handy öffnen wirft den Bot raus.
4. Formulare tragen pro Seitenaufruf Zufallsfelder → **immer echter Klick auf frisch geladener Seite**, nie selbst gebaute Requests (L1).
5. Vor der Öffnung ist `anmelden` im DOM, aber `disabled`; Freischaltung zur vollen Minute der **LPIS-Serveruhr** (meist 14:00).
6. Uhrabgleich: SNTP `timeserver.wu.ac.at` + HTTP-`Date`-Schranken von LPIS (Serveruhr = Autorität); Feuer: `opensAt − offset − RTT/2 + Unsicherheit + 20 ms`.
7. Plätze sind in Sekunden weg; LPIS antwortet zur Öffnung langsam (Sekunden) → präzise zielen statt Dauerfeuer; Retries 0,15 s nur 2 s lang, dann Backoff.
8. Zu später Klick ⇒ Warteliste statt Fehler → Alert-Text auswerten; Fixplatz storniert Wartelisten im Planpunkt (WU-Regel).
9. Die Fat-Man-Sandbox erreicht nur npm/PyPI: **kein echtes LPIS fürs Team** → Fake-LPIS + Fake-Uhr + synthetische Fixtures, deren Struktur im Rundweg dem anonymen Erkundungsexport entspricht (D-093, D-152); Live nur durch Nils.
10. Architektur: reiner Kern (`src/core`) hinter Ports; `PageAdapter` einmal Electron (Produktion), einmal Playwright (Tests in Ubuntu).
11. Electron-Binary/Installer nur auf CI/Windows (`ELECTRON_SKIP_BINARY_DOWNLOAD=1` in der Sandbox); Pakete nur aus der freigegebenen Liste.
12. Verteilung: privates Repo, GitHub Actions baut NSIS (Win x64) + DMG (Mac arm64), unsigniert; Release-Kanal + `notice.json`-Notbremse.

---

## Konventionen

- **MUSS / SOLL / KANN** = Version 1.0 / 1.1 / später. **Empfehlung** = Fat Man darf mit Begründung abweichen (Stufe 1, `decisions.md`).
- **✅ belegt · 🟡 Einzelquelle · ❓ unbekannt** (in `02_…`).
- **Stufen** wie bei Fat Man: 1 technische Wahl (Team), 2 Ziel/Kriterien/Leitplanken (Nils), 3 Veröffentlichen/Kaufen/Pakete/Secrets/echtes LPIS (Nils).
- Kennungen: `F-xx` Funktion · `AC-xx` Akzeptanzkriterium · `L1–L6` Leitplanke · `S-xx` Spike-Frage · `S01–S26` Test-Szenario · `D-xxx` Entscheidung · `P-xxx` Projektregel · `T0–T9` Etappe · `M1–M6` Meilenstein.
- Sprache: Texte und Doku Deutsch, Code-Bezeichner Englisch.
