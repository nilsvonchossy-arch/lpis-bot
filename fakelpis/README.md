# Fake-LPIS v1

`startFakeLpis({ scenario: loadScenario("S12") })` startet den synthetischen Server auf `127.0.0.1` mit einem freien Port. Die Rückgabe liefert `baseUrl`, `opensAtMs`, `getRequests()`, `getGentleness()` und `close()`. Für Tests ohne TCP liefert `createFakeLpis()` denselben HTTP-Handler für einen Speicherstream.

Die JSON-Dateien ergänzen `scenarios/standard.json`. Abschnitte für Latenz, Session und Störungen werden zusammengeführt. Eine eigene Planpunktliste ersetzt die Standardliste. Die Zeitwerte in `fillCurve` beziehen sich in Sekunden auf die echte Öffnung. Jeder Punkt setzt die Zahl der durch andere belegten Plätze. Sinkende Werte simulieren frei werdende Plätze. Alle Kurse, Anmeldungen und Texte sind synthetisch.

Die Öffnung fällt standardmäßig auf die volle Serverminute. Für kurze Messläufe kann das Szenario zum Beispiel `{ ...loadScenario("S01"), opensInSec: 3, openingAlignment: "exact" }` verwenden. `opensAtMs` liegt dann exakt drei Sekunden nach dem Start auf der verschobenen Serveruhr. Liegt die Öffnung dann nicht auf einer vollen Minute, zeigt die Kursseite „ab TT.MM.JJJJ hh:mm:ss“ (bei Bruchteilen mit „,mmm“) statt der abgerundeten Minute davor (PR-08b Z4). Der Parser der Engine lehnt diesen Wert laut ab (D-047). Engine-Läufe gegen eine exakte Öffnung übergeben sie deshalb als `exactInstant(fake.opensAtMs / 1000)`.

`app` und `expectedApp` beschreiben Eingaben und Sollverhalten für spätere App- und Engine-Tests. Die Servertests belegen die HTTP-Eigenschaften, die diese Fälle benötigen. Sie prüfen weder Zeitmessung und Disposition der Engine noch Betriebssystemalarme oder App-Neustarts.

## Sanftheitszähler

- Eine Navigation zählt im halboffenen Fenster von der tatsächlichen Öffnung bis 10 Sekunden danach, wenn sie per `GET` oder `POST` den Studienplan, eine LV- oder eine Prüfungsseite aufruft. Ein Klick (POST mit voller Antwortseite) zählt also mit, wie im Budget der Engine (Laden + Absenden, AC-08, PR-08b Z1). Die Obergrenze ist 15 je Auftrag, auch über einen Sessionwechsel hinweg. `HEAD` zählt nicht.
- Synthetische Clients können `x-fake-job` und `x-fake-tab` setzen. Verwende pro Auftrag und pro Tab dieselbe Kennung über Sessionwechsel hinweg. Ohne Kennungen wird der Planpunkt als Auftrag und die Kombination aus Session und Auftrag als Tab verwendet. GET-Keepalives werden über `x-fake-purpose: keepalive` gekennzeichnet. Die Mindestlücke ist 120 Sekunden je Auftrag.
- `getGentleness()` liefert pro Auftrag und Session `pageLoadsFirst10s` (nur GET), `navigationsFirst10s` (GET + POST), `minKeepaliveGapMs` und `maxConcurrentRequests`. `jobPageLoadsFirst10s`, `jobNavigationsFirst10s` und `jobMinKeepaliveGapMs` fassen dieselben Werte pro Auftrag über Sessions zusammen. `passed` verlangt `jobNavigationsFirst10s` ≤ 15. `passed` berücksichtigt diese Auftragssummen und die Zustandsdauer der Requests im Tab bis `finish` oder `close`. Auch ein POST oder HEAD kann eine Parallelitätsverletzung auslösen.

`getRequests()` meldet `inFlightAtArrival` einschließlich des angekommenen Requests. Bei fehlender Auftrags- oder Tab-Zuordnung steht dort `null`. `completedAtMs` bleibt bis `finish` oder `close` auf `null`.

## Hin- und Rückweg

`latency.normalMs` und `latency.atOpeningMs` geben die Basis-RTT an. Der Server wählt sie anhand des Versandzeitpunkts. `latency.forwardShare` bestimmt den Hinweganteil zwischen 0 und 1. Standard ist 0,5. Bei 200 ms RTT und 0,7 dauert der Hinweg 140 ms und der Rückweg 60 ms.

`latency.forwardExtraMsAfterOpening` verlängert den Hinweg ab der Öffnung um den angegebenen Betrag. Der Zuschlag greift, wenn die Ankunft ohne Zuschlag auf oder nach der Öffnung läge. Damit greift er auch bei einem kurz vor der Öffnung abgeschickten Reload. Standard ist 0 ms. Der Rückweg bleibt bei 60 ms, wenn der Hinweg im Beispiel um 30 ms auf 170 ms steigt.

Die beiden Felder können in der Szenario-JSON unter `latency` stehen. `startFakeLpis` und `createFakeLpis` akzeptieren auch eine partielle `latency`-Startoption, deren Felder die Szenariowerte überschreiben.

```ts
const fake = await startFakeLpis({
  scenario: loadScenario("S04"),
  latency: { normalMs: [200, 200], atOpeningMs: [200, 200], forwardShare: 0.7 },
});
```

`getRequests()` liefert pro Request `forwardMs` mit dem gewählten Hinweg einschließlich Zuschlag. `arrivedAtMs` und `relativeToOpeningMs` werden nach diesem Hinweg erfasst. Der `Date`-Header stammt aus der Zeit vor dem Rückweg. Bei einer gestreamten Warteseite gilt die Rückweglatenz auch für den letzten Antwortteil.

Die S12-Warteseite liefert Wartetext und anschließende Tabelle in einer HTTP-Antwort. Der TCP-Loopback-Test verlangt einen funktionierenden Bind. In einer Sandbox, die den Bind mit `EPERM` verweigert, erlaubt `FAKELPIS_ALLOW_SKIP_TCP=1 npm test` das Überspringen dieses Tests.

## Verarbeitungszeit vor dem Date-Stempel

`processingMsBeforeDate` steht auf oberster Ebene der Szenario-JSON oder in den Optionen von `startFakeLpis` und `createFakeLpis`. Die Startoption hat Vorrang. Zulässig sind ein fester Wert in Millisekunden und ein Paar `[min, max]` mit `0 <= min <= max <= 100`. Der Standardwert ist 0 ms. Der Server zieht Bereichswerte gleichverteilt aus derselben `random`-Quelle wie die RTT. Mit einer Zufallsfunktion mit festem Seed lässt sich die Folge reproduzieren.

Für LB-03c kann der Fake-LPIS mit 0–15 ms Verarbeitungszeit gestartet werden.

```ts
const fake = await startFakeLpis({
  scenario: loadScenario("S04"),
  processingMsBeforeDate: [0, 15],
});
```

Bei `HEAD /` und Kurs-GETs erfasst der Server die Ankunft nach dem Hinweg. Er wartet die im Rohrecord als `processingMs` ausgewiesene Verarbeitungszeit vor dem Date-Stempel und startet dann den Rückweg. Der HTTP-Date-Header gibt die Zeit in ganzen Sekunden aus. `arrivedAtMs` und `relativeToOpeningMs` bezeichnen den Ankunftszeitpunkt.

## Lastfenster und FIFO-Schlange

`openingLoad` ist eine optionale Szenario- oder Startoption. Das Fenster `[fromMs, toMs)` gilt relativ zur tatsächlichen Öffnung und bezieht sich auf die Ankunft nach dem Hinweg. Im Fenster erhalten Kurs-GETs und POSTs eine aus `waitMs: [min, max]` gezogene Mindestwartezeit von 0 bis 40.000 ms. Die vorhandene `random`-Quelle steuert die Ziehung. Ein späterer Request wartet mindestens bis die älteren Einträge verarbeitet sind. Nach dem Fenster wird die Schlange in derselben Reihenfolge abgebaut. Die Netzwerk-RTT fällt zusätzlich an.

`decideAt: "processing"` (H-A) beurteilt die Öffnung beim Beginn der Verarbeitung nach der Wartezeit. `decideAt: "arrival"` (H-B) verwendet dafür die Ankunft. Die verfügbare Platzzahl und die Vergabe richten sich in beiden Modi nach der Verarbeitungsreihenfolge. Ein gesperrtes Formular bleibt gesperrt.

Mit `foreign: { count, fromMs, toMs, sppId, lv }` lassen sich zusätzliche Hand-Nutzer für eine synthetische Gruppe einplanen. Ihre Ankünfte sind im angegebenen Zeitraum gleichverteilt. Bei Zeitgleichheit haben bereits eingeplante Fremd-Requests Vorrang. Jeder Fremd-Request versucht, bei der Verarbeitung einen Fixplatz zu nehmen. Diese rein serverseitigen Einträge erscheinen mit `foreign: true` im Rohrecord. Der Sanftheitszähler zählt die HTTP-Requests der Aufträge.

`getRequests()` weist für Kurszugriffe im Modell `queuePosition` (Rang bei Eintritt, ab 1, sonst `null`), `processingStartedAtMs`, `decision` (`open` oder `locked`), `responseAtMs` (Date-Stempel vor dem Rückweg) und gegebenenfalls `placement` aus. `completedAtMs` bezeichnet den HTTP-Abschluss. Der Abruf führt die serverseitigen Fremd-Requests bis zur aktuellen Fake-Uhr nach.

```ts
const fake = await startFakeLpis({ scenario: loadScenario("S29") });
```

## Szenarien und Servertests

Die Szenario-Tests stehen in [`tests/integration/fake-lpis-scenarios.test.ts`](../tests/integration/fake-lpis-scenarios.test.ts). Jeder Test prüft auch den Sanftheitszähler.

| Szenario | Datei | Testfall |
|---|---|---|
| S01 · Erstwahl frei | [S01.json](scenarios/S01.json) | `S01 Serververhalten und Sanftheit` |
| S02 · Falsche PC-Uhr | [S02.json](scenarios/S02.json) | `S02 Serververhalten und Sanftheit` |
| S03 · Nur HTTP-Date | [S03.json](scenarios/S03.json) | `S03 Serververhalten und Sanftheit` |
| S04 · Server-Uhr weicht von NTP ab | [S04.json](scenarios/S04.json) | `S04 Serververhalten und Sanftheit` |
| S05 · Erstwahl wird voll | [S05.json](scenarios/S05.json) | `S05 Serververhalten und Sanftheit` |
| S06 · Warteliste der Erstwahl | [S06.json](scenarios/S06.json) | `S06 Serververhalten und Sanftheit` |
| S07 · Mehrere Wartelisten | [S07.json](scenarios/S07.json) | `S07 Serververhalten und Sanftheit` |
| S08 · Platz wird frei | [S08.json](scenarios/S08.json) | `S08 Serververhalten und Sanftheit` |
| S09 · Wettlauf während des Klicks | [S09.json](scenarios/S09.json) | `S09 Serververhalten und Sanftheit` |
| S10 · Erste Klicks werden ignoriert | [S10.json](scenarios/S10.json) | `S10 Serververhalten und Sanftheit` |
| S11 · Öffnung später als angezeigt | [S11.json](scenarios/S11.json) | `S11 Serververhalten und Sanftheit` |
| S12 · Warteseite zur Öffnung | [S12.json](scenarios/S12.json) | `S12 Serververhalten und Sanftheit` |
| S13 · Lange Antwortzeit | [S13.json](scenarios/S13.json) | `S13 Serververhalten und Sanftheit` |
| S14 · Stiller Re-Login | [S14.json](scenarios/S14.json) | `S14 Serververhalten und Sanftheit` |
| S15 · Interaktiver Re-Login | [S15.json](scenarios/S15.json) | `S15 Serververhalten und Sanftheit` |
| S16 · Fremd-Login während FIRING | [S16.json](scenarios/S16.json) | `S16 Serververhalten und Sanftheit` |
| S17 · Schon angemeldet | [S17.json](scenarios/S17.json) | `S17 Serververhalten und Sanftheit` |
| S18 · Fünf gleichzeitige Aufträge | [S18.json](scenarios/S18.json) | `S18 Serververhalten und Sanftheit` |
| S19 · Doppelte Aufträge für einen Planpunkt | [S19.json](scenarios/S19.json) | `S19 Serververhalten und Sanftheit` |
| S20 · Geändertes Layout | [S20.json](scenarios/S20.json) | `S20 Serververhalten und Sanftheit` |
| S21 · Dialog bei Anmeldung | [S21.json](scenarios/S21.json) | `S21 Serververhalten und Sanftheit` |
| S22 · Standby und verpasste Öffnung | [S22.json](scenarios/S22.json) | `S22 Serververhalten und Sanftheit` |
| S23 · Anmeldung bereits offen | [S23.json](scenarios/S23.json) | `S23 Serververhalten und Sanftheit` |
| S24 · Nur bis-Frist bei offener Anmeldung | [S24.json](scenarios/S24.json) | `S24 Serververhalten und Sanftheit` |
| S25 · Prüflauf | [S25.json](scenarios/S25.json) | `S25 Serververhalten und Sanftheit` |
| S26 · Neustart während scharf | [S26.json](scenarios/S26.json) | `S26 Serververhalten und Sanftheit` |
| S27 · Falsch beschrifteter Abmeldebutton (K1) | [S27.json](scenarios/S27.json) | `S27 Serververhalten und Sanftheit` |
| S28 · Ladezeit 35 s | [S28.json](scenarios/S28.json) | `S28 Serververhalten und Sanftheit` |
| S29 · Schlange H-A, Entscheidung beim Verarbeiten | [S29.json](scenarios/S29.json) | `S29 Serververhalten und Sanftheit` |
| S30 · Schlange H-B, Entscheidung bei Ankunft | [S30.json](scenarios/S30.json) | `S30 Serververhalten und Sanftheit` |
| S31 · Zeile nur mit Link (Anmeldung per Link statt Formular, D-054; App: früh erkennen und laut ablehnen, 0 POST, 0 Link-GET) | [S31.json](scenarios/S31.json) | `S31 Serververhalten und Sanftheit` |

Die Grenzfälle für 15 und 16 Aufrufe, 15 GET + 1 POST (Z1), 120 Sekunden Keepalive-Abstand und überlappende Requests stehen in [`tests/unit/fake-lpis-gentleness.test.ts`](../tests/unit/fake-lpis-gentleness.test.ts).
