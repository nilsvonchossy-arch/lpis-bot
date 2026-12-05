# IPC-Vertrag Engine-Host ↔ Oberfläche (UI-0)

Stand: UI-0, Basis 9f3c099. Code: [`src/shared/app-bridge.ts`](../../src/shared/app-bridge.ts) (Typen), [`src/renderer/demo-bridge.ts`](../../src/renderer/demo-bridge.ts) (Schein-API), Test `tests/unit/demo-bridge.test.ts`. Vorgabe: OR-UI1 §3, Zeile UI-0.

Kurzfassung:
- **Was:** Ein typisierter Vertrag mit 10 Befehlen und 8 Ereignissen zwischen dem künftigen Engine-Host im Main-Prozess (UI-3) und der Oberfläche (UI-1/UI-4). Die Ereignisse spiegeln `EngineNotice` aus `src/core/ports.ts`.
- **Kann:** Die Oberfläche lässt sich mit `demo-bridge` ohne Electron und ohne Engine im Browser bauen, fotografieren und testen. Die Demo deckt alle Kartenzustände ab.
- **Nie:** Texte im Vertrag (nur Schlüssel aus `texte.ts`, Ausnahme LPIS-Originaltext), echte Daten in der Demo (P-003), ein Klick oder Request im Renderer.
- **Womit:** TypeScript-Typen, eine reine Abbildung `toAppEvent`, keine neuen Pakete (P-007).
- **Entscheidung:** neuer Vertrag `app-bridge.ts` neben dem älteren `ipc-contract.ts`. Zusammenführen in UI-3 (Abschnitt 6).

## 1. Aufbau

```
Engine (src/core) ──EngineEventSink.report(EngineNotice)──► Engine-Host (Main, UI-3)
                                                              │  toAppEvent(notice, serverOffset)
                                                              ▼
Renderer ◄──── AppEvent (subscribe) ─────────── window.api (Preload)  ── im Browser: demo-bridge
Renderer ───── invoke(type, payload) → Result ─►
```

- Der Renderer kennt nur `AppBridge` (`invoke`, `subscribe`). In Electron stellt der Preload sie als `window.api` bereit (03 §3), im Browser `createDemoBridge()`.
- Jeder Befehl antwortet mit `Result<Antwort, AppCommandError>`. Fehler sind Werte, keine Ausnahmen (L5).
- Beim Start holt die Oberfläche `app.snapshot`, danach kommen nur Ereignisse.

## 2. Befehle (Renderer → Main)

| Befehl | Nutzlast | Antwort | Engine-Gegenstück |
|---|---|---|---|
| `app.snapshot` | – | `AppSnapshot` (Aufträge, Session, Uhr, Grenzen, Plan) | Host-Zustand (neu gegenüber OR-UI1, für den Start nötig) |
| `job.create` | `{ draft }` | `JobView` | `JobSpec` + `validate` |
| `job.update` | `{ id, draft }` | `JobView` | `edit` + `validate` |
| `job.delete` | `{ id }` | `{ id }` | `archive` (nicht in aktiven Zuständen) |
| `job.arm` | `{ id }` | `JobView` | `arm`; Fünfergrenze (D-172) |
| `job.disarm` | `{ id }` | `JobView` | `disarm` (nicht in FIRING/RECOVERING) |
| `job.stop` | `{ id }` | `JobView` | `stop` (auch während FIRING) |
| `job.runNow` | `{ id }` | `JobView` | `fireNow`, „Jetzt anmelden“ (AC-26), nur auf Nutzerwunsch |
| `session.openLogin` | – | `SessionView` | Login-Fenster öffnen (SessionManager) |
| `plan.load` | – | `PlanView` | Studienplan lesen (Nur-Lese-Navigation) |

`JobDraft`: `sppId`, `groups` (LV-Nummern in Wunschreihenfolge), `waitlist` (`firstChoice` | `none`, wie `JobSpec`), `opensAt` (manuelle exakte Öffnung oder `null` = Wert der Kursseite, D-047).

Fehler (`AppCommandError`):
- `invalid-payload`, `unknown-job`, `unavailable`;
- `invalid-transition` mit Phase (`JobRejection`);
- `guard-failed` mit `ValidationProblem[]`, also Feldmeldungen wie in 05 §3.4;
- `opening-full` mit `opensAt` und `limit` (D-172).

## 3. Ereignisse (Main → Renderer)

| Ereignis | Inhalt | Quelle |
|---|---|---|
| `job.changed` | `JobView`: Phase, Gründe, Ergebnis mit `position` und `alert`, letzte Meldung, Hinweise | Host aus `JobState` (`job-machine.ts`) |
| `job.removed` | `id` | Host |
| `notify` | `source`, `jobId`, `level`, `code` (Text-Schlüssel) | `EngineNotice` `notify` |
| `job.finished` | `jobId`, `outcome`, `lv`, `alert`, `position`, `clockWarnings` | `EngineNotice` `job-finished` |
| `clock.changed` | `measuredAt`, `warnings`, `visible`, `alarm` + `serverOffset` | `EngineNotice` `clock-warnings`; Offset vom Host |
| `session.changed` | `phase` (`SessionPhase`), `since` | Host aus `SessionManager` |
| `limits.changed` | `maxJobsPerOpening`, scharfe Aufträge je Öffnung | Host aus Scheduler |
| `plan.updated` | `PlanView` | Host |

**Spiegelung:** `NotifyPayload`, `FinishedPayload` und `ClockPayload` sind aus `EngineNotice` abgeleitet (`Extract`/`Omit`). Ändert worker-3 die Sink-Ereignisse, bricht die Typprüfung von `app-bridge.ts`.
- `toAppEvent` bildet jede Art ab.
- Ein unbekanntes `outcome` erscheint als `UNCLEAR` mit zusätzlichem Alarm `job.outcome.UNCLEAR` (L5; AC-09: „unklar“ immer mit Alarm).

## 4. Datenregeln

- **Texte (P-004, AC-22):** `code` ist ein Schlüssel in `texts.notify`. Die Oberfläche löst ihn auf und zeigt den Satz mit Handlungsanweisung.
- **LPIS-Originaltext:** Ausnahme ist `alert`. Die Oberfläche zeigt ihn unverändert und gekennzeichnet (AC-09).
- **Zeit (P-009):** Zeitpunkte sind Unix-Sekunden, Öffnungen in LPIS-Serverzeit. Den Countdown rechnet die Oberfläche als `opensAt − (PC-Zeit + serverOffset)` und zeigt ihn in Europe/Vienna.
- **Hinweise ohne Zustandswechsel** (`hints`):
  - `too-close`: weniger als 60 s bis zur Öffnung (H6). Der Auftrag wird trotzdem scharf.
  - `opening-full`: Die Fünfergrenze ist erreicht, der Auftrag bleibt READY.
- **Keine URLs, keine Session-Pfade, keine Namen anderer:** `SessionView` hat bewusst keinen `baseUrl` (03 §5).

## 5. demo-bridge

`createDemoBridge({ scenario, now })`:
- **`scenario`:** `alle-zustaende` (Standard) oder `leer` (erster Start: ausgeloggt, kein Plan).
- **Demo-Zeitpunkt:** Do 28.01.2027 13:47:19 Wiener Zeit.

Abgedeckte Zustände:
- Entwurf, Bereit, Scharf, Vorbereitung, Warten, letzter Abgleich, Läuft;
- Fixplatz, Warteliste Platz 3 von 14, Unklar mit Demo-LPIS-Text und Alarm, Kein Platz;
- Braucht dich (Login), Zu spät gestartet (mit `too-close`), Verpasst;
- Fünfergrenze erreicht: 5 aktive Aufträge um 14:00, der sechste mit `opening-full`.

Daten:
- Alle Planpunkte heißen „Demo-Kurs …“, LV-Nummern sind 9xxx, der LPIS-Text beginnt mit „Demo-Text:“.
- Der Test prüft, dass die Zeichenketten keine Hosts, `@`, `kdcs` oder 7- bis 8-stelligen Nummern enthalten.

Die Übergänge sind vereinfacht, gerade genug für den Klickdummy. Maßgeblich bleibt `job-machine.ts`. Die Demo hat keine Zeitgeber; ein Lauf schreitet nicht von selbst fort.

## 6. Verhältnis zu `src/shared/ipc-contract.ts` (LB-T2a, 03.12.)

Es gibt schon einen älteren Vertrag mit Laufzeitprüfung (`validateCommand`/`validateEvent`). Er folgt der Skizze in 03 §4 und ist älter als die heutige Engine. Ich habe ihn nicht geändert (Regel 5, nur neue Dateien). Abweichungen:

| Punkt | `ipc-contract.ts` | Engine heute / `app-bridge.ts` |
|---|---|---|
| Auftragszustände | u. a. `WATCHING`, `ENDED`; keine `NEEDS_ATTENTION`-Gründe, kein `RECOVERING` | `JobPhase` aus `job-machine.ts` |
| Wartelistenregel | `firstChoice` / `inOrder` / `none` + `preferSeatOverWaitlist` | `JobSpec.waitlist`: `firstChoice` / `none` |
| Meldungen | `notice { level, text }` mit **Freitext** | `notify { code }` mit Text-Schlüssel (P-004) |
| Ergebnis | `waitlistPosition` (Zahl) | `position { position, total }`, `alert` |
| Stoppen | fehlt | `job.stop` |
| Grenzen | fehlt | `limits.changed`, `opening-full` |
| Prüflauf/Trockenlauf, Einstellungen, Diagnose, Update | vorhanden | noch nicht im UI-0-Umfang |

Vorschlag für UI-3:
- `ipc-contract.ts` wird zur Laufzeitprüfung **dieser** Typen. Die Guards bleiben, die Schemas folgen `app-bridge.ts`.
- `run.check`/`run.dry`, `settings.*`, `diagnostics.export` und `update.status` werden übernommen, sobald ihr Auftrag kommt.
- Bis dahin gilt für die Oberfläche `app-bridge.ts`.

## 7. Nach dem Merge von LB-40c-A angleichen

Stand `agent/worker-3-40c` (8275b04). Typprüfung und Test laufen auch gegen dessen `src/core` und `texte.ts` grün. Danach können entfallen:
- in `app-bridge.ts` die Vorgriffe `AppAttentionReason` (`unclear-start`, `started-too-late`), `source: "opening"` und `position` in `FinishedPayload`. Sie sind dann deckungsgleich mit `ports.ts`/`job-machine.ts`.
- in `tests/unit/demo-bridge.test.ts` die Liste `awaitingLb40cA` (`job.started-too-late`, `job.opening-full`);
- `maxJobsPerOpeningDefault` wird durch `engineConfig.maxJobsPerOpening` ersetzt.

## 8. Offen für UI-2/UI-3

- Ob `job.delete` in MISSED/NEEDS_ATTENTION ohne vorheriges Entschärfen erlaubt ist, entscheidet der Automat. Die Demo erlaubt es außerhalb der aktiven Zustände.
- `serverOffset` liefert der Host aus der letzten Uhrmessung. `EngineNotice` enthält ihn nicht.
- Ein Live-Protokoll („Während des Laufs“, 05 §3.6) ist nicht im UI-0-Umfang. Es braucht ein eigenes Ereignis aus der Timeline und gehört zu UI-3/UI-4.
