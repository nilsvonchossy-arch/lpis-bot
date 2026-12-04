# lpis-bot – Einstieg für Claude-Sitzungen

Projektkennung: `lpis-bot` · angelegt 2026-12-03 aus der Rollenbibliothek v2.0.0-dev.

Lies beim Start ausdrücklich:
1. `docs/agenten/projektbrief.md`
2. den aktuell freigegebenen Zielvertrag `docs/agenten/zielvertrag-vNNN.json` (nur gültig mit `"status": "approved"`; noch keiner → Skill `goal-engine`)
3. den Live-Zustand im Steuerordner `/home/nilsvc/projekte/lpis-bot-control` (`status.md`, `tasks.json`, `decisions.md`, `entscheidungen-offen.md`). Diese Dateien schreibt nur der Taskmanager.

Regelstand: Grundregeln der Bibliothek (in deiner Rollenanweisung) plus projektspezifische Regeln unten. Bestätige gelesene Versionen; fehlt etwas, melde es konkret.

## Projektspezifische Regeln
- **P-000 Kontingent (Leitstand, 2026-12-03):** Keine neuen Aufträge an Rollen eines Kontos ab 90 % im 5-Stunden-Fenster; Stufe 2 ab 90 % im 5-Stunden-Fenster oder ab 85 % im Wochenfenster auf allen Konten mit Rollen. Ersetzt die Schwellen aus Grundregel 16 für dieses Projekt. Laufende Arbeit wird nicht abgebrochen.
- **P-001 Kein echtes LPIS.** Keine Rolle sendet Anfragen an `lpis.wu.ac.at`, `*.wu.ac.at`, Microsoft-Login oder `timeserver.wu.ac.at` (die Sandbox verhindert es ohnehin). Entwicklung und Tests nur gegen `fakelpis/`, Fake-Uhr und Fixtures in `tests/fixtures/lpis/`. Live-Läufe macht ausschließlich Nils.
- **P-002 Leitplanken sind Pflicht.** L1 echter Klick auf frisch geladener Seite (keine selbst gebauten Requests, kein Direktschuss) · L2 nie abmelden/austragen/`WLDEL` · L3 sanft (ein Request je Versuch und Tab, Burst nur 2 s, Backoff, Obergrenzen) · L4 kein Passwortzugriff · L5 laut scheitern · L6 ein Auftrag je Planpunkt. Der Prüfer prüft L1–L6 bei jeder Engine-Änderung ausdrücklich.
- **P-003 Keine personenbezogenen Daten im Repo.** Fixtures nur anonymisiert (Name, Matrikelnummer, E-Mail, Session-Pfad ersetzt); der Prüfer kontrolliert jede neue Fixture. Keine echten Namen in Screenshots (nur Demo-Daten).
- **P-004 Eine Stelle je Sache.** LPIS-Selektoren und DOM-Skripte nur in `src/core/lpis/`; Benutzertexte nur in `src/renderer/texte.ts`; Zeit-/Retry-Parameter nur in der zentralen Konfiguration.
- **P-005 Saubere Schichten.** `src/core` importiert nichts aus `adapters/`, `main/`, `renderer/`, kein Electron, kein Playwright, kein Netz (Import-Test in der CI).
- **P-006 Fremdcode.** Kein Code aus Repos ohne Lizenz (`LeonBinder/kursfix`, `discreteagent/wu-lpis-bot`) oder unter GPL (`MoritzRenkin/wu-lpis-automation`) – nur Ideen. MIT-Code (hofstaetter, blueqwertz, PreyMa) nur mit Lizenzhinweis in `THIRD_PARTY_NOTICES.md`.
- **P-007 Pakete.** Nur die freigegebene Liste (`docs/plan/03_Architektur_und_Tech_Stack.md` §7.1). Jedes weitere Paket: Stufe 3, Anfrage an Nils mit Name, Zweck, Quelle, Größe.
- **P-008 Electron in der Sandbox.** Installation mit `ELECTRON_SKIP_BINARY_DOWNLOAD=1`; Electron-Läufe und Installer nur auf CI (GitHub Actions) bzw. Nils' Windows-Rechner.
- **P-009 Zeit.** Engine rechnet auf der monotonen Engine-Uhr; Anzeigen immer in `Europe/Vienna`.
- **P-010 Live-Proben sicher.** Anleitungen für Nils dürfen echte Klicks nur für LVs/Prüfungen vorsehen, die er wirklich will; Prüfungsanmeldungen nie zu Testzwecken (Abmeldefristen/Sperren).
- **P-011 Grenzen je Konto** (geändert 2026-12-04, E-014). Keine neuen Aufträge an Rollen eines Kontos ab 85 % im Wochenfenster (zusätzlich zu P-000). Claude Konto 1 ist bis Di 08.12.2026 12:00 für Nils frei, keine Rolle läuft dort. Claude Konto 2: worker-2 bekommt Aufträge nur unter 60 % im 5-Stunden-Fenster und unter 60 % im Wochenfenster; Orchestrator und Taskmanager laufen bis 85 %. Steigt Konto 2 über 50 % im Wochenfenster, wird worker-2 beim nächsten Neustart auf Sonnet gestellt. Codex: Arbeitsgrenze 60 % im 5-Stunden-Fenster, Aufträge nacheinander (D-064).
- **P-012 Arbeitsteilung der Worker** (geändert 2026-12-04, E-014). worker-1 (Codex): Kernlogik und Grundlast. worker-2 (Claude Konto 2, Opus): Browser- und Loopback-Tests, echte Merges, Gegenprüfung von Codex-Code (Regel 19), kleine Claude-Aufträge. worker-3 (Antigravity): Backup für kleine Aufträge, wenn Codex leer ist.
- **P-013 Zentrale schützen** (geändert 2026-12-04, E-014). Claude Konto 2 trägt Orchestrator, Taskmanager und worker-2; weitere Rollen dort nur nach Rückfrage bei Nils (Stufe 2). Antigravity läuft als worker-3: Aufträge mit Ausführung (Tests, Skripte, Builds) erst, wenn belegt ist, dass er in einer Sandbox ohne Zugriff auf `*.wu.ac.at` läuft (P-001); bis dahin nur Aufträge ohne Ausführung. Sein Verbrauch gilt bis zur ersten Messung als über der Schwelle. Seine Arbeit prüft worker-2 oder der Prüfer.

## Prüfprofil (node)
- `npm test` / `node --test`, Linter und Typpruefung des Projekts.
