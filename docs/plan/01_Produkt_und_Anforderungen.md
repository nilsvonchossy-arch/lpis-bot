# 01 – Produkt und Anforderungen

## 1. Worum es geht (Elevator Pitch)

Eine Desktop-App für Windows und Mac, die WU-Studierende **auf die Millisekunde genau** für ihre Wunsch-LVs in LPIS anmeldet – mehrere Kurse gleichzeitig, jeweils mit Ausweichgruppen und Wartelistenregel. Der Nutzer loggt sich einmal selbst im echten WU-Fenster ein, wählt seine Kurse aus seinem Studienplan, schaltet scharf – und die App erledigt den Rest: Uhrabgleich mit der WU, frischer Login vor der Öffnung, Klick zur richtigen Zeit, Ergebnis aufs Handy.

**Arbeitstitel:** „LPIS Bot" (Ordnername). Der Name ist am Markt belegt (lpisbot.app) – Vorschlag für den Produktnamen: **„Platzhirsch"** (Platz + Hirsch; Entscheidung bei Nils, siehe `10_…`). Im Code `lpis-bot` als neutraler Projektname.

## 2. Für wen

| Nutzer | Merkmale | Folge |
|---|---|---|
| **Nils** (Besitzer) | baut mit Fat Man, nutzt die App selbst, betreut Freunde | Diagnose-Werkzeuge, saubere Releases, Portfolio-taugliches Repo |
| **Freunde** (5–30 Personen) | WU-Studierende, Windows **und** Mac (Apple Silicon), nicht technisch | Doppelklick-Installer, Anleitung mit Bildern, verständliche Sprache, keine Konsole |
| (später) Austauschstudierende | Englisch, PC evtl. in anderer Zeitzone | Englisch als Umschalter, Zeiten immer in Wiener Zeit anzeigen |

Kein öffentliches Produkt, keine Bezahlfunktion. **Qualitätsanspruch: wie ein kommerzielles Produkt.**

## 3. Das Problem heute

- Begehrte Gruppen verlieren **über ein Drittel der Plätze in den ersten 2 Sekunden** (WiSe 2026).
- PC-Uhren gehen oft **0,5 s und mehr** falsch; wer nach der eigenen Uhr klickt, ist zu spät oder zu früh (gesperrte Seite → eine Antwortzeit verloren).
- Menschen reagieren langsam, verklicken sich, verwechseln Gruppen; Stress zur Prüfungszeit.
- LPIS ist zur Öffnungssekunde langsam; die Login-Session läuft nach ~30 min ab; seit 2026 2FA-Login.
- Kommerzielle Bots kosten 9–15 € **pro Anmeldung**; manche speichern das Passwort auf fremden Servern.

## 4. Produktprinzipien (gelten für jede Entscheidung)

1. **Vertrauen vor Funktion.** Der Nutzer loggt sich selbst im echten WU-Fenster ein. Die App sieht nie ein Passwort und schickt nichts an fremde Server.
2. **Wie ein Mensch, nur schneller.** Seite neu laden, echten Button klicken – nichts, was ein Mensch nicht auch könnte. Sanft zu LPIS.
3. **Ehrlich.** Keine Erfolgsversprechen. Klare Ergebnisse: Fixplatz, Warteliste (Position), fehlgeschlagen, unklar – mit LPIS-Originaltext.
4. **Laut statt still.** Jedes Problem (ausgeloggt, Layout geändert, Uhr unsicher, Laptop im Akku) wird früh, sichtbar und hörbar gemeldet – mit genau einer nächsten Handlung.
5. **Vorher prüfen können.** Prüflauf gegen das echte LPIS (klickt nie) und Trockenlauf gegen einen lokalen Übungs-LPIS.
6. **Einfach für Laien, präzise für Kenner.** Standardwerte, die funktionieren; Details (Offset, Latenz, Timeline) für Neugierige sichtbar.
7. **Robust gegen LPIS-Änderungen.** Parser an einer Stelle, Prüflauf vor jeder Saison, Hinweis an alle Nutzer, schnelles Update.

## 5. User Stories (Auswahl, priorisiert)

1. Als Studentin will ich mich **einmal** mit WU-Login und 2FA anmelden und danach nicht vor jeder Anmeldung wieder, damit ich nicht 20 Minuten vorher am Laptop sitzen muss.
2. Als Student will ich meine Kurse **aus meinem Studienplan auswählen** (mit Lehrenden, freien Plätzen, Öffnungszeit), statt LV-Nummern abzutippen.
3. Als Studentin will ich pro Kurs **mehrere Gruppen in Wunschreihenfolge** festlegen, damit ich bei einer vollen Gruppe automatisch die nächste bekomme.
4. Als Student will ich festlegen, **ob und auf welche Warteliste** ich will, wenn alles voll ist.
5. Als Studentin will ich **mehrere Kurse gleichzeitig** zur selben Öffnung anmelden.
6. Als Student will ich **vorher sicher sein**, dass alles passt (Prüflauf: Login ok, Gruppen erkannt, Zeit gelesen, Uhr stabil).
7. Als Studentin will ich **auf dem Handy erfahren**, ob es geklappt hat, auch wenn ich nicht am Laptop sitze.
8. Als Student will ich **live sehen**, was passiert, und danach nachvollziehen können, wann was geschah.
9. Als Studentin will ich nach einer Warteliste **automatisch nachrücken**, wenn sich jemand abmeldet (Platz-Wächter).
10. Als Student will ich mich auch für **Prüfungen (LVP)** zum Fristbeginn anmelden.
11. Als Nils will ich Freunden einen **Download-Link** schicken; Updates sollen von selbst kommen.
12. Als Nils will ich bei Problemen eines Freundes einen **anonymisierten Diagnosebericht** bekommen.

## 6. Funktionsumfang (MoSCoW)

IDs werden im Zielvertrag (`fat-man-vorlagen/zielvertrag-v001.entwurf.json`) als Akzeptanzkriterien wieder aufgegriffen.

### MUSS (v1.0)
| ID | Funktion | Kurzbeschreibung |
|---|---|---|
| F-01 | **Onboarding** | Willkommen → Hinweis & Einwilligung (Risiken, „nicht von der WU") → WU-Login → Studienplan laden. ≤ 5 min für Laien. |
| F-02 | **WU-Login im echten Fenster** | Eigenes Login-Fenster mit Host-Anzeige + Schloss, Hinweis „Du loggst dich direkt bei der WU ein". 2FA durch Nutzer. „Angemeldet bleiben" empfehlen. |
| F-03 | **Stiller Re-Login** | Vor jeder Öffnung frischer Login ohne Nutzeraktion, solange die Microsoft-Session gilt; sonst rechtzeitig (≥ 30 min vorher) Alarm. |
| F-04 | **Studienplan-Browser** | Studium wählen, Planpunkte als Baum mit Suche, je Planpunkt alle Gruppen (Nr., Lehrende, frei/gesamt, Warteliste, Öffnung, Status). Aktualisieren-Knopf. |
| F-05 | **Anmeldeaufträge** | Pro Planpunkt: Gruppen per Drag & Drop reihen, Wartelistenregel (`firstChoice` / `inOrder` / `none`), Öffnungszeit automatisch oder manuell, Klartext-Zusammenfassung. |
| F-06 | **Mehrere Aufträge parallel** | Bis zu 10 gleichzeitig, auch zur selben Sekunde; Validierung „ein Auftrag pro Planpunkt". |
| F-07 | **Präzises Timing** | Uhrabgleich (WU-NTP + LPIS-Serveruhr + Fallbacks), monotone Uhr, Ankunft nach Ankunftsstrategie (04 §4.4: Vorlauf wie von Hand oder ≈ +20 ms nach Öffnung), Re-Sync 45 s vorher. |
| F-08 | **Anmelde-Engine** | Reload + echter Klick, Gruppenwahl, Retries mit Backoff, Ergebnisklassifikation, Logout-Erholung (siehe `04_…`). |
| F-09 | **„Jetzt anmelden"** | Wenn die Anmeldung schon offen ist (Add & Drop): sofortiger Versuch mit derselben Logik. |
| F-10 | **Dashboard & Live-Status** | Countdown (ms), Session-Status, Uhrstatus (Abweichung, Quelle), Auftragskarten mit Zustand, verständliches Protokoll. |
| F-11 | **Benachrichtigungen (lokal)** | OS-Benachrichtigung + Ton bei Ergebnis und bei Problemen; Fenster nach vorne bei Alarm. |
| F-12 | **Prüflauf** | Gegen echtes LPIS, klickt nie; Bericht je Auftrag „geprüft ✓" oder konkretes Problem. |
| F-13 | **Trockenlauf** | Eingebauter Fake-LPIS (nur 127.0.0.1), Öffnung in 60 s, kompletter Ablauf mit den eigenen Aufträgen. |
| F-14 | **Wach bleiben** | Standby-Sperre während scharf, Akku-/Netzwarnungen, Tray-Betrieb, Schließen-Warnung, Aufwachen → Re-Sync. |
| F-15 | **Ergebnis & Verlauf** | Ergebnis je Auftrag mit LPIS-Originaltext und Zeitstrahl; Verlauf der Läufe. |
| F-16 | **Daten & Privatsphäre** | Alles lokal, „Alle Daten löschen", „Von WU abmelden", keine Telemetrie, Datenschutzhinweis in der App. |
| F-17 | **Installer & Updates** | Windows (NSIS, x64) und macOS (DMG, Apple Silicon); Update-Prüfung beim Start; Auto-Update auf Windows (siehe `07_…`). |
| F-18 | **Diagnose-Export** | Auf Knopfdruck, lokal, anonymisiert; optional mit HTML-Snapshots. |
| F-19 | **Hilfe** | Kurze FAQ, Fehlerbehebungstabelle, Glossar (Planpunkt, Gruppe, Warteliste …), Link auf die WU-Aussage zu Fremdtools. |

### SOLL (v1.1 – direkt nach v1.0)
| ID | Funktion | Kurzbeschreibung |
|---|---|---|
| F-20 | **Prüfungsanmeldung (LVP)** | Gleiche Engine für die `GP`-Seiten (nach Spike). Warnung zu Abmeldefristen/Sperren. Wird zu MUSS, falls die Seite strukturgleich ist. |
| F-21 | **Platz-Wächter** | Nach der Öffnung sanft beobachten (≥ 30 s Intervall) und bei frei werdendem Platz anmelden; WU-Regel „Anmeldung storniert Wartelisten im Planpunkt" explizit abfragen. |
| F-22 | **Handy-Push** | Ergebnis/Alarm aufs Handy über **ntfy** (zufälliges privates Topic, keine Registrierung) oder Telegram-Bot; Test-Knopf. |
| F-23 | **Race-Erholung** | Klick landet wegen Wettlauf auf Warteliste, andere Wunschgruppe noch frei → dort anmelden (nach Spike S-07). |
| F-24 | **Kalender-Export** | `.ics` mit Anmeldestarts (Erinnerung „App scharf schalten") und optional LV-Terminen. |
| F-25 | **Englisch** | Umschalter DE/EN. |
| F-26 | **Nummerneingabe** | Anmeldung über LV-Nummer für Wahlfächer (nach Spike). |

### KANN (später)
| ID | Funktion |
|---|---|
| F-27 | Stundenplan-Konfliktprüfung (Termine aus VVZ) |
| F-28 | Tauschbörse-Unterstützung (Tauschanfrage stellen) |
| F-29 | Mehrere Profile (z. B. zweiter WU-Account auf demselben Rechner, eigene Partition) |
| F-30 | Studien-Extras (ECTS, Notenschnitt aus der Notenseite `NT`) – Semestria lockt damit Nutzer |
| F-31 | Statistik „wie schnell waren Plätze weg" aus eigenen Timelines |

## 7. Ausdrücklich NICHT (Nicht-Ziele)

- ❌ Kein Server, keine Cloud, kein Konto beim Entwickler. Keine Weitergabe von Daten an Dritte.
- ❌ Keine Speicherung von WU-Passwörtern; kein Automatisieren der Passwort-/2FA-Eingabe.
- ❌ Kein „Direktschuss" (vorab geladene/deaktivierte Formulare absenden), keine selbst gebauten Requests, kein Umgehen von Sicherheitsabfragen.
- ❌ Kein Dauerfeuer/Hämmern auf LPIS; keine Mehrfach-Sessions; kein Headless-Betrieb im Produkt.
- ❌ Kein Abmelden/Austragen durch die App.
- ❌ Keine SBWL/Spezialisierungs-Anmeldung über myWU (anderes System).
- ❌ Keine Bezahlfunktion, keine Lizenzschlüssel, kein öffentliches Marketing.
- ❌ Keine WU-Logos oder WU-Branding (Markenrecht, Verwechslungsgefahr).

## 8. Messbare Erfolgskriterien

| Kriterium | Ziel | Prüfweg |
|---|---|---|
| Treffgenauigkeit | Der Reload kommt bei PC-Uhrfehler bis ±2 s und RTT 20–200 ms im Zielfenster an (95 % der Läufe): S01–S04 mit `arrivalOffset` +0,02 s **0–60 ms nach der Server-Öffnung** (wie v001); Stichprobe mit −2 s **0–60 ms nach dem Sollzeitpunkt (Server-Öffnung + arrivalOffset)**; S03 jeweils 0–150 ms (AC-06, zielvertrag-v002, D-350, D-353) | Integrationstest mit Fake-Uhr/Fake-Latenz, Messung am Fake-LPIS-Zähler |
| Gleichzeitigkeit | 5 Aufträge zur selben Sekunde: Abstand der Dispatches ≤ 10 ms | Integrationstest |
| Robustheit | 0 Abstürze in 50 Trockenläufen mit Störungen (Logout, Warteseite, langsame Antworten, volle Gruppen) | Szenario-Suite |
| Ehrlichkeit | Ergebnisklassifikation stimmt in 100 % der Fixture-Fälle (Fixplatz/Warteliste/bereits/Fehler) | Unit-Tests mit Rundweg-Fixtures |
| Laienfreundlich | Freund ohne Hilfe: Installation bis „scharf" in ≤ 10 min (inkl. Sicherheitswarnung umgehen) | Beta-Test mit 2–3 Freunden, protokolliert |
| Live-Bewährung | Ein echter Lauf mit ≥ 1 begehrtem Kurs: Klick + Ergebnis korrekt erkannt, Timeline plausibel | Nachweis nach echtem Anmeldefenster |
| Sanftheit | ≤ 15 Seitenaufrufe pro Auftrag in den ersten 10 s nach Öffnung; Keepalive ≥ 120 s | Zählung im Fake-LPIS |

## 9. Messlatte Wettbewerb (Kurzfassung – Details im Anhang)

| | wubot.at | lpisbot.app | Semestria | LPIS Ninja | **Unser Ziel** |
|---|---|---|---|---|---|
| Form | Desktop Win/Mac | Desktop Win/Mac (AS) | Desktop Win/Mac | Cloud (eingestellt) | Desktop Win/Mac (AS) |
| WU-Login | Zugangsdaten lokal „verschlüsselt" | eingebettetes Fenster, nur Cookies | eingebauter Browser | Passwort auf Server | eingebettetes Fenster, nur Cookies |
| Auto-Re-Login | ? | ✅ | ❌ | – | ✅ |
| Uhrabgleich WU | ? | ✅ | ❌ | ❌ | ✅ + LPIS-Serveruhr |
| Ausweichgruppen | ? | ✅ (bis 30 LVs) | 🟡 | ✅ | ✅ |
| Wartelistenregel | ? | ✅ | 🟡 | 🟡 | ✅ inkl. mehrere WL |
| Prüflauf / Trockenlauf | ❌ | ❌ | ❌ | ❌ | ✅ / ✅ |
| Platz-Wächter | ❌ | ❌ | ❌ | ❌ | ✅ (v1.1) |
| Prüfungsanmeldung | „Prüfungen" erwähnt | ❌ | ❌ | ❌ | ✅ (v1.1) |
| Handy-Push | ❌ | ❌ | ❌ | E-Mail | ✅ (v1.1) |
| Timeline/Transparenz | Live-Status | Log | Aktivitätslog | – | Live-Ansicht + Zeitstrahl |
| Preis | 49,99 € + 12–15 €/Anmeldung | 9–12 €/Anmeldung | Token | 12–15 € | kostenlos (Freunde) |

**Unsere Unterscheidungsmerkmale:** Prüflauf + Trockenlauf (Vertrauen), Platz-Wächter, Prüfungsanmeldung, Handy-Push, Live-Ansicht mit Zeitstrahl, doppelter Uhrabgleich (NTP + LPIS-Serveruhr).
