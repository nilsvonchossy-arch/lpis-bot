# Projektbrief lpis-bot

- **Zweck:** Desktop-App (Windows + macOS Apple Silicon), die WU-Studierende zur Öffnung einer LPIS-Anmeldung millisekundengenau für ihre Wunsch-LVs anmeldet – mehrere Kurse gleichzeitig, mit Ausweichgruppen und Wartelistenregel; Login macht der Nutzer selbst im echten WU-Fenster (Microsoft-2FA), danach stiller Re-Login vor jeder Öffnung. Qualitätsanspruch: kommerzielles Niveau. Vollständiger Plan: `docs/plan/00_START_HIER.md`.
- **Nutzer:** Nils und sein Freundeskreis (5–30 WU-Studierende, nicht technisch, Windows und Mac Apple Silicon).
- **Nicht-Ziele:** kein Server/keine Cloud, keine Passwortspeicherung, kein Direktschuss/keine selbst gebauten Requests, kein Abmelden durch die App, kein Hämmern auf LPIS, keine SBWL/myWU-Anmeldung, keine Bezahlfunktion, kein öffentliches Angebot, kein WU-Branding (Details `docs/plan/01_Produkt_und_Anforderungen.md` §7).
- **Grenzen:** keine Veröffentlichung, keine Käufe, keine Installationen/Pakete ohne Nils' Freigabe (Paketliste `docs/plan/03_Architektur_und_Tech_Stack.md` §7.1); **kein Kontakt des Teams mit dem echten LPIS, WU-Login oder WU-Zeitserver** – nur Fake-LPIS, Fake-Uhr und anonymisierte Fixtures; keine personenbezogenen Daten im Repo; Leitplanken L1–L6 (`docs/plan/04_Anmelde_Engine.md`) sind Pflichtkriterien.
- **Steuerordner:** `~/projekte/lpis-bot-control`
- **Entscheidungen von Nils (03.12.2026):** nur Freundeskreis · privates GitHub-Repo (Portfolio) · Windows + Mac Apple Silicon · unsigniert (0 € Signing).
