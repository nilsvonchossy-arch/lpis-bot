# Sperrtest: Erkundung und Engine getrennt halten

Stand: UI-3-ANSCHLUSS-N4 (D-250, Entscheidung OR-ANSCHLUSS). Die Tests stehen in `tests/unit/engine-sperre.test.ts`.

## Was der Sperrtest garantiert

Niemand im Team koppelt den Erkundungspfad **versehentlich** an Engine oder Host. Gegen absichtlich verschleierten Code
im eigenen Repo schützt die Prüfung durch Prüfer und Codex, nicht der Test. Der Test ist eine Schranke, keine
Sicherheitsgrenze gegen Angreifer.

## Drei Schichten

1. **Importgraph (R1, R1b, R1c, R2, R5).** Von den App-Einstiegen aus folgt der Test allen relativen Importen. Die
   Erkundung, der Preload und die Oberfläche erreichen nie `src/host/**` oder die Engine. Nur `main.cts` importiert
   `src/host`. Ladewege, denen der Test nicht folgen kann, sind verboten (R5).
2. **Verbotsliste der Loader-Interna** (`tests/gemeinsam/loader-bann.ts`). In `src/**` dürfen diese Formen nicht
   vorkommen: `require.cache`, `require.resolve`, `Module._load`, `_resolveFilename`, `module.constructor`,
   `process.mainModule`, `"module"` oder `"node:module"` als Importziel, `createRequire`, `require[` und `import(` mit
   nicht-literalem Argument. Ausnahmen stehen in einer kleinen Positivliste, jede mit Begründung. Heute gibt es genau
   eine: den Import des Test-Builds der Haken in `main.cts`.
3. **Laufzeit-Nachweis** (electron-smoke, nur CI). Das Host-Modul `src/host/app-main.ts` setzt bei seiner Auswertung
   `globalThis.__platzhirschHostLoaded = true`. Der Rauchtest startet die App im Erkundungsmodus, öffnet das
   Login-Fenster (der Testriegel sperrt das Netz) und prüft im Hauptprozess, dass der Marker **nicht** gesetzt ist. Die
   Gegenprobe startet die App normal und erwartet den Marker. So ist jede Ladeform im wirklich gebauten Programm
   abgedeckt, auch eine, die der statische Test nicht sieht.

## Restrisiko

Ein absichtlich verschleierter Ladezugriff ohne die verbotenen Formen ist statisch nicht erkennbar; der
Laufzeit-Nachweis deckt den Erkundungsstart ab. Gering, weil nur eigener, geprüfter Code betroffen ist.

Ein neuer Befund der Art „Schreibweise X wird nicht erkannt“ gilt nicht als offen, wenn X eine verbotene Form nutzt
oder der Laufzeit-Nachweis greift (D-250).
