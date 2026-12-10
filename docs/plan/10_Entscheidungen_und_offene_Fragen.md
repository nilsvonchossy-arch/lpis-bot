# 10 – Entscheidungen und offene Fragen

## 1. Bereits entschieden (Nils, 03.12.2026)

| Kennung | Entscheidung | Wortlaut/Quelle |
|---|---|---|
| N-1 | Verteilung **nur im Freundeskreis** | Antwort im Chat 03.12. |
| N-2 | **Privates GitHub-Repo** (zum Herzeigen bei Bewerbungsgesprächen) | „ein privates repo wäre trotzdem cool, damit ich das Projekt auch herzeigen kann bei Job Interviews" |
| N-3 | Zielsysteme **Windows + Mac (Apple Silicon)** | Antwort im Chat 03.12. |
| N-4 | **Kein Budget für Code-Signing** (unsigniert, mit Anleitung) | Antwort im Chat 03.12. |
| N-5 | Gebaut wird von **Fat Man** (`C:\dev\fat-man`) | Antwort im Chat 03.12. |
| N-6 | Qualitätsanspruch **kommerzielles Niveau**, nicht kommerziell vertrieben | Auftrag |

## 2. Vorgeschlagene Entscheidungen (für Nils bzw. das Team)

### D-001 Grundform: Electron + TypeScript + React — Stufe 2 (Nils)
- **A (Empfehlung):** Electron. Eingebauter Chromium für 2FA-Login und echte Klicks, eine Sprache, Kern in der Fat-Man-Sandbox testbar. Nachteil: ~100 MB Installer.
- B: Tauri – kleiner, aber WebView-Unterschiede Win/Mac, Rust nötig, weniger Kontrolle über Cookies/Tabs.
- C: Python + Playwright – erprobt, aber für Laien schwer zu verteilen.
- Rücknahme: Dank Port-Architektur bleibt der Kern (`src/core`) bei einem Wechsel erhalten.

### D-002 Release-Kanal — Stufe 3 (Nils)
- **A (Empfehlung):** zweites, nicht verlinktes Releases-Repo nur mit Installern → Auto-Update auf Windows.
- B: OneDrive-Ordner + Update-Hinweis → am privatesten, Updates manuell.
- Details `07_…` §2. Rücknahme: Wechsel jederzeit über `publish`-Konfiguration.

### D-003 Produktname — Stufe 2 (Nils)
- „LPIS Bot" ist am Markt belegt (lpisbot.app). Vorschläge: **Platzhirsch** (Empfehlung: einprägsam, Wortspiel Platz), Kursfuchs, Startblock, Punktlandung, Sekundenplatz.
- Regeln: kein „WU" im Namen, kein WU-Logo. Code-Projektname bleibt `lpis-bot`.

### D-004 Kein „Direktschuss" — Stufe 2 (Nils), Vorschlag: endgültig ausschließen
- Absenden vorab geladener/deaktivierter Formulare zur Öffnung würde eine Server-Antwortzeit sparen, ist aber unerprobt, auffällig und regel-/rechtlich deutlich schlechter darstellbar (`09_…`). Empfehlung: **nicht bauen**, auch nicht als versteckte Option.

### D-005 Prüfungsanmeldung in 1.0 oder 1.1 — Stufe 1 (Team, nach T0-2)
- Ist die `GP`-Seite strukturgleich zur LV-Seite (Tabelle `b3k-data`, `anmelden`-Buttons), kostet F-20 wenig → in 1.0 aufnehmen. Sonst 1.1.

### D-006 Handy-Push-Kanal (v1.1) — Stufe 1 (Team) mit Hinweis an Nils
- **A (Empfehlung):** ntfy (App am Handy installieren, zufälliges Topic per QR-Code übernehmen; keine Registrierung, kein Token).
- B: Telegram-Bot des Nutzers (Token-Eingabe, laienunfreundlicher).
- C: E-Mail (braucht SMTP-Zugang → nein).

### D-007 Wartelisten-Standard — Stufe 1 (Team)
- Vorschlag: Standard `firstChoice` + `preferSeatOverWaitlist = an` (sobald Spike S-07 bestätigt).

## 3. Offene technische Fragen (werden in T0-2 durch Nils' Erkundung beantwortet)

| # | Frage | Warum wichtig | Fallback, falls Antwort negativ |
|---|---|---|---|
| S-01 | Funktioniert der Microsoft-Login (inkl. Number Matching) in Electron mit gekürztem UA? | Kernidee | Plan B: installierten Chrome/Edge per CDP steuern |
| S-02 | Bleibt man mit „Angemeldet bleiben" über Neustarts eingeloggt? Wie lange? | stiller Re-Login (F-03) | Login 15–25 min vorher + Erinnerung |
| S-03 | LPIS-Session: Idle- oder absolute Dauer? Wirft ein Re-Login offene Tabs raus? | Keepalive/Preflight-Strategie | Preflight näher an die Öffnung legen |
| S-04 | Aktuelle HTML-Struktur Studienplan / LV-Seite / Prüfungsseite | Parser, Fake-LPIS | – (wird angepasst) |
| S-05 | Exakte Alert-Texte (Erfolg, Warteliste, bereits, Fehler) | Klassifikation | Regex-Listen breit halten, in T7 nachziehen |
| S-06 | JS-Dialoge beim Anmelden/Eintragen? | Dialog-Behandlung | CDP-Behandlung vorsorglich einbauen |
| S-07 | Ist `anmelden` einer anderen Gruppe klickbar, während man auf einer Warteliste desselben Planpunkts steht? | F-23 Race-Erholung | Funktion bleibt aus |
| S-08 | Struktur der Nummerneingabe | F-26 | Funktion später |
| S-09 | Welche Hosts lädt der Microsoft-Login (für die Navigations-Allowlist)? | Sicherheit | Allowlist großzügiger für `*.microsoftonline.com`, `*.msauth.net`, `*.msftauth.net`, `*.live.com` |
| S-10 | Reaktionszeiten von LPIS normal vs. zur Öffnung | Latenzmodell im Fake-LPIS, Sicherheitsmarge | Werte aus discreteagent/rafaelmohr (1–8 s zur Öffnung) annehmen, in T7 messen. Nils von Hand: 10–35 s (D-051) |
| S-11 | **Prüft LPIS „offen?“ bei Ankunft (H-B) oder beim Abarbeiten (H-A)?** (04 §4.4) | **größter Hebel für den Fixplatz:** Vorlauf wie von Hand oder exakte Ankunft | Arbeitshypothese H-A (Nils' Handerfahrung); im ersten echten Lauf Zustand der ersten Antwort messen und Standard nachjustieren |

### Entschieden: Ankunftsstrategie (Stufe 2, Nils 09.12.2026 23:22, D-348; ersetzt D-346 von 23:15)
- Frage war: Mit welchem Vorlauf schickt die App bei echten Läufen den Reload? Details und Begründung: 04 §4.4.
- Optionen waren: (a) 2 s Vorlauf wie von Hand · (b) 1 s · (c) +20 ms wie bisher · (d) Doppelstrategie (zwei Requests, braucht eine eng begrenzte Ausnahme von L3).
- **Entscheidung: (a) −2 s, Nils 09.12., D-348.** Standard `arrivalOffset` = −2 s. Je Auftrag von −3 s bis +20 ms einstellbar; (c) +20 ms bleibt als einstellbarer Wert je Auftrag (eigene Konstante `arrivalOffsetMax`). Zuerst hatte Nils (c) gewählt (D-346, 23:15) und das um 23:22 geändert. (d) ist nicht beauftragt; L3 bleibt unverändert. Kommt die Vorlauf-Antwort vor dem Anker gesperrt zurück, folgt der nächste Reload am Anker +20 ms (D-347 A3).
- Folge für den Vertrag: AC-06 („0–60 ms nach Öffnung“) passte nicht mehr zum Standard → E-079 an Nils (D-349). **Entschieden: E-079 (a), Nils 10.12.2026, D-350, präzisiert durch E-080 (a), D-353:** AC-06 ist Präzisionsprüfung. S01–S04 mit +20 ms: Ankunft 0–60 ms nach der Server-Öffnung (wie v001, alte Messtabellen bleiben gültig). Stichprobe mit −2 s: 0–60 ms nach dem Sollzeitpunkt Server-Öffnung + `arrivalOffset`. S03 jeweils 0–150 ms (zielvertrag-v002).
- Nachjustieren erst mit Messwerten aus einem echten Lauf (04 §4.4 Punkt 6, S-11); den Standard umzustellen bleibt Stufe 2.

## 4. Was Fat Man frei entscheiden darf (Stufe 1, mit `decisions.md`)

- Bibliotheksfreie Detailtechnik: State-Management, CSS-Ansatz, Komponentenstruktur, Build-Konfiguration, Testorganisation, Benennungen, Dateistruktur im Rahmen von `03_…` §3.
- Parameterwerte innerhalb der Leitplanken (z. B. Sicherheitsmarge 10–50 ms, Retry-Takt nie schneller als 0,15 s).
- Reihenfolge von Aufgaben innerhalb einer Etappe, Aufteilung auf Worker.
- Verbesserungen am Algorithmus, **sofern** L1–L6 eingehalten und mit Szenario-Tests belegt.
- Gestaltung (nach Sichtabnahme durch Nils).

## 5. Was Fat Man nicht allein entscheidet

- **Stufe 2 (nur Nils):** Leitplanken L1–L6, Grundform (Electron), Nicht-Ziele, Zielvertrag/Kriterien, Abbruch, Produktname.
- **Stufe 3 (nur Nils):** jedes neue Paket, Installationen, Push/Tag, Repos/Secrets, Releases und `notice.json`, **jeder Kontakt mit dem echten LPIS**, Kosten.
