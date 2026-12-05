# LB-T0-3 Engine-Probe (Entwurf, worker-2, LB-03b + LB-03c)

## LB-20 Teil B: Messung am Endstand `af51bcc` (2026-12-05, worker-2)

- Konfiguration: `ENGINE_PROBE=1 ENGINE_PROBE_SERIES=c ENGINE_PROBE_RUNS=5` (S01–S04 je 5 = 20 Läufe), Spec prüft selbst (min(arrival) ≥ 0, Treffer 0–60 ms ≥ 95 %, LB-20 Teil B, 0b171f9). Prüfkopie per git archive; Rohdaten `evidence-entwurf/lb20/t0-3-runs.json`, Log `lb20/t0-3.txt`.
- **Ergebnis: 20/20 in 0–60 ms, Ankunft min 30.4 / Median 40.5 / max 55.8 ms, keine Ankunft < 0 ms**; Spec grün (1 passed, 6,1 min).

| Lauf | Szenario | PC-Fehler ms | RTT ms | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | inFlight | Ergebnis | Loads | Klicks | sanft |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | S01 | 2000 | 20 | ntp | 15 | 55.8 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 2 | S02 | 2000 | 50 | ntp | 15 | 41.4 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 3 | S03 | 2000 | 100 | web | 6.9 | 37.1 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 4 | S04 | 2000 | 150 | web | 6.3 | 34.1 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 5 | S01 | -2000 | 200 | ntp | 15 | 38.4 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 6 | S02 | -2000 | 20 | ntp | 15 | 50.3 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 7 | S03 | -2000 | 50 | web | 6.4 | 33.4 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 8 | S04 | -2000 | 100 | web | 7 | 32.8 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 9 | S01 | 1500 | 150 | ntp | 15 | 41.3 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 10 | S02 | 2000 | 200 | ntp | 15 | 43.1 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 11 | S03 | 1500 | 20 | web | 6.7 | 31.2 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 12 | S04 | 1500 | 50 | web | 5.8 | 40.5 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 13 | S01 | -1200 | 100 | ntp | 15 | 45.9 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 14 | S02 | -2000 | 150 | ntp | 15 | 46 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 15 | S03 | -1200 | 200 | web | 6.1 | 38.8 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 16 | S04 | -1200 | 20 | web | 7.4 | 32.1 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 17 | S01 | 700 | 50 | ntp | 15 | 43.8 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 18 | S02 | 2000 | 100 | ntp | 15 | 53.5 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 19 | S03 | 700 | 150 | web | 5.9 | 36.7 | ja | 1 | REGISTERED | 1 | 1 | ja |
| 20 | S04 | 700 | 200 | web | 6.2 | 30.4 | ja | 1 | REGISTERED | 1 | 1 | ja |


- **LB-03c-Messungen auf Commit `91603e7`** (HEAD nach Merge e135650, D-037 Präzisierung b, LB-R4 mit BUSY-Fix). Messwerkzeug: `tests/e2e/engine-probe.spec.ts` mit `ENGINE_PROBE=1 ENGINE_PROBE_SERIES=<serie> ENGINE_PROBE_RUNS=10`; Tabelle: `node scripts/engine-probe-tabelle.mjs <commit>`.
- Aufbau je Lauf: frischer Fake-LPIS (LB-10/LB-13, `openingAlignment: "exact"`, `opensInSec: 18`) auf 127.0.0.1, Client im selben Prozess: Playwright-Chromium 1.65.1, `PlaywrightPageAdapter`, `ClockService` (HTTP-Date-HEADs gegen denselben Ursprung, Sekundenkanten-Messung), `fireAt`, `runFireLoop` mit echtem DOM-Klick.
- **Ankunft = `relativeToOpeningMs` des ersten Kurs-GETs nach fireAt laut Server**, erfasst nach dem Hinweg `forwardMs`. `processingMs` = Verarbeitungszeit des Servers vor dem Date-Stempel bei diesem Request.
- Serien a/b/p: **ohne Zeitserver** (nur Web-Uhr), damit Hinweganteil und Verarbeitungszeit auf die geprüfte Schätzung wirken; Szenario S01, PC-Fehler aus der festen Liste bis ±2 s. Serie a: RTT exakt 200 ms; b/p: RTT 20–200 ms ±3 ms. Serie c: S01–S04 mit Szenario-Zeitserver wie in LB-03b (S03 ohne, S04 verworfen).
- Die LB-03b-Messung (40 Läufe auf `f7dc6fb`) steht in der Git-Historie dieser Datei und in `engine-probe-runs.json` (unverändert).

## Übersicht

| Serie | Bedingung | Erwartung | Läufe | Ankunft min / Median / max ms | < 0 ms | 0–60 ms | REGISTERED | inFlight = 1 | Sanftheit |
|---|---|---|---|---|---|---|---|---|---|
| a70 | D-037 Auflage 4 (a): Hinweganteil 0,7 bei RTT 200 ms (Hinweg 140 ms, Rückweg 60 ms) | 0–60 ms | 10 | 26.5 / 30.3 / 37.8 | 0 | 10/10 = 100.0 % | 10/10 | 10/10 | 10/10 |
| a30 | D-037 Auflage 4 (a): Hinweganteil 0,3 bei RTT 200 ms (Hinweg 60 ms, Rückweg 140 ms) | 0–60 ms | 10 | 25.9 / 32.2 / 41.2 | 0 | 10/10 = 100.0 % | 10/10 | 10/10 | 10/10 |
| b30 | D-037 Auflage 4 (b): Hinweg ab der Öffnung +30 ms gegenüber der Messung, symmetrische Basis | später, nie < 0 ms | 10 | 57.4 / 61.4 / 72 | 0 | 3/10 = 30.0 % | 10/10 | 10/10 | 10/10 |
| p | D-037 Präzisierung (a): Verarbeitungszeit 0–15 ms vor dem Date-Stempel | ≥ 0 ms | 10 | 17 / 22.6 / 36.4 | 0 | 10/10 = 100.0 % | 10/10 | 10/10 | 10/10 |
| c | D-037 Auflage 4 (c) / AC-25 T0-3: S01–S04 Standard (PC-Fehler ±2 s, RTT 20–200 ms) | ≥ 95 % in 0–60 ms | 40 | 24.6 / 35.5 / 50 | 0 | 40/40 = 100.0 % | 40/40 | 40/40 | 40/40 |

Keine Ankunft vor der Öffnung (< 0 ms) in irgendeiner Serie.

## Serie a70: D-037 Auflage 4 (a): Hinweganteil 0,7 bei RTT 200 ms (Hinweg 140 ms, Rückweg 60 ms)

Erwartung: 0–60 ms.

| Lauf | Szenario | PC-Fehler ms | RTT ms | Hinweganteil | forwardMs | processingMs | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | Fenster | im Fenster | inFlightAtArrival | Ergebnis | Warnungen |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | S01 | 2000 | 200 | 0.7 | 140 | 0 | web | 6.6 | 36.7 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 2 | S01 | -2000 | 200 | 0.7 | 140 | 0 | web | 5.6 | 30.4 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 3 | S01 | 1500 | 200 | 0.7 | 140 | 0 | web | 7 | 30.3 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 4 | S01 | -1200 | 200 | 0.7 | 140 | 0 | web | 6.6 | 30.1 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 5 | S01 | 700 | 200 | 0.7 | 140 | 0 | web | 6.3 | 27.3 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 6 | S01 | -400 | 200 | 0.7 | 140 | 0 | web | 6.4 | 26.5 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 7 | S01 | 0 | 200 | 0.7 | 140 | 0 | web | 7 | 28.7 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 8 | S01 | 1999 | 200 | 0.7 | 140 | 0 | web | 6.1 | 30.2 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 9 | S01 | -1999 | 200 | 0.7 | 140 | 0 | web | 6.3 | 37.8 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 10 | S01 | 250 | 200 | 0.7 | 140 | 0 | web | 7 | 34.2 | ja | 0–60 | ja | 1 | REGISTERED | – |

## Serie a30: D-037 Auflage 4 (a): Hinweganteil 0,3 bei RTT 200 ms (Hinweg 60 ms, Rückweg 140 ms)

Erwartung: 0–60 ms.

| Lauf | Szenario | PC-Fehler ms | RTT ms | Hinweganteil | forwardMs | processingMs | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | Fenster | im Fenster | inFlightAtArrival | Ergebnis | Warnungen |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | S01 | 2000 | 200 | 0.3 | 60 | 0 | web | 6.2 | 39.3 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 2 | S01 | -2000 | 200 | 0.3 | 60 | 0 | web | 6.1 | 41.2 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 3 | S01 | 1500 | 200 | 0.3 | 60 | 0 | web | 6.9 | 31.2 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 4 | S01 | -1200 | 200 | 0.3 | 60 | 0 | web | 6.6 | 32.7 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 5 | S01 | 700 | 200 | 0.3 | 60 | 0 | web | 5.5 | 25.9 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 6 | S01 | -400 | 200 | 0.3 | 60 | 0 | web | 5.4 | 37.8 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 7 | S01 | 0 | 200 | 0.3 | 60 | 0 | web | 6.8 | 27.4 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 8 | S01 | 1999 | 200 | 0.3 | 60 | 0 | web | 6.6 | 31.6 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 9 | S01 | -1999 | 200 | 0.3 | 60 | 0 | web | 6.7 | 33 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 10 | S01 | 250 | 200 | 0.3 | 60 | 0 | web | 6.7 | 31.5 | ja | 0–60 | ja | 1 | REGISTERED | – |

## Serie b30: D-037 Auflage 4 (b): Hinweg ab der Öffnung +30 ms gegenüber der Messung, symmetrische Basis

Erwartung: später, nie < 0 ms.

| Lauf | Szenario | PC-Fehler ms | RTT ms | Hinweganteil | forwardMs | processingMs | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | Fenster | im Fenster | inFlightAtArrival | Ergebnis | Warnungen |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | S01 | 2000 | 20 | 0.5 | 41.5 | 0 | web | 5.7 | 72 | nein | ≥ 0 | ja | 1 | REGISTERED | – |
| 2 | S01 | -2000 | 50 | 0.5 | 55 | 0 | web | 6.9 | 67.7 | nein | ≥ 0 | ja | 1 | REGISTERED | – |
| 3 | S01 | 1500 | 100 | 0.5 | 81 | 0 | web | 6.5 | 67.4 | nein | ≥ 0 | ja | 1 | REGISTERED | – |
| 4 | S01 | -1200 | 150 | 0.5 | 106.5 | 0 | web | 7 | 60.9 | nein | ≥ 0 | ja | 1 | REGISTERED | – |
| 5 | S01 | 700 | 200 | 0.5 | 128.5 | 0 | web | 6.1 | 57.4 | ja | ≥ 0 | ja | 1 | REGISTERED | – |
| 6 | S01 | -400 | 20 | 0.5 | 40.5 | 0 | web | 7.3 | 60.5 | nein | ≥ 0 | ja | 1 | REGISTERED | – |
| 7 | S01 | 0 | 50 | 0.5 | 56 | 0 | web | 6.4 | 58.1 | ja | ≥ 0 | ja | 1 | REGISTERED | – |
| 8 | S01 | 1999 | 100 | 0.5 | 80 | 0 | web | 6.4 | 59.7 | ja | ≥ 0 | ja | 1 | REGISTERED | – |
| 9 | S01 | -1999 | 150 | 0.5 | 105.5 | 0 | web | 8 | 66.3 | nein | ≥ 0 | ja | 1 | REGISTERED | – |
| 10 | S01 | 250 | 200 | 0.5 | 130.5 | 0 | web | 6.2 | 61.9 | nein | ≥ 0 | ja | 1 | REGISTERED | – |

## Serie p: D-037 Präzisierung (a): Verarbeitungszeit 0–15 ms vor dem Date-Stempel

Erwartung: ≥ 0 ms.

| Lauf | Szenario | PC-Fehler ms | RTT ms | Hinweganteil | forwardMs | processingMs | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | Fenster | im Fenster | inFlightAtArrival | Ergebnis | Warnungen |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | S01 | 2000 | 20 | 0.5 | 11 | 5.7 | web | 7.9 | 36.4 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 2 | S01 | -2000 | 50 | 0.5 | 26 | 3.3 | web | 5.9 | 24.5 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 3 | S01 | 1500 | 100 | 0.5 | 50 | 8.4 | web | 6.3 | 21.7 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 4 | S01 | -1200 | 150 | 0.5 | 76.5 | 12.4 | web | 6.8 | 24.3 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 5 | S01 | 700 | 200 | 0.5 | 98.5 | 0.2 | web | 7.9 | 18.7 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 6 | S01 | -400 | 20 | 0.5 | 10.5 | 1.3 | web | 10.4 | 34.8 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 7 | S01 | 0 | 50 | 0.5 | 24 | 1.3 | web | 7.4 | 22.6 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 8 | S01 | 1999 | 100 | 0.5 | 50.5 | 7.6 | web | 8.2 | 17 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 9 | S01 | -1999 | 150 | 0.5 | 74.5 | 9.3 | web | 6.9 | 22.6 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 10 | S01 | 250 | 200 | 0.5 | 98.5 | 11.4 | web | 5.7 | 21.9 | ja | 0–60 | ja | 1 | REGISTERED | – |

## Serie c: D-037 Auflage 4 (c) / AC-25 T0-3: S01–S04 Standard (PC-Fehler ±2 s, RTT 20–200 ms)

Erwartung: ≥ 95 % in 0–60 ms.

| Lauf | Szenario | PC-Fehler ms | RTT ms | Hinweganteil | forwardMs | processingMs | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | Fenster | im Fenster | inFlightAtArrival | Ergebnis | Warnungen |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | S01 | 2000 | 20 | 0.5 | 9 | 0 | ntp | 15 | 50 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 2 | S02 | 2000 | 50 | 0.5 | 26 | 0 | ntp | 15 | 36.1 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 3 | S03 | 2000 | 100 | 0.5 | 49 | 0 | web | 6.8 | 28.7 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 4 | S04 | 2000 | 150 | 0.5 | 75 | 0 | web | 6.3 | 27.3 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 5 | S01 | -2000 | 200 | 0.5 | 99 | 0 | ntp | 15 | 38.2 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 6 | S02 | -2000 | 20 | 0.5 | 9.5 | 0 | ntp | 15 | 42.4 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 7 | S03 | -2000 | 50 | 0.5 | 26 | 0 | web | 6.4 | 27.7 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 8 | S04 | -2000 | 100 | 0.5 | 50 | 0 | web | 5.5 | 28 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 9 | S01 | 1500 | 150 | 0.5 | 75 | 0 | ntp | 15 | 39.1 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 10 | S02 | 2000 | 200 | 0.5 | 100 | 0 | ntp | 15 | 37.1 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 11 | S03 | 1500 | 20 | 0.5 | 9.5 | 0 | web | 7 | 28.6 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 12 | S04 | 1500 | 50 | 0.5 | 25 | 0 | web | 6.3 | 32.8 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 13 | S01 | -1200 | 100 | 0.5 | 51 | 0 | ntp | 15 | 41.3 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 14 | S02 | -2000 | 150 | 0.5 | 74 | 0 | ntp | 15 | 41 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 15 | S03 | -1200 | 200 | 0.5 | 101 | 0 | web | 6.9 | 27.4 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 16 | S04 | -1200 | 20 | 0.5 | 10.5 | 0 | web | 6.7 | 39.2 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 17 | S01 | 700 | 50 | 0.5 | 26 | 0 | ntp | 15 | 42.9 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 18 | S02 | 2000 | 100 | 0.5 | 50 | 0 | ntp | 15 | 33.7 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 19 | S03 | 700 | 150 | 0.5 | 76 | 0 | web | 6.3 | 30.5 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 20 | S04 | 700 | 200 | 0.5 | 99.5 | 0 | web | 5.8 | 38.7 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 21 | S01 | -400 | 20 | 0.5 | 9 | 0 | ntp | 15 | 40.4 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 22 | S02 | -2000 | 50 | 0.5 | 25 | 0 | ntp | 15 | 36.6 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 23 | S03 | -400 | 100 | 0.5 | 51.5 | 0 | web | 6.9 | 35 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 24 | S04 | -400 | 150 | 0.5 | 76 | 0 | web | 7 | 34 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 25 | S01 | 0 | 200 | 0.5 | 99 | 0 | ntp | 15 | 34.3 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 26 | S02 | 2000 | 20 | 0.5 | 10 | 0 | ntp | 15 | 38.5 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 27 | S03 | 0 | 50 | 0.5 | 24 | 0 | web | 6.1 | 31.1 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 28 | S04 | 0 | 100 | 0.5 | 49 | 0 | web | 6.5 | 29.5 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 29 | S01 | 1999 | 150 | 0.5 | 74 | 0 | ntp | 15 | 38.9 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 30 | S02 | -2000 | 200 | 0.5 | 101 | 0 | ntp | 15 | 41.3 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 31 | S03 | 1999 | 20 | 0.5 | 9.5 | 0 | web | 5.7 | 25.6 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 32 | S04 | 1999 | 50 | 0.5 | 25 | 0 | web | 6.6 | 25.2 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 33 | S01 | -1999 | 100 | 0.5 | 50.5 | 0 | ntp | 15 | 36.6 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 34 | S02 | 2000 | 150 | 0.5 | 75 | 0 | ntp | 15 | 41.2 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 35 | S03 | -1999 | 200 | 0.5 | 99 | 0 | web | 7.2 | 29.8 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 36 | S04 | -1999 | 20 | 0.5 | 10.5 | 0 | web | 7 | 30.3 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
| 37 | S01 | 250 | 50 | 0.5 | 26 | 0 | ntp | 15 | 36 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 38 | S02 | -2000 | 100 | 0.5 | 50.5 | 0 | ntp | 15 | 40 | ja | 0–60 | ja | 1 | REGISTERED | – |
| 39 | S03 | 250 | 150 | 0.5 | 75.5 | 0 | web | 6 | 31.7 | ja | 0–150 | ja | 1 | REGISTERED | – |
| 40 | S04 | 250 | 200 | 0.5 | 99 | 0 | web | 6.6 | 24.6 | ja | 0–60 | ja | 1 | REGISTERED | ntp-rejected |
