# Anhang – Wettbewerb und Quellen

## A. Kommerzielle Anbieter (Stand 03.12.2026, laut eigenen Websites)

### wubot.at (Vorbild aus dem Auftrag)
- Betreiber: Arian International Consulting s.r.o. (Bratislava, SK). „Nicht verbunden mit der Wirtschaftsuniversität Wien."
- Desktop-App macOS + Windows, Download-Link per E-Mail nach Kauf. Ablauf: herunterladen, Zugangsdaten eingeben, im Dashboard Veranstaltung wählen (Kurse, Prüfungen), aktivieren, „Halte die Software beim Kursstart geöffnet und sieh live zu".
- Zugangsdaten (Matrikelnummer, Passwort) laut Datenschutz **lokal verschlüsselt** gespeichert; Methode nicht beschrieben. (Mit der SSO-/2FA-Umstellung 2026 kann reine Passworteingabe nicht mehr genügen.)
- Preis: Paket 49,99 € inkl. Lizenz + 3 Credits; Nachkauf 15 € (1), 40 € (3), 60 € (5); Credit nur bei Erfolg; Credits verfallen nach 36 Monaten.
- Werbeaussagen ohne Beleg: „10X schneller", „> 95 % Erfolgsquote", „40+ Studenten", „nicht nachverfolgbar". Kaum technische Details.

### lpisbot.app
- Betreiber: Hüttinger Digital e.U. (AT). Desktop Windows 10/11 x64 + macOS 12+ **nur Apple Silicon**, v0.8.37, ~86 MB.
- Eingebettetes WU-Login-Fenster; App liest keine Eingabefelder, speichert nur wu.ac.at-Session-Cookies lokal (DPAPI/Keychain). **Meldet sich vor dem Start selbst frisch an.** Warnt: LPIS erlaubt nur eine Session.
- Bis 30 LVs je Versuch, Ausweichgruppen („Plan B ist eingebaut"), Wartelisten wählbar (kostenlos), Uhrabgleich mit WU-Zeitserver („Nie davor"), „höchstens etwa eine Anfrage pro Sekunde".
- Credits 12 € / 3 für 30 € / 5 für 45 €, nur bei Fixplatz verbraucht, automatische Rückerstattung; Empfehlungsprogramm.
- Windows-Installer **unsigniert** (SmartScreen-Anleitung), Mac **notarisiert**, SHA-256 veröffentlicht, Update-Prüfung alle 6 h ohne Auto-Installation, Diagnose-Export anonymisiert, keine Telemetrie. „Lebenszeichen" ~20 s vor Start an ihren Server.

### Semestria (semestria.at)
- Semestria e.U. (Wien). Desktop macOS (universal) + Windows, v0.4.1. Eingebauter Browser für WU-Login, Session bleibt lokal, Passwort wird nicht gelesen.
- Anmeldung nach LV-Nummer, Ersatz-LVs, Aktivitätsprotokoll („Botto"), Kalender-Integration (Google/Outlook/Apple, .ics), kostenlose Studien-Tools (ECTS, Notenschnitt, Prüfungs-Countdown), Token pro Aufgabe mit Rückerstattung bei Fehlschlag. Optionale Telemetrie (PostHog/Sentry).

### LPIS Ninja (lpisninja.at)
- Cloud-Web-App; speicherte das **WU-Passwort verschlüsselt auf dem Server**. Derzeit **nicht verfügbar**, „weil LPIS auf Login mit Microsoft umgestellt hat". E-Mail-Benachrichtigung, Semesterkalender. 15 € pro Credit.

### Lehren für uns
- Gewinnerform 2026: **lokale Desktop-App + eingebettetes Login + nur Cookies lokal**.
- Niemand bietet: Prüflauf, Trockenlauf, Platz-Wächter, Prüfungsanmeldung (außer Erwähnung bei wubot), Handy-Push, transparente Timeline.
- Ehrliche Formulierungen schaffen Vertrauen („Nein, das kann niemand versprechen" – lpisbot.app).

## B. Open-Source-Bots (für Technik und Ideen)

| Repo | Technik | Stand | Lizenz | Nutzen für uns |
|---|---|---|---|---|
| [discreteagent/wu-lpis-bot](https://github.com/discreteagent/wu-lpis-bot) | Python + Playwright, sichtbares Chrome, manueller Login | 09/2026, **live im WiSe 2026 erfolgreich** | **keine** → nur Ideen | Timing-Formel, Retry-Takt, Gruppenwahl, Logout-Erkennung |
| [LeonBinder/kursfix](https://github.com/LeonBinder/kursfix) | FastAPI + Svelte + Playwright, lokale Web-App, Fake-LPIS, Prüf-/Trockenlauf | 11/2026 | **keine** → nur Ideen | Architektur-Ideen, Fake-LPIS-Konzept, Recherche zu Sperrrisiko und Technik |
| [blueqwertz/wu-lpis-api](https://github.com/blueqwertz/wu-lpis-api) | Python requests/mechanize, **Microsoft-SSO mit 2FA** skriptbar, Cookie-Persistenz | 11/2026 | MIT | SSO-Kette, Studienplan-Parser, Erkenntnis `ESTSAUTHPERSISTENT` (Achtung: sendet Logs an Dritte – nicht übernehmen) |
| [alexanderhofstaetter/wu-lpis-api](https://github.com/alexanderhofstaetter/wu-lpis-api) | Python 2 + mechanize | 2020 | MIT | historische Seitenstruktur, Ur-Logik |
| [PreyMa/WU-LPIS-bot](https://github.com/PreyMa/WU-LPIS-bot) | Tampermonkey-Userscript | 2023 | MIT | Link-statt-Button-Fall, Latenz-Vorlauf |
| [MoritzRenkin/wu-lpis-automation](https://github.com/MoritzRenkin/wu-lpis-automation) | Selenium + GUI | 2022, deprecated | GPLv3 → kein Code | Nummerneingabe-Variante (verworfen) |
| [rafaelmohr/lpis-registration-script](https://github.com/rafaelmohr/lpis-registration-script) | Userscript | 2025 | – | Hinweis: LPIS unter Last deutlich langsamer |
| [nicospacez/WUstus](https://github.com/nicospacez/WUstus) | Chrome-Extension | 2025, „broken" | – | Button-Werte `anmelden`/`eintragen` |
| [schneiseb/LPIS-Bot](https://github.com/schneiseb/LPIS-Bot) | Node + Selenium | 2024 | – | Nummerneingabe-Pfad |

## C. Offizielle WU-Quellen

- LPIS-Anmeldesystem: https://www.wu.ac.at/studierende/studienorganisation/lpis-anmeldesystem (EN: https://www.wu.ac.at/en/students/getting-organized/lpis-registration-system)
- Termine und Fristen: https://www.wu.ac.at/studierende/studienorganisation/termine-und-fristen
- Incoming – Kursanmeldung: https://www.wu.ac.at/en/incoming-students/exchange-semester/academics (+ /tools-online-services, /faqs)
- IT-Richtlinien: https://www.wu.ac.at/it/services/account/manage/policy
- FAQ Einstieg Spezialisierung (Aussage zu WU-fremder Software): https://www.wu.ac.at/studierende/mein-studium/bachelorguide/bachelorguide-fuer-deutschsprachige-programme/einstieg-in-die-spezialisierung/faqs
- Kursverzeichnis (Teilnahmevoraussetzungen, Wartelistenregel): https://vvz.wu.ac.at
- LPIS: https://lpis.wu.ac.at/lpis · Zeitserver: `timeserver.wu.ac.at`

## D. Anbieter-Websites

- https://www.wubot.at/ (+ /datenschutz, /agbs, /impressum)
- https://www.lpisbot.app/ (+ /download, /datenschutz)
- https://semestria.at/ (+ /faq-en, /downloads, /datenschutz) · https://github.com/semestria-at/semestria-lpis-bot
- https://lpisninja.at/ (+ /info/datenschutz)

## E. Recht (Einordnung, siehe `09_…`)

- § 118a StGB: https://ris.bka.gv.at/eli/bgbl/1974/60/P118a/NOR40254197
- § 58, § 68 UG: https://ris.bka.gv.at/eli/bgbl/i/2002/120/P58/NOR40261560 · https://ris.bka.gv.at/eli/bgbl/i/2002/120/P68/NOR40261569
- Ausführliche Recherche: `LeonBinder/kursfix/reports/LPIS Automatisierung Sperrrisiko WU.md` (Nov. 2026)
