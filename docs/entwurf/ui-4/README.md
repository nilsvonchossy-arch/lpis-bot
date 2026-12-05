# UI-4 · Oberfläche gebaut (T4), Fotos für die zweite Sichtabnahme

Stand: UI-4, Branch `agent/worker-4-ui4`. Nur Demo-Daten (P-003); die Demo-Uhr steht auf Do 28.01.2027 13:47:19 Wiener Zeit.

Kurzfassung:
- **Was:** 12 Screens, je hell und dunkel, in 1280×800 und 1024×700, zusammen 48 Fotos. Bis auf den Alarm zeigt jedes Foto die ganze Seite.
- **Kann:** Die Oberfläche spricht in der App über `window.platzhirsch` mit dem Host. Die Fotos zeigen dieselbe Oberfläche mit `demo-bridge` statt der Engine; das Schild „Demo-Daten“ steht nur dort.
- **Nie:** echte Kursnamen oder LV-Nummern, ein Netzaufruf außer Loopback.
- **Womit:** React (vorhanden), `app.css` mit Tokens, Fotos per Playwright-Chromium (`node src/renderer/app/entwurf-fotos.mjs`).
- **Entscheidung für Nils:** zweite Sichtabnahme (AC-15). Abnehmen oder sagen, was sich ändern soll.

## Was sich seit der ersten Sichtabnahme (E-033) geändert hat

| Wunsch / Befund | Umsetzung |
|---|---|
| „Kein Platz“ darf nicht grün sein | Der Ton einer Ergebnismeldung folgt jetzt dem Zustand: Fixplatz und Warteliste grün, „Kein Platz“, „Nicht geöffnet“ und „Unklar“ rot. Symbol und Wort stehen weiter immer dabei. |
| „Grenze erreicht“ sagt dasselbe zweimal | Die Karte zeigt nur noch den Hinweis „Diese Öffnung hat schon 5 scharfe Aufträge …“. Die gleichlautende rote Meldung entfällt. |
| Akzent Blau, Karten im Raster | Unverändert übernommen. |
| Neu: Navigation | Übersicht · Verlauf · Einstellungen. An der Übersicht steht die Zahl der Aufträge, die dich brauchen. |
| Neu: Studienplan-Import | Knopf „Studienplan laden / neu laden“ mit Stand („4 Planpunkte · geladen 13:02“). Ohne Studienplan führt „Neuer Auftrag“ zuerst dorthin. Planpunkte mit Auftrag sind im Auswahlfeld gesperrt (ein Auftrag je Planpunkt). |
| Neu: Verlauf | Abgeschlossene Aufträge und das Protokoll aller Meldungen dieser Sitzung (Live-Protokoll). |
| Neu: Einstellungen | Darstellung System/Hell/Dunkel (wird gemerkt) und **Trockenlauf mit Messexport** (AC-13). |
| Kritik (impeccable) | Knöpfe der Karte in zwei Zeilen und unten bündig: Hauptknöpfe oben, „Details/Bearbeiten/Löschen“ leise darunter. „Löschen“ fragt zuerst nach. Bei „unklar“ nur eine Aussage mit der Handlung. Der tote Knopf „In LPIS gegenprüfen“ ist weg, dafür steht dort, wo man nachsieht. |

## Screens

| Nr. | Datei-Präfix | Was zu sehen ist |
|---|---|---|
| 01 | `01-uebersicht` | Übersicht mit Navigation, Streifen „4 Aufträge brauchen dich“, Countdown mit „5 von 5 Plätzen“ und „Grenze erreicht“, Studienplan-Stand, Auftragskarten in allen Zuständen. |
| 02 | `02-alarm-unklar` | Vollflächiger Alarm für ein unklares Ergebnis mit LPIS-Originaltext (AC-09), Fokus auf „Verstanden“. |
| 03 | `03-neuer-auftrag` | Auftrag anlegen (AC-05) mit Wunschreihenfolge, Wartelistenregel, Öffnungszeit und Klartext „So läuft es ab“. |
| 04 | `04-neuer-auftrag-fehler` | Derselbe Screen nach „Speichern“ ohne Gruppe: Meldung oben und Fehler am Feld. |
| 05 | `05-ergebnis-fixplatz` | Ergebnis Fixplatz mit Zeitstrahl (Demo-Werte). |
| 06 | `06-ergebnis-warteliste` | Ergebnis Warteliste mit „Platz 3 von 14“ (AC-07). |
| 07 | `07-ergebnis-unklar` | Ergebnis unklar: LPIS-Text und genau eine Handlung. |
| 08 | `08-erster-start` | Erster Start: nicht angemeldet, keine Aufträge. |
| 09 | `09-break-ui-lange-namen` | Härtetest mit sehr langen Kursnamen und 7 Gruppen je Karte. |
| 10 | `10-studienplan-laden` | „Neuer Auftrag“ ohne Studienplan: „Zuerst den Studienplan laden“. |
| 11 | `11-verlauf` | Verlauf: abgeschlossene Aufträge und Protokoll dieser Sitzung (hier nach „Entschärfen“). |
| 12 | `12-einstellungen-trockenlauf` | Einstellungen mit Darstellung und fertigem Demo-Trockenlauf („Bestanden: 20 von 20“, Werte erfunden). |

## Was in der echten App noch fehlt (nicht sichtbar in den Fotos)

- **Trockenlauf:** In der App ist der Knopf bis zum Anschluss gesperrt und sagt warum. Der Host braucht dafür einen neuen Befehl (Vorschlag in der Rückgabe UI-4).
- **Zeitstrahl:** Die Zeiten in 05–07 sind Demo-Werte. Echte Zeitstrahlen liefert der Host noch nicht; die App sagt das an der Stelle.
- **Texte:** Die neuen Texte stehen noch in `src/renderer/app/entwurf-texte.ts` und wandern nach dem Merge von worker-3 nach `texte.ts`.

## Selbst geprüft

- **Überlauf:** Das Fotoskript misst jeden Screen in jeder Größe und jedem Thema: 0 px waagrechter Überlauf, keine Konsolenfehler.
- **Kontrast:** Alle Farben kommen aus denselben Tokens wie in UI-1 (mindestens 5,07:1 hell, 6,01:1 dunkel, WCAG AA).
- **Tastatur und Bildschirmleser:** Nach jedem Screenwechsel liegt der Fokus auf der Überschrift. Der Alarm fängt den Fokus, der Rest ist solange nicht bedienbar. Die Gruppenreihenfolge geht per Tastatur.
- **Bewegung:** Nur Alarm und Reiter blenden weich; mit `prefers-reduced-motion` entfallen die Übergänge.
