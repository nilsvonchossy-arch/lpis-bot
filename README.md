# Platzhirsch

Platzhirsch ist der Entwurf einer lokalen Desktop-App für Windows x64 und macOS auf Apple Silicon. In dieser Etappe zeigt die App ein Startfenster. Architektur und weitere Etappen stehen in `docs/plan/`.

## Entwicklung

Voraussetzung ist Node.js 26 mit npm. Unter Ubuntu bleiben Electron-Binary und Installer der CI vorbehalten.

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
npm run typecheck
npm test
npm run build
```

`npm test` führt Vitest und die Prüfung auf explizite `any`-Typen im Kern aus. `npm run test:imports` prüft die Schichtgrenze separat. Für `npm run test:coverage` ist der Vitest-Provider `@vitest/coverage-v8` erforderlich. Seine Paketfreigabe steht aus.

Der Electron-Rauchtest läuft in der CI nach Pushes auf `main` unter Windows und macOS. Tags mit Präfix `v` erzeugen NSIS- und DMG-Installer mit SHA-256-Prüfsummen als Actions-Artefakte.
