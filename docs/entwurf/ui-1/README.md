# UI-1 · Klickdummy der Oberfläche (T3-Entwurf), Fotos für die Sichtabnahme

Stand: UI-1, Branch `agent/worker-4-ui`. Nur Demo-Daten (P-003); die Demo-Uhr steht auf Do 28.01.2027 13:47:19 Wiener Zeit.

Kurzfassung:
- **Was:** 9 Screens, je hell und dunkel, in 1280×800 und 1024×700, zusammen 36 Fotos. Bis auf den Alarm zeigt jedes Foto die ganze Seite, der Alarm nur das Fenster.
- **Kann:** Alles ist im Browser klickbar: anlegen, scharf schalten, entschärfen, stoppen, Jetzt anmelden, Login, Studienplan. Dahinter steht `demo-bridge` statt der Engine.
- **Nie:** echte Daten, ein Netzaufruf außer Loopback, Änderungen an bestehenden Dateien.
- **Womit:** React (vorhanden), eigene `app.css` mit Tokens, Fotos per Playwright-Chromium (`src/renderer/app/entwurf-fotos.mjs`).
- **Entscheidung für Nils:** Gestaltungsrichtung abnehmen oder ändern, siehe Fragen unten.

## Screens

| Nr. | Datei-Präfix | Was zu sehen ist |
|---|---|---|
| 01 | `01-uebersicht` | Übersicht: Kopfleiste mit Anmelde- und Uhrstatus und Umschalter hell/dunkel. Darunter der Streifen „4 Aufträge brauchen dich“, der Countdown zur nächsten Öffnung mit der Anzeige „5 von 5 Plätzen“ und „Grenze erreicht“ (E-031), dann die Auftragskarten in allen Zuständen, siehe unten. |
| 02 | `02-alarm-unklar` | Vollflächiger Alarm (05 §3.8) für ein unklares Ergebnis mit LPIS-Originaltext (AC-09). Knöpfe „Ergebnis ansehen“ und „Verstanden“. |
| 03 | `03-neuer-auftrag` | Auftrag anlegen (AC-05): Planpunkt, Wunschreihenfolge mit ↑/↓ (Tastatur), Wartelistenregel, Öffnungszeit aus LPIS oder selbst eingetragen, Klartext-Zusammenfassung „So läuft es ab“. |
| 04 | `04-neuer-auftrag-fehler` | Derselbe Screen nach „Speichern“ ohne Gruppe: Meldung oben und Fehler direkt am Feld. |
| 05 | `05-ergebnis-fixplatz` | Ergebnis Fixplatz mit Zeitstrahl ab der Öffnung (05 §3.7). |
| 06 | `06-ergebnis-warteliste` | Ergebnis Warteliste mit „Platz 3 von 14“ (AC-07 Uk. 2) und Zeitstrahl. |
| 07 | `07-ergebnis-unklar` | Ergebnis unklar: LPIS-Text, Alarmtext und genau eine Handlung („Bitte jetzt selbst in LPIS prüfen …“). |
| 08 | `08-erster-start` | Leerer Zustand: nicht angemeldet, „Login-Fenster öffnen“, keine Öffnung, Hinweis „Studienplan laden“. |
| 09 | `09-break-ui-lange-namen` | Härtetest mit sehr langen Kursnamen und 7 Gruppen je Karte. |

Kartenzustände in 01, jeweils mit Symbol **und** Wort, die Farbe kommt nur zusätzlich dazu:

| Gruppe | Zustände |
|---|---|
| Vorbereitung | ✎ Entwurf · ○ Bereit |
| Laufend | ● Scharf · ◔ Vorbereitung · ◑ Wartet auf Öffnung · ◕ Letzter Abgleich · ▶ Läuft (mit „Stoppen“) |
| Ergebnis | ✓ Fixplatz · ≡ Warteliste (Platz 3 von 14) · ? Unklar (LPIS sagt: „Demo-Text …“) · ✕ Kein Platz |
| Braucht dich (Bernstein) | ! Braucht dich (Login, mit „Login-Fenster öffnen“) · ! zu spät gestartet (mit „Jetzt anmelden“, AC-26, und Hinweis „weniger als 60 Sekunden“) · » Verpasst (mit „Jetzt anmelden“) |
| Sonderfälle | Bereit, aber Grenze erreicht (5 scharfe Aufträge dieser Öffnung) · Wartet mit Netzwarnung („Kurz keine Verbindung …“) |

## Gestaltung

- Ruhig-professionell, neutrales Grau mit einer Akzentfarbe Blau (`#1d5fd1` hell, `#7aa7ff` dunkel), Systemschrift, Zahlen tabellarisch.
- Bernstein nur für „braucht dich“, Rot nur für Fehler und „unklar“, Grün nur für Ergebnisse.
- Kontrast: Alle Text- und Flächenpaare der Tokens liegen nachgerechnet bei mindestens 5,07:1 (hell) bzw. 6,01:1 (dunkel), also über WCAG AA (4,5:1).
- Bewegung: Nur der Alarm blendet weich ein (Aufstieg 8 px, ease-out). Mit `prefers-reduced-motion` wird nur noch überblendet, die Übergänge entfallen.
- Knöpfe sind 40 px hoch, Auswahlfelder 44 px, und der Fokus ist sichtbar. Für Bildschirmleser gibt es Texte zum Countdown, zu den Gruppenknöpfen und zur Grenzanzeige.

## Selbst gegengelesen

- **Überlauf:** Das Fotoskript misst auf jedem Screen in jeder Größe und jedem Thema die waagrechte Breite. Ergebnis: 0 px Überlauf, keine Konsolenfehler.
- **break-ui (09):** Lange Namen werden mit Silbentrennung umbrochen, das Zustandsschild rutscht bei Platzmangel unter den Titel, 7 Gruppen umbrechen sauber.
- **Behobene Befunde aus dem ersten Durchgang:**
  - Der Zusatzauftrag mit Netzwarnung lag auf derselben Öffnung und ergab „6 Aufträge scharf“.
  - Das Symbol ⏱ fehlte in der Schrift.
  - Wörter wurden mitten im Wort umbrochen.
  - Leere Karten waren auf Zeilenhöhe gestreckt.
  - Die Auswahlfelder waren fett.
  - Der Alarm wirkte im Ganzseitenfoto nur oben abgedunkelt.
- **Grenzen des Entwurfs:**
  - „In LPIS gegenprüfen“ ist ohne Funktion.
  - Die Demo-Uhr läuft ohne `frozen=1` mit, Aufträge schreiten aber nicht von selbst fort.
  - Ein Live-Protokoll (05 §3.6) und der Studienplan-Browser (05 §3.3) gehören nicht zu UI-1.

## Fragen an Nils zur Sichtabnahme

1. **Akzentfarbe:** Blau wie im Entwurf (Empfehlung: ruhig, unterscheidet sich klar von Grün, Bernstein und Rot) oder ein tiefes Petrol?
2. **Dichte der Übersicht:** Karten im Raster wie im Entwurf (Empfehlung: alle Aufträge auf einen Blick) oder eine kompakte Liste mit einer Zeile je Auftrag und Details beim Antippen?

## Selbst ansehen und neu erzeugen

```sh
node src/renderer/app/entwurf-fotos.mjs            # alle Fotos nach docs/entwurf/ui-1
```

Einstieg im Browser: `src/renderer/app/entwurf.html`, über einen Vite-Dev-Server mit Wurzel `src/renderer`. Adressparameter: `screen=overview|new|edit|result|alarm`, `job=<id>`, `theme=light|dark`, `frozen=1`, `scenario=leer`, `stress=1`.
