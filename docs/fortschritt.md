# Fortschritt des LPIS-Bots

**Stand 18.12.2026 · `kandidat/engine` · `b5364c7` · D-362**

- **Was** – Die Desktop-App soll Studierende zur Öffnung der Anmeldung für gewünschte Lehrveranstaltungen (LV) in LPIS anmelden.
- **Kann** – In Tests liest die App Studienpläne, wählt Gruppen nach Wunschreihenfolge und wertet Anmeldeergebnisse aus. Der Import in der App fehlt noch.
- **Nie** – Die App darf keine Passwörter lesen, niemanden von einer LV abmelden und keine Anmeldeanfragen selbst bauen.
- **Womit** – Die App läuft lokal mit Electron und TypeScript auf Windows und macOS. Die Tests nutzen ein Übungs-LPIS und künstliche Testseiten.
- **Entscheidung** – Solange die echte Anmeldeschaltfläche nicht bestätigt ist, bleiben Live-Klicks gesperrt. Der erste echte Termin dient dann der Beobachtung. Die Anmeldung erfolgt von Hand (D-359, D-361).

## Fortschritt je Meilenstein

Jedes Akzeptanzkriterium (AC) zählt gleich viel. Erfüllt zählt 1 Punkt, teilweise 0,5 und offen 0. Wir teilen die Punktzahl durch die Anzahl der Kriterien und runden den Prozentwert auf eine Nachkommastelle.

| Meilenstein | Erfüllt | Teilweise | Offen | Fortschritt |
|---|---:|---:|---:|---:|
| M1 · Machbarkeit | 0 | 1 | 0 | **50,0 %** |
| M2 · Kern und Shell | 1 | 13 | 0 | **53,6 %** |
| M3 · Produkt | 0 | 8 | 2 | **40,0 %** |
| M4 · Teilen | 0 | 2 | 1 | **33,3 %** |
| M5 · Bewährung und 1.0 | 0 | 0 | 1 | **0,0 %** |
| M6 · Ausbau 1.1 | 0 | 0 | 7 | **0,0 %** |

Die Kriterien folgen dem [Zielvertrag v002](agenten/zielvertrag-v002.json). Für M1–M4 gilt der Codex-Abgleich vom 18.12.2026 (`bau-lb-ac-stand-2026-12-18.md`) mit den Ergänzungen aus D-357 bis D-361. Bei offenen Kriterien bezeichnet der Beleg die Vorgabe oder einen vorhandenen Vorversuch.

## M1 · Machbarkeit

| AC | Kriterium | Status | Beleg | Was fehlt |
|---|---|---|---|---|
| AC-25 | Baukette, LPIS-Erkundung und Treffgenauigkeit nachweisen | teilweise | `LB-T0-3-engine-probe.md` (40/40), E-028, D-247, D-359 | Der Mac-Start, der Abschluss der Erkundung und der Abgleich der Testseiten mit dem anonymisierten Export fehlen. |

## M2 · Kern und Shell

| AC | Kriterium | Status | Beleg | Was fehlt |
|---|---|---|---|---|
| AC-01 | Nur auf einer frisch geladenen Seite den echten Anmeldeknopf klicken | erfüllt | `click-guard.test.ts`, `fake-lpis-scenarios.test.ts`, `click-guard-s27.spec.ts`, PR-70 (L1–L6) | Für die Klickregeln fehlt kein Nachweis. |
| AC-03 | Vor der Öffnung still einloggen oder mindestens 30 Minuten vorher warnen | teilweise | `job-runner.test.ts`, `session-manager.test.ts`, D-309 | S15, der stille Login nach einem Windows-Neustart und der rechtzeitige Alarm sind noch zu belegen. |
| AC-04 | Studienplan mit Planpunkten, Gruppen, Plätzen und Öffnungszeiten importieren | teilweise | `course-page.test.ts`, `study-plan-page.ts`, `b5364c7`, E-047, D-360, D-361 | Der Import in der App und erfolgreiche Tests mit den in Runde 7 bestätigten Seitenstrukturen fehlen. |
| AC-06 | Bei mindestens 95 % der Läufe das Zeitfenster treffen | teilweise | PR-71 (12/12), PR-72, `ac06-vorlauf-stichprobe.test.ts`, D-353 | Für beide Serien fehlt die Messtabelle zum Zeitfenster von 0 bis 60 ms (bei +0,02 s ab Öffnung, bei −2 s ab Sollzeitpunkt). |
| AC-07 | Erste freie Wunschgruppe wählen und bei vollen Gruppen die Wartelistenregel anwenden | teilweise | `waitlist-selection.test.ts`, D-114, LB-41 | S07 mit `inOrder` im JobRunner und S08 mit Standardversatz fehlen. |
| AC-08 | Wiederholungen begrenzen, rechtzeitig abbrechen und Anfragen je Tab nacheinander senden | teilweise | `fire-loop.test.ts`, `fire-loop-gentleness.spec.ts`, `job-runner.test.ts`, D-115 | Die vollständigen Tests der Engine für S10, S11 und S13 fehlen. |
| AC-09 | Ergebnis einordnen, LPIS-Text anzeigen und bei Unklarheit warnen | teilweise | `classify.test.ts`, `klassifikation-faelle.json`, `electron-page-adapter.ts` | Für S21 muss der Adapter nur die erwarteten Dialoge bestätigen, statt alle abzulehnen. |
| AC-10 | Bis zu zehn Aufträge parallel ausführen und Aufträge mit gleicher Öffnung innerhalb von 10 ms starten | teilweise | `h6-s18.spec.ts`, E-077, D-344 | Nach zuletzt 1 von 20 erfolgreichen Windows-CI-Läufen fehlen die verbindliche S18-Messung und die Entscheidung zur 10-ms-Grenze. |
| AC-11 | Sitzungsstörungen beim Warten und Anmelden beheben oder melden | teilweise | `job-runner.test.ts`, `espec2-filterabbruch.spec.ts`, D-309 | S15 bleibt bis zur Umsetzung des Login-Ablaufs übersprungen. |
| AC-13 | Eigene Aufträge im eingebauten Übungs-LPIS durchspielen | teilweise | `fake-lpis.test.ts`, `ui-app.spec.ts`, `start.tsx` | Der Trockenlauf in der App, die sichtbare Modusanzeige und der vollständige Electron-Test auf beiden Plattformen fehlen. |
| AC-18 | Electron absichern und die Sicherheitsschalter im fertigen Paket prüfen | teilweise | `haertung.test.ts`, `fuses-pruefen.test.mjs`, `faf31e1` | Ein erfolgreicher Installer-Lauf mit Prüfung der Electron-Fuses am gebauten Paket fehlt. |
| AC-26 | Bei offener Anmeldung „Jetzt anmelden“ anbieten | teilweise | `job-runner.spec.ts`, `fake-lb26.spec.ts`, `logik.ts` | Bei bereits offener LV ohne Startzeit fehlt die Schaltfläche in der Oberfläche. |
| AC-27 | Kern strikt typisieren, Abhängigkeiten trennen und mindestens 90 % der Zeilen testen | teilweise | PR-24 (95,87 %), `dc9879d`, `5c4c1a8`, D-358, D-361 | Für `b5364c7` fehlen die aktuelle Zeilenabdeckung und der vollständige CI-Nachweis. |
| AC-29 | Ausfälle auf einen Auftrag begrenzen und versehentliches Beenden verhindern | teilweise | `scheduler.test.ts`, `request-gate.test.ts`, `main.cts` | Das Symbol im Infobereich, die Rückfrage beim Beenden und Electron-Tests für Tab-Abstürze beim Warten und Anmelden fehlen. |

**AC-04** – LB-PLAN-1 ist erledigt. Der Studienplan-Parser ist seit `b5364c7` enthalten. LB-PLAN-2 (Gruppen und `PlanView`) ist in Prüfung. AC-04 bleibt teilweise erfüllt, bis Runde 7 die echte Struktur bestätigt und die Parser-Tests mit den abgeglichenen Testseiten bestehen.

## M3 · Produkt

| AC | Kriterium | Status | Beleg | Was fehlt |
|---|---|---|---|---|
| AC-02 | Persönlichen Login im WU-Fenster ohne Zugriff auf Passwörter ermöglichen | teilweise | `session-electron.cts`, D-293, D-296, D-307 | Die Login-Probe in der App mit Zwei-Faktor-Anmeldung fehlt und die Sitzungsübernahme ist zurückgestellt. |
| AC-05 | Gruppen ordnen, Wartelistenregel und Öffnungszeit wählen und Auftrag zusammenfassen | teilweise | `ui-app.spec.ts`, `ui-logik.test.ts`, `app.tsx` | Die Option `inOrder` und getestete Zusammenfassungen für alle drei Regeln fehlen. |
| AC-12 | Echtes LPIS ohne Klick prüfen und je Auftrag berichten | offen | `fake-lpis-scenarios.test.ts` (S25), `app-bridge.ts` | Nach dem Test am Übungsserver fehlen der Prüflauf in der App und ein Bericht aus dem echten LPIS. |
| AC-14 | Standby verhindern, vor Akku- und Netzausfall warnen und nach Unterbrechungen sicher fortfahren | teilweise | `power-watch.test.ts`, `engine-host.test.ts`, `app-main.ts` | Die echte Akkumessung, der vollständige Nachweis für S22 und die T5-Checkliste fehlen. |
| AC-15 | Countdown, Status, Protokoll und Ergebnisse mit Zeitstrahl und Verlauf anzeigen | teilweise | E-033, E-036, `start.tsx` | Nach beiden Sichtabnahmen fehlen der echte Zeitstrahl und der vollständig gespeicherte Laufverlauf. |
| AC-16 | Ergebnisse und Alarme mit Ton und Systemmeldung anzeigen | teilweise | `alarm-electron.test.ts`, `t5-alarm-policy.test.ts` | Der Testalarm in Electron ist auf Windows und Mac noch zu bestätigen. |
| AC-17 | Daten lokal schützen, anonymisiert exportieren und vollständig löschen | teilweise | `exploration-anonymizer.test.ts`, `navigation-allowlist.test.ts`, `store-app.ts` | In der App fehlen die Funktionen für Diagnose-Export, vollständiges Löschen und Abmeldung von der WU-Sitzung. |
| AC-20 | Hinweise abrufen und veraltete Versionen bei einer Sperre am Scharfschalten hindern | offen | `zielvertrag-v002.json`, `08_Etappen_und_Abnahme.md` (T5) | Der Abruf von `notice.json`, die Versionssperre und Tests für Info, Warnung, Sperre und Offlinebetrieb fehlen. |
| AC-22 | Hilfe und verständliche Fehlermeldungen zentral pflegen | teilweise | `texte.ts`, `notify-texts.test.ts`, UI-G3 | Häufige Fragen, Fehlerbehebung, Glossar und die automatische Prüfung aller Benutzertexte fehlen. |
| AC-28 | 50 Trockenläufe mit Störungen ohne Absturz abschließen | teilweise | `espec2-filterabbruch.spec.ts`, `h6-s18.spec.ts`, D-344 | Der T5-Nachweis über alle 50 Läufe und die vollständige Electron-Serie S14–S22 in der CI fehlen. |

## M4 · Teilen

| AC | Kriterium | Status | Beleg | Was fehlt |
|---|---|---|---|---|
| AC-19 | Installer für Windows und Mac, automatische Windows-Updates und Mac-Updatehinweise bereitstellen | teilweise | E-022, D-119, D-005, `release.yml`, D-359 | Ein eigenes Release-Repo, die Update-Funktion, das Windows-Update-Protokoll und der bestätigte Mac-Start fehlen. |
| AC-21 | Mit Einwilligung in höchstens 5 Minuten zum Studienplan und in höchstens 10 Minuten ab Installation zum scharfen Auftrag führen | teilweise | `store-app.ts`, `store-app.test.ts` | Die Einführung und Zeitmessungen mit mindestens zwei Testpersonen fehlen, davon eine am Mac. |
| AC-23 | Das Repo als Fallstudie mit Demo-Daten dokumentieren | offen | `README.md`, `docs/architektur/`, `docs/entwurf/` | Fallstudie, Architekturbild, dokumentierte Architekturentscheidungen, CI-Badge, Änderungsprotokoll und README-Abnahme fehlen. |

## M5 · Bewährung und 1.0

| AC | Kriterium | Status | Beleg | Was fehlt |
|---|---|---|---|---|
| AC-24 | Einen echten Lauf für eine gewünschte LV nach einem Prüflauf belegen | offen | `zielvertrag-v002.json` (T7, AC-24), D-361 | Prüflauf, echter Lauf, Gegenprüfung in LPIS, exportierter Zeitstrahl und die Übernahme der Meldungstypen in künstliche Testseiten fehlen. |

## M6 · Ausbau 1.1

Alle sieben Kriterien sind laut Zielvertrag optional.

| AC | Kriterium | Status | Beleg | Was fehlt |
|---|---|---|---|---|
| AC-30 | Prüfungsanmeldung für LVP unterstützen | offen | `zielvertrag-v002.json` (T9, AC-30) | Die Anmeldung über die GP-Seiten mit derselben Engine und der Hinweis auf Abmeldefristen fehlen. |
| AC-31 | Bessere Wunschgruppen in wechselnden Abständen von mindestens 30 Sekunden prüfen | offen | `zielvertrag-v002.json` (T9, AC-31) | Die Bestätigung der WU-Regel zur Wartelisten-Stornierung und der Platz-Wächter mit automatischer Anmeldung fehlen. |
| AC-32 | Ergebnisse und Alarme ohne personenbezogene Daten ans Handy senden | offen | `zielvertrag-v002.json` (T9, AC-32) | Der Versand über ntfy mit zufälligem Kanal und der Testknopf fehlen. |
| AC-33 | Nach unerwartetem Wartelistenplatz eine freie Wunschgruppe nutzen | offen | `zielvertrag-v002.json` (T9, AC-33) | Die Vorprüfung S-07 und die anschließende Anmeldung in einer anderen freien Wunschgruppe fehlen. |
| AC-34 | Anmeldestarts in den Kalender übernehmen | offen | `zielvertrag-v002.json` (T9, AC-34) | Der Export als `.ics` mit Erinnerung fehlt. |
| AC-35 | Englisch als zweite Sprache anbieten | offen | `zielvertrag-v002.json` (T9, AC-35) | Die Umschaltung auf Englisch fehlt. |
| AC-36 | Wahlfächer über die LV-Nummer anmelden | offen | `zielvertrag-v002.json` (T9, AC-36) | Die Vorprüfung S-08 und die Anmeldung per Nummerneingabe fehlen. |

## Kritischer Pfad bis zum ersten echten Lauf

1. **Runde 7 der Erkundung durchführen.** Die ersten sechs Runden lieferten keine Seitenstruktur. In Runde 7 sollen der echte Studienplan und möglichst auch ein aktiver Anmeldeknopf geprüft werden (E-047, D-359).
2. **Studienplan anschließen.** Parallel zur Erkundung können die Arbeiten mit künstlichen Testseiten weitergehen. LB-PLAN-2 bildet Gruppen in `PlanView` ab. LB-PLAN-3 liest den Plan über einen Nur-Lese-Adapter. LB-PLAN-4 testet zuerst den Einstieg in die Sitzung und setzt ihn dann um. LB-PLAN-5 bindet den Import in die App ein. LB-PLAN-6 gleicht ihn nach Runde 7 mit der echten Struktur ab (D-360, D-361).
3. **S18 nach Runde 7 auf Windows messen.** Fünf Aufträge sollen innerhalb von 10 ms starten. Die Messung ist die Grundlage für die Entscheidung über diese Grenze (E-077, D-359).
4. **Einen Auftrag vorab durchspielen.** In der App fehlen noch der Trockenlauf mit dem eigenen Auftrag und der klickfreie Prüflauf mit Bericht. Auf Windows sind Login, Alarm und Protokoll zu prüfen.
5. **Die LV-Anmeldung für das SS 2027 beobachten.** Das genaue Datum ist in LPIS zu prüfen. Fehlt bis dahin die bestätigte Klicksignatur, beobachtet die App nur. Die Anmeldung erfolgt von Hand (D-361). Für AC-24 sind das Ergebnis in LPIS zu prüfen und der Zeitstrahl zu exportieren.

**Am 11.01.2027 findet kein Bot-Lauf statt.** Der Termin betrifft eine Prüfung (P-010).
