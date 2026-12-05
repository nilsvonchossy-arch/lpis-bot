# Messung S18 in der App (Messort 2, `nils-probe`)

Wofür: Wir prüfen, ob die App fünf Anmeldungen derselben Öffnung schnell genug nacheinander startet (AC-10). Die Grenze ist 10 ms. Das muss in 20 von 20 Läufen klappen. Die Messung auf der CI zählt nur als Hinweis, weil die Server dort laut sind. Maßgeblich ist dein Rechner.

**Wann:** erst, wenn der Taskmanager meldet: „UI-3-ANSCHLUSS ist fertig, H6-Messung frei“. Vorher sind die Tests gesperrt („fixme“) und zeigen nur „skipped“.

## Regeln
- Kein LPIS. Die Messung spricht nur mit dem eingebauten Übungs-LPIS auf deinem eigenen Rechner (127.0.0.1). Du musst dich nicht anmelden.
- Die App läuft dabei im Trockenlauf mit Testschalter. Fremde Adressen sind gesperrt.
- Keine echten Kurse, keine Namen, keine Matrikelnummer. Die Aufträge sind erfunden („Synthetischer Planpunkt 1–5“).
- Während der Messung den Rechner in Ruhe lassen: keine Videos, keine großen Downloads, Netzteil eingesteckt.
- ⚠️ Ein eigener Knopf „Trockenlauf mit Messexport“ in der Oberfläche (AC-13) ist noch nicht gebaut. Bis dahin startet der Test die App selbst.

## Ablauf (Windows, im Projektordner)
1. Den Stand holen, den der Taskmanager nennt. Dann einmal `npm ci` (lädt Electron auf deinem Rechner).
2. In PowerShell ausführen:
   ```
   $env:ELECTRON_H6_E2E="1"; $env:H6_MESSORT="nils-probe"
   npx playwright test -c tests/e2e-electron/playwright.config.ts h6-s18
   ```
3. Warten. 20 Läufe dauern etwa 30 Minuten. Fenster der App können kurz aufgehen. Nichts anklicken.
4. Am Ende steht „1 passed“ oder „1 failed“. Beides ist ein gültiges Ergebnis.

## Was du schickst
- Die Datei `evidence-entwurf/h6-s18-electron.json`. Sie enthält nur Zahlen (Zeiten in ms), die Phasen, „win32-x64“ und die Electron-Version. Keine Namen, keine Adressen, keine Pfade.
- Dazu drei Zeilen auf dem Zettel:

```
Datum (TT.MM.):
Ergebnis: passed / failed
Rechner während der Messung ruhig: ja / nein
```

Schlägt der Start fehl (zum Beispiel eine Windows-Warnung), brich ab und schick den Wortlaut der Meldung. Schalte keine Schutzfunktion von Windows ab.
