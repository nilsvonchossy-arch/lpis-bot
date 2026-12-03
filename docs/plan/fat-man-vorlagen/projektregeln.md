# Projektregeln für `~/projekte/lpis-bot/CLAUDE.md`

> Vorschlag. Nach Nils' Freigabe in den Abschnitt „Projektspezifische Regeln" übernehmen. `P-000` schreibt der Leitstand beim Teamstart (Kontingent-Grenzen) – daher beginnen diese Regeln bei `P-001`.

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

Besetzungsregeln (aus `docs/plan/11_Fat_Man_Einrichtung.md`, Stand 03.12.2026):

- **P-011 Grenzen je Konto.** Keine neuen Aufträge an Rollen eines Kontos ab 85 % im Wochenfenster (zusätzlich zu P-000). Claude Konto 1 (worker-2) nur unter 70 % im 5-Stunden-Fenster und unter 75 % im Wochenfenster (Nils nutzt das Konto nebenher); darüber pausiert worker-2, seine Aufträge gehen an worker-1. Claude Konto 2: Steigt es über 70 % im Wochenfenster, schlägt der Taskmanager Nils vor, ihn beim nächsten Neustart auf Sonnet zu stellen.
- **P-012 Arbeitsteilung der Worker.** Kernlogik bevorzugt an worker-2 (Claude Opus): Anmelde-Engine, Timing/Uhrabgleich, Zustandsautomaten, Session-Erholung, Electron-Sicherheit. Grundlast an worker-1 (Codex): Fake-LPIS, Parser/Fixtures, CI/Build, Tests, Doku. Ist worker-2 pausiert oder Konto 1 über der Grenze, übernimmt worker-1; kein Auftrag wartet länger als 30 Minuten auf worker-2.
- **P-013 Zentrale schützen.** Claude Konto 2 trägt nur Orchestrator und Taskmanager; zusätzliche Rollen dort nur nach Rückfrage bei Nils (Stufe 2). Antigravity ist Reserve und wird nicht gestartet: nur bei erschöpftem Codex nach Rückfrage bei Nils, dann nur Gemini-Modelle und nur Aufträge, auf die niemand wartet.
