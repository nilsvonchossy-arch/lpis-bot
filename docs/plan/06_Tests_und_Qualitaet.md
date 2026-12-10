# 06 – Tests und Qualität

> Grundsatz: **Das Team testet nie gegen das echte LPIS** (Sandbox lässt es ohnehin nicht zu). Alles läuft gegen den **Fake-LPIS**, eine **Fake-Uhr** und **synthetische Fixtures, deren Struktur im Rundweg dem anonymen Erkundungsexport entspricht (D-093, D-152)** (Export aus der Erkundung T0-2). Echte Läufe macht nur Nils – vorbereitet, protokolliert, mit Timeline-Export als Beleg.
> Fat-Man-Regel: „nicht ausgeführt ≠ bestanden", „fertig = Rückgabedatei + Commit". Jede Abnahme nennt Testzahlen vorher/nachher und den Befehl.

## 1. Testpyramide

| Ebene | Was | Werkzeug | Wo läuft es |
|---|---|---|---|
| **Unit** | reine Kernfunktionen: Uhr-Mathematik, Öffnungszeit-Parser, Gruppenwahl, Klassifikation, Zustandsübergänge, Scheduler-Zeitplan, Validierung, Anonymisierer | Vitest | Sandbox, CI (Linux) |
| **Fixture** | `scan-script`/`click-script` gegen synthetische, im Rundweg bestätigte Seiten → erwartete Snapshots | Vitest + Playwright-Chromium (Seite laden, Skript ausführen) | Sandbox, CI |
| **Integration** | komplette Engine (`JobRunner`, `Scheduler`, `SessionManager`-Logik) über `PlaywrightPageAdapter` gegen Fake-LPIS, mit Fake-Latenz und verschobener Server-/PC-Uhr | Vitest/Playwright + `fakelpis/` | Sandbox, CI |
| **UI** | Renderer mit `demo-bridge` im Browser: Abläufe, Zustände, Tastatur, Fotos hell/dunkel | Playwright | Sandbox, CI |
| **Electron-Rauchtest** | App startet, Fenster, IPC-Grundbefehle, Trockenlauf gegen eingebauten Fake-LPIS | Playwright `_electron` | CI Windows + macOS (Electron-Binary nur dort) |
| **Live (Nils)** | Erkundung, Prüflauf, echter Lauf | App auf Windows | Nils' Laptop |

Qualitätsziele: Kern (`src/core`) ≥ 90 % Zeilenabdeckung; keine `any` im Kern; Import-Regel `core` ↛ `adapters/main/renderer` per Test geprüft.

## 2. Der Fake-LPIS (`fakelpis/`)

Ein lokaler Server mit `node:http` (ohne Fremdpakete), der die für die Engine relevanten Eigenheiten des echten LPIS nachbildet. Wird für Tests **und** für den Trockenlauf in der App genutzt (dann nur an `127.0.0.1`, zufälliger Port).

### 2.1 Was er können muss
| Eigenschaft | Nachbildung |
|---|---|
| Login-Kette | `/lpis` → Schein-Keycloak/Microsoft-Seiten → Redirect auf `/kdcs/<instance>/<session>/`; Modus „still" (Cookie gültig) vs. „interaktiv nötig" (Formular bleibt stehen) |
| Session im Pfad | jeder Login erzeugt neuen Pfad; **neuer Login macht alten Pfad ungültig** („nur eine Session") |
| Session-Ablauf | einstellbar (z. B. 30 min Idle oder absolut) → Redirect auf Login |
| Studienplan | Formular `ea_stupl` mit **dynamischem** Dropdown-Namen, Tabelle `b3k-data`, Planpunkt-Links `title="Lehrveranstaltungsanmeldung"`, `GP`-Links |
| LV-Seite | Struktur aus den synthetischen, im Rundweg bestätigten Fixtures (Zellklassen, `capacity_entry`, `.timestamp` „ab …/bis …", `box possible`, `td.action form` mit `anmelden` **disabled** vor Öffnung, `eintragen`, `abmelden`, `austragen`, `WLDEL…`, Link-statt-Button-Variante) |
| Anti-Bot-Felder | jedes Formular bekommt `seed` + zufällig benanntes Hidden-Feld; POST ohne beide → abgelehnt; optional „veraltetes Formular → abgelehnt" |
| Öffnung | zur vollen Minute der **Server-Uhr**; Server-Uhr gegenüber Testuhr verschiebbar; `Date`-Header passend |
| Platzvergabe | Nachfragekurve je Gruppe (z. B. „30 % der Plätze in 2 s weg, voll nach 5 s"), Warteliste mit Position, Regel „Fixplatz storniert Wartelisten im Planpunkt", „mehrere Wartelisten nur wenn alle voll" |
| Antworten | Alert-Texte synthetisch (Erfolg, Warteliste, bereits angemeldet, Fehler); aus der Erkundung nur Alert-Klassen, Wortlaute nicht im Repo |
| Last | Latenzmodell: normal 50–150 ms, zur Öffnung 1–8 s mit Streuung. Optional Warteseite („Bitte warten …") oder FIFO-Schlange mit simulierter Server-Wartezeit bis 40 s |
| Störungen | Klick wird erst beim n-ten Mal angenommen; Seite ohne Tabelle; JS-Dialog beim Anmelden; Verbindungsabbruch |
| Zähler | protokolliert jede Anfrage (Zeit, Pfad, Session) → Prüfung der Sanftheit und Treffgenauigkeit |

### 2.2 Szenarien als Daten
`fakelpis/scenarios/<name>.json`, z. B.:
```json
{
  "name": "begehrt-erstwahl-voll",
  "serverClockOffsetMs": 350,
  "opensInSec": 20,
  "latency": { "normalMs": [50, 150], "atOpeningMs": [1500, 4000], "spikeSec": 6 },
  "session": { "ttlSec": 1800, "mode": "silent" },
  "planPoints": [{
    "sppId": "121328", "type": "PI", "name": "Soziale Kompetenz",
    "groups": [
      { "lv": "1569", "capacity": 25, "free": 25, "fillCurve": [[0, 0], [0.4, 25]], "waitlist": true },
      { "lv": "1567", "capacity": 25, "free": 25, "fillCurve": [[0, 0], [3, 10]], "waitlist": true }
    ]
  }],
  "faults": { "rejectFirstClicks": { "1567": 1 }, "dialogOnRegister": false, "busyPageSec": 0 }
}
```

Das optionale `openingLoad` enthält `fromMs` und `toMs` relativ zur Öffnung sowie `waitMs: [min, max]` in Millisekunden. Kurs-GETs und POSTs im Fenster warten auf dem Server zusätzlich zur RTT. FIFO verhindert Überholen. `decideAt: "processing"` (H-A) prüft den Öffnungszustand bei der Verarbeitung. `decideAt: "arrival"` (H-B) prüft ihn bei Ankunft. Synthetische Hand-Nutzer teilen die Schlange und belegen verfügbare Fixplätze. Der Rohrecord enthält Ankunft, Verarbeitungsbeginn, Rang, Entscheidung und Antwortzeit. Die Sanftheitsprüfung bleibt je Auftrag.

| Fake-LPIS-Szenario | Geprüftes Serververhalten |
|---|---|
| S28 · Ladezeit 35 s | Der einzelne Reload bei T−2 s erhält unter H-A nach 35 s die offene Seite. |
| S29 · Schlange H-A | Vor T0 eingereihte Requests werden nach T0 offen verarbeitet. Ältere Fremd-Requests erhalten verfügbare Plätze zuerst. |
| S30 · Schlange H-B | Dieselbe vorzeitige Ankunft liefert nach der Wartezeit die gesperrte Seite. Ein späterer Reload sieht die Öffnung. |
| S31 · Vorlauf 2 s unter H-A, hohe Last (04 §4.4) | Mit `arrivalOffset` −2 s und synthetischen Hand-Nutzern bei T−2 s steht der Bot-Request in der Schlange **nicht hinter** den Hand-Nutzern, die Antwort ist offen, der Klick folgt in ≤ 40 ms. Vergleich mit +20 ms im selben Szenario (Rang, Ergebnis) in der Messtabelle. |
| S32 · Vorlauf 2 s unter H-B (04 §4.4) | Die erste Antwort ist gesperrt; die App lädt sofort neu, gibt nicht vor 30 s ab der ersten gesperrten Antwort auf und bleibt in der Sanftheitsgrenze (≤ 15 Aufrufe in 10 s). |
| S33 · Vorlauf bei wenig Last (04 §4.4) | Die Antwort kommt vor der Öffnung gesperrt zurück; der nächste Reload sieht die Öffnung; Verlust gegenüber +20 ms ≤ eine Antwortzeit. |

## 3. Szenario-Matrix (Integration, Pflicht für v1.0)

| # | Szenario | Erwartung |
|---|---|---|
| S01 | Standard: Erstwahl frei | Fixplatz in Erstwahl, Ankunft 0–60 ms nach Öffnung (Auftrag mit +20 ms; Stichprobe −2 s: 0–60 ms nach dem Sollzeitpunkt Öffnung + `arrivalOffset`, AC-06 v002, D-353) |
| S02 | PC-Uhr +2 s / −2 s falsch, NTP verfügbar | Treffer trotzdem 0–60 ms (Bezugspunkt wie S01) |
| S03 | NTP blockiert, nur `Date`-Header | Treffer 0–150 ms (Bezugspunkt wie S01), Hinweis „Quelle: LPIS-Serveruhr" |
| S04 | Server-Uhr weicht von NTP ab (+350 ms) | Server-Uhr gewinnt (NTP verworfen), Treffer korrekt |
| S05 | Erstwahl füllt sich in 0,4 s | Zweitwahl wird gebucht |
| S06 | Alle voll, Regel `firstChoice` | Warteliste Erstwahl, Position erkannt |
| S07 | Alle voll, Regel `inOrder` | Wartelisten in Reihenfolge |
| S08 | Alle voll, Regel `none` | kein Klick, 2 min Beobachtung, Platz wird frei → gebucht |
| S09 | Klick im Wettlauf → Warteliste, andere Gruppe frei, `preferSeatOverWaitlist` | Fixplatz in anderer Gruppe (hinter Feature-Flag) |
| S10 | Erste Klicks werden ignoriert | Retry, max. 3 je Gruppe, dann nächste |
| S11 | Öffnung später als angezeigt (Zeit falsch) | Burst 2 s, Backoff, `NEVER_OPENED` nach 30 s |
| S12 | Warteseite 20 s zur Öffnung | wartet, dann regulär weiter |
| S13 | Antwortzeit 8 s zur Öffnung | kein paralleler Reload im selben Tab, Ergebnis korrekt |
| S14 | Session läuft in HOLDING ab, stiller Login möglich | Re-Login, neue URLs, Lauf unbeeinträchtigt |
| S15 | Session-Ablauf, interaktiver Login nötig | Alarm ≥ 30 min vorher bzw. sofort; nach Login weiter |
| S16 | Fremd-Login („Handy") macht Session ungültig mitten im FIRING | erkannt, Re-Login, URL neu, Fortsetzung oder klarer Alarm |
| S17 | Schon angemeldet (abmelden sichtbar) | `ALREADY_REGISTERED`, kein Klick |
| S18 | 5 Aufträge, gleiche Sekunde | Dispatch-Abstand ≤ 10 ms, alle korrekt |
| S19 | Zwei Aufträge im selben Planpunkt | Validierungsfehler vor dem Scharfschalten |
| S20 | Layout geändert (kein Button erkennbar) | `NEEDS_ATTENTION` + Alarm, kein Klick |
| S21 | JS-Dialog beim Anmelden | Dialogtext protokolliert, erwarteter Dialog bestätigt |
| S22 | Standby-Simulation (Uhr springt 10 min) | Re-Sync, Session-Check, Öffnung verpasst → sofort + Hinweis |
| S23 | Anmeldung bereits offen (kein „ab") | „Jetzt anmelden" funktioniert sofort |
| S24 | „bis …"-Zeitstempel (offene Anmeldung) | wird **nicht** als Öffnung gelesen |
| S25 | Prüflauf | null Klicks/POSTs (Zähler!), Bericht vollständig |
| S26 | App-Neustart/Absturz während scharf (vor bzw. nach der Öffnung) | vor Öffnung: automatisch wieder scharf + Meldung; nach Öffnung: „verpasst" + Alarm, kein automatischer Klick |

Zusätzlich **Sanftheits-Prüfung** in jedem Szenario: ≤ 15 Seitenaufrufe je Auftrag in den ersten 10 s, Keepalive-Abstand ≥ 120 s, nie zwei Requests gleichzeitig im selben Tab.

## 4. Timing testen

- `Clock`-Port mit zwei Implementierungen: echte monotone Uhr und **Fake-Uhr** (vorspulbar) für Unit-Tests von Scheduler/Zustandsautomaten.
- Integrationstests laufen mit **echter** Uhr gegen den Fake-LPIS (Öffnung in 10–20 s), damit Timer-Genauigkeit und Spin-Wait real gemessen werden. Ergebnis: Ankunftszeit des Reloads laut Fake-LPIS-Zähler relativ zur Server-Öffnung.
- Gemeinsame Testfälle als Daten (Fat-Man-Stil, `tests/gemeinsam/`): `uhr-faelle.json` (HTTP-Schranken → Offset), `oeffnung-faelle.json` (Zeitstempeltexte → Zeitpunkt/keiner), `klassifikation-faelle.json` (Alert/Button → Ergebnis).

## 5. Fixtures (synthetisch, Rundweg)

- Herkunft: **Erkundungs-Build** (T0-2) auf Nils' Laptop; später jeder Diagnose-Export (mit Zustimmung). Der Export enthält nur Klassen und Zähler (D-093), keine Seiteninhalte.
- Ablauf: Ein Worker baut aus dem Export synthetische Fixtures; der Rundweg-Test belegt, dass ihre Struktur dem Export entspricht; der Prüfer bestätigt (D-152).
- Ablage: `tests/fixtures/lpis/<datum>-<seite>.html` + `.meta.json` mit `"synthetisch": true`, Verweis auf den zugrunde liegenden Export, Datum, Seitentyp, App-Version, Hinweis zur Situation, z. B. „5 min vor Öffnung".
- Projektregel: **Keine personenbezogenen Daten im Repo.** Prüfer kontrolliert jede neue Fixture.

## 6. CI (GitHub Actions, privates Repo)

| Workflow | Auslöser | Läufer | Schritte |
|---|---|---|---|
| `ci.yml` | jeder Push/PR | ubuntu-latest | `npm ci` · typecheck · Unit · Fixture · Integration (Playwright-Chromium) · UI-Tests · Import-Regel |
| `electron-smoke` (in `ci.yml`, nur auf `main`/Release-Branches) | Push | windows-latest, macos-latest (arm64) | Electron-Rauchtest, Trockenlauf gegen eingebauten Fake-LPIS |
| `release.yml` | Tag `v*` | windows-latest, macos-latest | Installer bauen (NSIS x64, DMG arm64), Prüfsummen, Release-Entwurf (siehe `07_…`) |

Hinweis Kosten: Private Repos haben ein Freikontingent an Actions-Minuten; macOS-Minuten zählen ein Vielfaches. Mac-Builds daher nur auf Release-Tags und `main`.

## 7. Live-Protokolle (Nils)

### 7.1 Erkundung (T0-2) – einmalig, ~30–45 min
1. Erkundungs-Build starten → Login-Fenster → einloggen (2FA), „Angemeldet bleiben" anhaken.
2. Die App führt automatisch durch: Studienplan lesen, 2–3 Planpunkte öffnen (LV-Seiten), eine Prüfungsseite, ggf. Nummerneingabe – **nur lesen**.
3. App schließen, neu starten → prüft „noch eingeloggt?" und „stiller Re-Login?".
4. Nach ≥ 35 min ohne Aktivität erneut prüfen (Session-Lebensdauer).
5. Export-Datei (anonymer Strukturexport, nur Klassen und Zähler) + Bericht → Nils kopiert sie im Windows-Explorer nach `\\wsl.localhost\Ubuntu\home\nilsvc\projekte\lpis-bot-control\evidence\` und sagt dem Taskmanager Bescheid. Ein Worker baut daraus synthetische Fixtures in `tests/fixtures/lpis/`, der Rundweg-Test belegt die Gleichheit, der Prüfer bestätigt.

### 7.2 Vor jedem echten Anmeldefenster
- 1 Tag vorher: App-Version aktuell? Prüflauf für alle Aufträge → alles ✓.
- 30 min vorher: App läuft, am Strom, WLAN/LAN stabil, LPIS nirgends sonst offen.
- Danach: Ergebnis in LPIS gegenprüfen, Timeline exportieren → Nachweis.

### 7.3 Beta mit Freunden
- 2–3 Freunde (mind. 1 Mac Apple Silicon, 1 Windows): Installation ohne Hilfe nach Anleitung, Zeit stoppen, Stolpersteine notieren, Trockenlauf + Prüflauf.
- Ergebnis als Nachweis `evidence/beta-<datum>.md`.

## 8. Definition of Done (je Auftrag im Team)

- Code + Tests im eigenen Worktree, **alle** Testebenen der Änderung grün (Zahlen vorher/nachher in der Rückgabe).
- Keine personenbezogenen Daten, keine Geheimnisse, keine neuen Pakete ohne Freigabe.
- Texte in `texte.ts`, Parameter in der Config, Selektoren nur in `core/lpis/`.
- UI-Änderung: Fotos hell/dunkel.
- Rückgabedatei nach Fat-Man-Vorlage + Commit; Prüfer (möglichst anderer Anbieter) PASS.
