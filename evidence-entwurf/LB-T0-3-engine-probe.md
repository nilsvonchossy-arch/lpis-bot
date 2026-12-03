# LB-T0-3 Engine-Probe (Entwurf, worker-2, LB-03b)

- Commit des Messcodes: `f7dc6fb` · Messwerkzeug: `tests/e2e/engine-probe.spec.ts` (`ENGINE_PROBE=1 ENGINE_PROBE_RUNS=10 npx playwright test tests/e2e/engine-probe.spec.ts --workers=1`)
- Aufbau: je Lauf ein frischer Fake-LPIS (LB-06, `openingAlignment: "exact"`, `opensInSec: 18`) auf 127.0.0.1, Client im selben Prozess: Playwright-Chromium 1.65.1 über `PlaywrightPageAdapter`, `ClockService` (HTTP-Date-HEADs per Node-fetch, simulierter Zeitserver), `fireAt`, `runFireLoop` mit echtem DOM-Klick.
- PC-Uhrfehler: Engine-Uhr = wahre Zeit + Fehler (bis ±2 s). RTT je Lauf konstant (Sollwert ±3 ms), symmetrisch auf Hin- und Rückweg (Fake-LPIS LB-06), auch zur Öffnung.
- Zeitserver (simuliert): wahre Zeit + `ntpOffsetMs` des Szenarios, RTT 20 ms, ±3 ms Rauschen. S03: kein Zeitserver. S04: Serveruhr +350 ms gegen Zeitserver.
- **Ankunft = `relativeToOpeningMs` des ersten Reloads nach fireAt, gemessen vom Server** (nach der halben RTT). `inFlightAtArrival` laut Server-Zähler.

## Ergebnis

| Kennzahl | Wert |
|---|---|
| Läufe | 40 (S01–S04 je 10) |
| Ankunft 0–60 ms (T0-3, AC-06) | **40/40 = 100.0 %** |
| Im Szenariofenster (S03: 0–150 ms) | 40/40 |
| Ankunft min / Median / max | 26.0 / 35.0 / 46.8 ms |
| Ergebnis REGISTERED | 40/40 |
| `inFlightAtArrival` = 1 (nie zwei Requests im Tab) | 40/40 |
| Sanftheitszähler `passed` | 40/40 |
| Seitenaufrufe / Klicks je Lauf (max) | 1 / 1 |

- S01: 10 Läufe, Ankunft 36.0–46.8 ms, Median 41.8 ms
- S02: 10 Läufe, Ankunft 33.2–45.6 ms, Median 37.8 ms
- S03: 10 Läufe, Ankunft 26.3–34.2 ms, Median 28.9 ms
- S04: 10 Läufe, Ankunft 26.0–39.8 ms, Median 29.2 ms

## Messtabelle

| Lauf | Szenario | PC-Fehler ms | RTT ms | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | Fenster | inFlightAtArrival | Ergebnis | Warnungen |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | S01 | 2000 | 20 | ntp | 15 | 41.8 | ja | 0–60 | 1 | REGISTERED | – |
| 2 | S02 | 2000 | 50 | ntp | 15 | 42.4 | ja | 0–60 | 1 | REGISTERED | – |
| 3 | S03 | 2000 | 100 | web | 6.9 | 29.9 | ja | 0–150 | 1 | REGISTERED | – |
| 4 | S04 | 2000 | 150 | web | 6.8 | 28.4 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 5 | S01 | -2000 | 200 | ntp | 15 | 46.3 | ja | 0–60 | 1 | REGISTERED | – |
| 6 | S02 | -2000 | 20 | ntp | 15 | 35 | ja | 0–60 | 1 | REGISTERED | – |
| 7 | S03 | -2000 | 50 | web | 6.8 | 34.2 | ja | 0–150 | 1 | REGISTERED | – |
| 8 | S04 | -2000 | 100 | web | 6.4 | 27 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 9 | S01 | 1500 | 150 | ntp | 15 | 46.8 | ja | 0–60 | 1 | REGISTERED | – |
| 10 | S02 | 2000 | 200 | ntp | 15 | 39.9 | ja | 0–60 | 1 | REGISTERED | – |
| 11 | S03 | 1500 | 20 | web | 5.9 | 33.4 | ja | 0–150 | 1 | REGISTERED | – |
| 12 | S04 | 1500 | 50 | web | 6.6 | 36 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 13 | S01 | -1200 | 100 | ntp | 15 | 36 | ja | 0–60 | 1 | REGISTERED | – |
| 14 | S02 | -2000 | 150 | ntp | 15 | 35.8 | ja | 0–60 | 1 | REGISTERED | – |
| 15 | S03 | -1200 | 200 | web | 6.1 | 27.4 | ja | 0–150 | 1 | REGISTERED | – |
| 16 | S04 | -1200 | 20 | web | 6.9 | 34.9 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 17 | S01 | 700 | 50 | ntp | 15 | 39.4 | ja | 0–60 | 1 | REGISTERED | – |
| 18 | S02 | 2000 | 100 | ntp | 15 | 35.1 | ja | 0–60 | 1 | REGISTERED | – |
| 19 | S03 | 700 | 150 | web | 5.2 | 28 | ja | 0–150 | 1 | REGISTERED | – |
| 20 | S04 | 700 | 200 | web | 6 | 39.8 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 21 | S01 | -400 | 20 | ntp | 15 | 41.7 | ja | 0–60 | 1 | REGISTERED | – |
| 22 | S02 | -2000 | 50 | ntp | 15 | 45.6 | ja | 0–60 | 1 | REGISTERED | – |
| 23 | S03 | -400 | 100 | web | 6.9 | 27.3 | ja | 0–150 | 1 | REGISTERED | – |
| 24 | S04 | -400 | 150 | web | 7 | 28.4 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 25 | S01 | 0 | 200 | ntp | 15 | 40.6 | ja | 0–60 | 1 | REGISTERED | – |
| 26 | S02 | 2000 | 20 | ntp | 15 | 41.7 | ja | 0–60 | 1 | REGISTERED | – |
| 27 | S03 | 0 | 50 | web | 6.2 | 30.1 | ja | 0–150 | 1 | REGISTERED | – |
| 28 | S04 | 0 | 100 | web | 6.5 | 30 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 29 | S01 | 1999 | 150 | ntp | 15 | 42.8 | ja | 0–60 | 1 | REGISTERED | – |
| 30 | S02 | -2000 | 200 | ntp | 15 | 35.7 | ja | 0–60 | 1 | REGISTERED | – |
| 31 | S03 | 1999 | 20 | web | 7.2 | 26.3 | ja | 0–150 | 1 | REGISTERED | – |
| 32 | S04 | 1999 | 50 | web | 5.6 | 26 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 33 | S01 | -1999 | 100 | ntp | 15 | 40 | ja | 0–60 | 1 | REGISTERED | – |
| 34 | S02 | 2000 | 150 | ntp | 15 | 33.2 | ja | 0–60 | 1 | REGISTERED | – |
| 35 | S03 | -1999 | 200 | web | 6.9 | 34.1 | ja | 0–150 | 1 | REGISTERED | – |
| 36 | S04 | -1999 | 20 | web | 6.9 | 27.6 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |
| 37 | S01 | 250 | 50 | ntp | 15 | 42.8 | ja | 0–60 | 1 | REGISTERED | – |
| 38 | S02 | -2000 | 100 | ntp | 15 | 43.7 | ja | 0–60 | 1 | REGISTERED | – |
| 39 | S03 | 250 | 150 | web | 7.1 | 27.5 | ja | 0–150 | 1 | REGISTERED | – |
| 40 | S04 | 250 | 200 | web | 5.8 | 32.8 | ja | 0–60 | 1 | REGISTERED | ntp-rejected |

## Grenzen der Aussage

- Die RTT ist je Lauf konstant, auch zur Öffnung. Steigt die Latenz genau zur Öffnung (Lastspitze), kommt der Reload um die halbe Differenz zwischen gemessener und tatsächlicher RTT später an. Das prüfen die Szenarien mit Lastspitzen (S13), nicht T0-3.
- Der Zeitserver ist simuliert. Die NTP-Übertragung (UDP) ist nicht Teil der Probe (P-001, kein echter Zeitserver).
- Die Web-Schätzung setzt symmetrische Wege voraus, genau wie `fireAt` mit `trip/2`. Der Fake-LPIS teilt die RTT symmetrisch. Bei echten, unsymmetrischen Wegen kann der Fehler bis zu trip/2 betragen, der Zuschlag liegt bei 5 ms (`webAsymmetryMargin`).
- Nach dem Messlauf wurde nur die BUSY-Erkennung des Parsers für Seiten ohne Tabelle korrigiert. Diesen Pfad durchläuft keine der 40 Messungen (alle GROUPS).
- Die Rohdaten liegen in `evidence-entwurf/engine-probe-runs.json`.
