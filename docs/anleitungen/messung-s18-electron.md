# Messung S18 in der App (Messort 2, `nils-probe`)

Wofür: Wir prüfen, ob die App fünf Anmeldungen derselben Öffnung schnell genug nacheinander startet (AC-10). Die Grenze ist 10 ms, und das muss in 20 von 20 Läufen klappen. Dazu darf die App im Moment des Auslösens höchstens 50 ms „hängen“ (Ereignisschleife im Feuerfenster).

**Nur dein Rechner zählt (D-326).** Die Messung auf der CI und auf anderen Rechnern ist nur ein Hinweis („Information, nicht maßgeblich“). Hart geprüft wird nur, wenn der Messort genau `nils-probe` heißt.

**Wann:** erst, wenn der Taskmanager meldet: „H6-Messung frei“, und den Stand (Branch oder Commit) nennt.

## Regeln
- Kein LPIS. Die Messung spricht nur mit dem eingebauten Übungs-LPIS auf deinem eigenen Rechner (127.0.0.1). Du musst dich nicht anmelden.
- Die App läuft dabei im Trockenlauf mit Testschalter. Fremde Adressen sind gesperrt.
- Keine echten Kurse, keine Namen, keine Matrikelnummer. Die Aufträge sind erfunden („Synthetischer Planpunkt 1–5“).
- Während der Messung den Rechner in Ruhe lassen: keine Videos, keine großen Downloads, Netzteil eingesteckt.

## Ablauf (Windows, PowerShell, im Projektordner)
1. Den Stand holen, den der Taskmanager nennt. Dann einmal `npm ci` (lädt Electron auf deinem Rechner).
2. App und Testhaken bauen:
   ```powershell
   npm run build
   npx tsc -p tsconfig.electron-test.json
   ```
3. Messung starten. Wichtig: Die Schreibweise ist PowerShell (`$env:NAME="wert"`), nicht `set NAME=wert` aus cmd. Der Messort heißt **genau** `nils-probe`, klein geschrieben, mit Bindestrich, ohne Leerzeichen. Ein anderer Wert lässt den Test sofort scheitern (Absicht, damit kein Tippfehler die harte Prüfung abschaltet).
   ```powershell
   $env:ELECTRON_H6_E2E="1"; $env:H6_MESSORT="nils-probe"; Remove-Item Env:S18_JOBS -ErrorAction SilentlyContinue
   npx playwright test -c tests/e2e-electron/playwright.config.ts h6-s18
   ```
   (`S18_JOBS` muss fehlen. Die Messung gilt nur mit 5 Aufträgen.)
4. Warten. 20 Läufe dauern etwa 40 Minuten. Fenster der App können kurz aufgehen. Nichts anklicken.
5. Am Ende steht „1 passed“ oder „1 failed“. Beides ist ein gültiges Ergebnis.

## Prüfen, bevor du schickst
Öffne `evidence-entwurf/h6-s18-electron.json` (z. B. mit dem Editor) und suche diese Felder:
- `"messort": "nils-probe"` – muss genau so dastehen.
- im Block `"timing"`: `"binding": true` – **muss `true` sein.** Steht dort `false`, war es keine gültige Messung (falscher Messort). Dann bitte wiederholen.
- im Block `"timing"`: `"findings"` – Liste der verfehlten Kriterien (leer = alles erfüllt).
- im Block `"summary"`: `"withinLimit"` (wie viele der 20 Läufe ≤ 10 ms), `"medianMs"`, `"maxMs"`.
- im Block `"eventLoopPeak"`: `"fireMaxMs"` (größtes „Hängen“ beim Auslösen, Grenze 50 ms).

## Was du schickst
- Die Datei `evidence-entwurf/h6-s18-electron.json`. Sie enthält nur Zahlen (Zeiten in ms), die Phasen, „win32-x64“ und die Electron-Version. Keine Namen, keine Adressen, keine Pfade.
- Dazu diese Zeilen:

```
Datum (TT.MM.):
Ergebnis: passed / failed
messort: nils-probe
timing.binding: true / false
withinLimit: __ / 20   medianMs: __   maxMs: __
eventLoopPeak.fireMaxMs: __
timing.findings: (leer oder abschreiben)
Rechner während der Messung ruhig: ja / nein
```

Schlägt der Start fehl (zum Beispiel eine Windows-Warnung), brich ab und schick den Wortlaut der Meldung. Schalte keine Schutzfunktion von Windows ab.
