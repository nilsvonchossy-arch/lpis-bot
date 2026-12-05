# IPC-Vertrag Engine-Host ↔ Oberfläche (UI-0, Stand UI-3-H4)

Stand: UI-3-H4 (Branch `agent/worker-4-host`, auf fa657cc mit LB-40c-A). Code: [`src/shared/app-bridge.ts`](../../src/shared/app-bridge.ts) (Typen), [`src/shared/ipc-contract.ts`](../../src/shared/ipc-contract.ts) (Laufzeitprüfung, D-179), [`src/preload/preload.cts`](../../src/preload/preload.cts) (`window.platzhirsch`), [`src/main/ipc.ts`](../../src/main/ipc.ts) (Kanäle, Absender-Prüfung), [`src/renderer/demo-bridge.ts`](../../src/renderer/demo-bridge.ts) (Schein-API). Vorgaben: OR-UI1 §3 (UI-0), OR-SHELL §5, OR-HOST §4.

Kurzfassung:
- **Was:** Ein typisierter Vertrag mit 10 Befehlen und 8 Ereignissen zwischen dem künftigen Engine-Host im Main-Prozess (UI-3) und der Oberfläche (UI-1/UI-4). Die Ereignisse spiegeln `EngineNotice` aus `src/core/ports.ts`.
- **Kann:** Die Oberfläche lässt sich mit `demo-bridge` ohne Electron und ohne Engine im Browser bauen, fotografieren und testen. Die Demo deckt alle Kartenzustände ab.
- **Nie:** Texte im Vertrag (nur Schlüssel aus `texte.ts`, Ausnahme LPIS-Originaltext), echte Daten in der Demo (P-003), ein Klick oder Request im Renderer.
- **Womit:** TypeScript-Typen, eine reine Abbildung `toAppEvent`, keine neuen Pakete (P-007).
- **Entscheidung:** `app-bridge.ts` ist der Vertrag; `ipc-contract.ts` prüft ihn zur Laufzeit in beide Richtungen (D-179, Abschnitt 6).

## 1. Aufbau

```
Engine (src/core) ──EngineEventSink.report(EngineNotice)──► Engine-Host (Main, UI-3)
                                                              │  toAppEvent(notice, serverOffset)
                                                              ▼
Renderer ◄──── AppEvent (subscribe) ─────── window.platzhirsch (Preload)  ── im Browser: demo-bridge
Renderer ───── invoke(type, payload) → Result ─►
```

- Der Renderer kennt nur `AppBridge` (`invoke`, `subscribe`). In Electron stellt der Preload sie als `window.platzhirsch` bereit (OR-SHELL §5; ersetzt `window.api` aus 03 §3), im Browser `createDemoBridge()`.
- Kanäle: `platzhirsch:invoke` (Befehl als `{ type, payload }`) und `platzhirsch:event` (Ereignis). Der Preload reicht nie `ipcRenderer` selbst durch und läuft im Sandbox-Preload nur mit `require("electron")`.
- Der Hauptprozess nimmt Befehle nur vom eigenen Hauptfenster an (WebContents-ID, Hauptframe, `file:`). Jede Nutzlast geht durch `validateCommand`; Unbekanntes wird mit `invalid-payload` abgelehnt und ohne Inhalt protokolliert. Antworten und Ereignisse prüft er vor dem Senden (`validateReply`, `validateEvent`); was nicht dem Vertrag entspricht, wird nicht gesendet.
- Jeder Befehl antwortet mit `Result<Antwort, AppCommandError>`. Fehler sind Werte, keine Ausnahmen (L5).
- Beim Start holt die Oberfläche `app.snapshot`, danach kommen nur Ereignisse.

## 2. Befehle (Renderer → Main)

| Befehl | Nutzlast | Antwort | Engine-Gegenstück |
|---|---|---|---|
| `app.snapshot` | – | `AppSnapshot` (Aufträge, Session, Uhr, Grenzen, Plan) | Host-Zustand (neu gegenüber OR-UI1, für den Start nötig) |
| `job.create` | `{ draft }` | `JobView` | `JobSpec` + `validate` |
| `job.update` | `{ id, draft }` | `JobView` | `edit` + `validate` |
| `job.delete` | `{ id }` | `{ id }` | `archive` (nicht in aktiven Zuständen) |
| `job.arm` | `{ id, revision? }` | `JobView` | `arm`; Fünfergrenze (D-172). Mit synthetischer Signatur im Live-Modus fragt der **Hauptprozess** je Scharfschalten per nativem Dialog nach (D-250, Standard „Abbrechen“); kein Token, kein Bestätigungsfeld im Vertrag. Abbruch → `cancelled` und Meldung `job.arm-cancelled`; Fassung während des Dialogs geändert → `stale` |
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
- `opening-full` mit `opensAt` und `limit` (D-172);
- `opening-running` mit `opensAt`: Die Aufträge dieser Öffnung laufen schon. Ein weiterer kann nicht beitreten, weil Wartepunkt, Zählfenster und Session-Bremse nur innerhalb eines Engine-Laufs gemeinsam sind (D-109, D-128, D-049 a). Der Host startet den Lauf einer Öffnung gemeinsam zum Startpunkt `opensAt − preflightBefore − keepaliveEvery`;
- `opening-passed` mit `opensAt`: Die Öffnung ist ab Beginn des Zählfensters (`opensAt − openingUncertainty`) verstrichen; möglich ist nur „Jetzt anmelden“ (AC-26);
- `too-many-jobs` mit `limit`: Höchstzahl gleichzeitiger Aufträge (`engineConfig.maxParallelJobs`, AC-10);
- `cancelled` (UI-3-ANSCHLUSS, GP24 G2): Löschen im Bestätigungsdialog des Hauptprozesses abgelehnt, nichts geändert.

**Löschen (GP24 G2):** In der App fragt der Hauptprozess selbst nach (nativer Dialog, „Behalten“ ist Standard), dann
prüft er den Auftrag erneut. Der Preload meldet das mit `hostConfirmsDelete: true`; die Oberfläche schickt `job.delete`
dann ohne eigene Rückfrage. Ohne diese Kennung (Klickdummy, Tests) fragt die Oberfläche selbst.

**Studienplan (GP24 G1):** Host und Vertrag nehmen einen Plan nur innerhalb von `planLimits` an (höchstens 500
Planpunkte, 100 Gruppen je Planpunkt, Zeitpunkte im darstellbaren Datumsbereich); sonst `unavailable`, laut im
Protokoll (`host.plan-rejected`, ohne Werte). Einen Studienplan-Leser gibt es noch nicht (`loadPlan` ist nicht
verdrahtet); die Grenze gilt für jede künftige Quelle.

Die Texte zu den drei neuen Fehlern stehen in `texte.ts` (`jobList.errors`, P-004, OR-HOST §4); die Oberfläche liest sie über `texts.app.errors` (LB-UI-INT).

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

## 6. Laufzeitprüfung `src/shared/ipc-contract.ts` (D-179)

Die ältere Skizze (LB-T2a, 03.12.) ist in UI-3-H4 umgebaut. Die Guards sind geblieben (geschlossene Objekte, keine Getter, kein fremder Prototyp, keine Symbol-Schlüssel); die Schemas folgen jetzt `app-bridge.ts`:
- `validateCommand` für die 10 Befehle, `validateEvent` für die 8 Ereignisse, `validateReply` für die Erfolgsantworten.
- Die Typprüfung `contractMatches` verlangt, dass Guards und App-Bridge-Typen in beide Richtungen übereinstimmen; sonst bricht `tsc`.
- Die Guards dienen auch dem Store beim Lesen (OR-SHELL §4).
- Nicht übernommen aus der Skizze: `run.check`/`run.dry`, `settings.*`, `diagnostics.export`, `update.status`. Sie kommen mit ihrem Auftrag.

## 7. Angleich an LB-40c-A (erledigt in UI-3-H4)

Die Vorgriffe aus UI-0 sind entfallen: `AppAttentionReason` ist gleich `AttentionReason`, `NotifyPayload` gleich der Engine-Meldung (inkl. `source: "opening"`), `position` kommt aus `ports.ts`. `maxJobsPerOpeningDefault` liest `engineConfig.maxJobsPerOpening`. Die Liste `awaitingLb40cA` im demo-bridge-Test ist leer.

## 8. Offen für UI-2/UI-3

- Ob `job.delete` in MISSED/NEEDS_ATTENTION ohne vorheriges Entschärfen erlaubt ist, entscheidet der Automat. Die Demo erlaubt es außerhalb der aktiven Zustände.
- `serverOffset` liefert der Host aus der letzten Uhrmessung. `EngineNotice` enthält ihn nicht.
- Ein Live-Protokoll („Während des Laufs“, 05 §3.6) ist nicht im UI-0-Umfang. Es braucht ein eigenes Ereignis aus der Timeline und gehört zu UI-3/UI-4.
