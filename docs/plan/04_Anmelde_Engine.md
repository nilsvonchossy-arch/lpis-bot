# 04 – Die Anmelde-Engine

> Das Herzstück. Hier entscheidet sich, ob der Nutzer den Platz bekommt.
> Die Logik ist eine **Empfehlung** auf Basis dessen, was im September 2026 nachweislich funktioniert hat (discreteagent: Erstwunsch-Gruppen bei mehreren Kursen erhalten), ergänzt um Robustheit, Re-Login und bessere Wartelistenlogik. Fat Man darf verbessern – die **Leitplanken (L1–L6)** bleiben.

## Leitplanken (nicht verhandelbar)

- **L1 – Echter Klick:** Anmelden heißt: Kursseite frisch laden → den echten `anmelden`/`eintragen`-Button im DOM klicken. Keine selbst gebauten Requests, kein Absenden deaktivierter oder veralteter Formulare („Direktschuss").
- **L2 – Niemals abmelden:** Buttons/Formulare `abmelden`, `austragen`, `WLDEL…` werden nie automatisch ausgelöst.
- **L3 – Sanft:** Eine LPIS-Session, ein Seitenaufruf pro Versuch und Kurs, kurze Burst-Phase nur in den ersten 2 s, danach Backoff; harte Obergrenzen (siehe Parameter). Kein paralleles Mehrfach-Laden desselben Kurses.
- **L4 – Kein Passwort:** Die Engine sieht, speichert und sendet nie Zugangsdaten. Login passiert ausschließlich durch den Nutzer im echten WU-Fenster bzw. still über die vorhandenen SSO-Cookies.
- **L5 – Laut scheitern:** Wenn etwas nicht eindeutig ist (Button nicht gefunden, Layout anders, ausgeloggt, Ergebnis unklar), sofort sichtbar + hörbar melden. Nie stillschweigend „Erfolg" annehmen.
- **L6 – Ein Job pro Planpunkt:** Pro Planpunkt höchstens ein aktiver Auftrag (sonst können sich Tabs gegenseitig stören oder Doppelbuchungen entstehen).

## 1. Begriffe

| Begriff | Bedeutung |
|---|---|
| **Planpunkt (PP)** | Knoten im Studienplan, z. B. „PI Soziale Kompetenz". Stabile ID `sppId`. |
| **Gruppe / LV** | Parallel-LV eines Planpunkts mit 4-stelliger LV-Nummer, Lehrenden, Kapazität. |
| **Auftrag (Job)** | „Melde mich für Planpunkt X an, Wunschreihenfolge Gruppe A > B > C, Wartelistenregel W." |
| **Öffnung (`opensAt`)** | Zeitpunkt in LPIS-Serverzeit, ab dem `anmelden` klickbar wird. |
| **Feuerzeitpunkt (`fireAt`)** | Zeitpunkt auf unserer monotonen Uhr, zu dem der Reload losgeschickt wird. |
| **Lauf (Run)** | Eine Ausführung eines oder mehrerer Aufträge zu einer Öffnung, inkl. vollständiger Timeline. |

## 2. Komponenten der Engine

```
┌──────────────────────── Engine (Electron Main Process) ─────────────────────────┐
│                                                                                 │
│  SessionManager ──── besitzt die persistente Browser-Partition "persist:wu"     │
│     │                 erkennt Login-Status, stiller Re-Login, Keepalive          │
│     │                                                                           │
│  LpisNavigator ───── löst stabile IDs → aktuelle URLs auf (Studienplan → PP)    │
│     │                                                                           │
│  PageAdapter ─────── kapselt EINE WebContents-Instanz (Tab):                    │
│     │                 load(url), scan() → PageSnapshot, click(lvId), Dialoge     │
│     │                 nutzt LpisParser (alle Selektoren an EINER Stelle)         │
│     │                                                                           │
│  ClockService ────── Uhrabgleich (SNTP + HTTP-Date), monotone Engine-Uhr        │
│     │                                                                           │
│  Scheduler ───────── plant Preflight, Keepalive, Final-Sync, Feuer pro Lauf     │
│     │                                                                           │
│  JobRunner (1/Job) ─ Zustandsautomat + Feuer-Schleife eines Auftrags            │
│     │                                                                           │
│  RunRecorder ─────── Timeline aller Ereignisse (ms-genau), Ergebnis, Export      │
│     │                                                                           │
│  Notifier ────────── OS-Benachrichtigung, Ton, optional Handy-Push              │
│                                                                                 │
└─────────────── Events (typisiert) ──► UI (Renderer)  ◄── Befehle ───────────────┘
```

Jede Komponente ist gegen ein Interface („Port") programmiert, damit sie gegen den **Fake-LPIS** (siehe `06_…`) und mit einer **Fake-Uhr** testbar ist. Besonders wichtig ist `PageAdapter` mit **zwei Implementierungen**:
- `ElectronPageAdapter` (Produktion, `WebContentsView` in der Session-Partition),
- `PlaywrightPageAdapter` (Tests in der Fat-Man-Sandbox mit dem vorhandenen Playwright-Chromium gegen den Fake-LPIS).

Dadurch läuft der gesamte Engine-Kern ohne Electron-Binary testbar in Ubuntu (siehe `03_…` §6). Die Engine-Logik selbst kennt weder Electron noch Playwright.

## 3. Zustandsautomaten

### 3.1 Session-Zustand (global)

```
UNKNOWN ──check──► LOGGED_IN(base, since)
   │                    │  Session abgelaufen / Redirect auf bach-id
   ▼                    ▼
LOGGED_OUT ──silentLogin()──► LOGGING_IN ──ok──► LOGGED_IN
   ▲                               │
   │                               └─ braucht Passwort/2FA ──► INTERACTIVE_REQUIRED
   │                                                              │ (Nutzer loggt im Fenster ein)
   └──────────────────────── logout()/Daten löschen ◄─────────────┘
```

- `base` = aktueller Session-Pfad `https://lpis.wu.ac.at/kdcs/<instance>/<session>/`.
- **Login-Erkennung:** Navigation endet auf `lpis.wu.ac.at/kdcs/…` **und** Studienplan-Formular/Tabelle vorhanden → eingeloggt. Endet sie auf `bach-id.wu.ac.at` oder `login.microsoftonline.com` und bleibt dort (Formular sichtbar) → `INTERACTIVE_REQUIRED`.
- **Stiller Login:** Unsichtbare WebContents navigiert zu `https://lpis.wu.ac.at/lpis` und folgt der Kette. Timeout z. B. 30 s. Erreicht sie `kdcs/…` → Erfolg. Bleibt sie auf einer Login-Maske → `INTERACTIVE_REQUIRED` → Login-Fenster sichtbar machen, Alarm.
- Nur der SessionManager darf einen Login auslösen (verhindert parallele Logins, die sich gegenseitig rauswerfen).

### 3.2 Auftrags-Zustand (pro Job)

```
DRAFT ──validate──► READY ──arm──► ARMED ──T-preflight──► PREFLIGHT ──ok──► HOLDING
                                     ▲                       │ Fehler          │ T-45 s
                                     │                       ▼                 ▼
                                  disarm               NEEDS_ATTENTION     FINAL_SYNC
                                                       (Login, Nummer,        │ fireAt
                                                        Layout …)             ▼
                                                                            FIRING
                                                                              │
              ┌──────────────┬──────────────┬───────────────┬───────────────┼───────────────┐
              ▼              ▼              ▼               ▼               ▼               ▼
         REGISTERED     WAITLISTED   ALREADY_REGISTERED  NEVER_OPENED    GAVE_UP        UNCLEAR
         (Fixplatz)     (Pos. x/y)    (übersprungen)     (30 s gesperrt) (120 s)     (manuell prüfen)
                             │
                             └──(optional) ──► WATCHING (Platz-Wächter, v1.1) ──► REGISTERED / ENDED
```

- `READY` heißt: Planpunkt + Gruppen gefunden, Öffnungszeit bekannt (aus LPIS oder manuell), keine Kollision mit anderem Job desselben PP.
- Ist die Anmeldung **schon offen** (Add-&-Drop-Phase, kein „ab …"-Zeitstempel, Button aktiv) → Job bietet „**Jetzt anmelden**" an und läuft sofort durch `PREFLIGHT → FIRING`.
- Terminalzustände sind **endgültig** und landen in der Historie.

## 4. Uhrabgleich (ClockService)

### 4.1 Engine-Uhr
- Alle Zeitentscheidungen auf einer **monotonen Uhr** (`process.hrtime.bigint()` bzw. `performance.timeOrigin + performance.now()`), einmal beim Start an die Systemzeit angelegt: `engineNow() = anchor + monotonic()`.
- Grund: Die Systemuhr kann springen (NTP-Nachstellung, Sommerzeit, WSL/VM-Drift). Ein Sprung darf den Klick nicht verschieben.
- **LPIS-Zeit = engineNow() + offset.**

### 4.2 Messung
```ts
measure(): ClockSync {
  web = httpDateBounds("lpis.wu.ac.at", samples = 12..16, spacing ≈ 60 ms)
        // pro Sample: t0 = engineNow(); HEAD /; t1 = engineNow(); server = Date-Header (Sekunde)
        // lo = max(lo, server - t1); hi = min(hi, server + 1 - t0); trips.push(t1 - t0)
  ntp = sntp(["timeserver.wu.ac.at", Fallbacks…], 4 Versuche, bestes = kleinste RTT)
  trip = median(web.trips) ?? 0.05

  if (ntp && (!web || web.lo - 0.1 ≤ ntp.offset ≤ web.hi + 0.1))
       return { offset: ntp.offset, uncertainty: ntp.rtt/2 + 0.005, trip, source: "WU-Zeitserver" }
  if (web)
       return { offset: (web.lo+web.hi)/2, uncertainty: min((web.hi-web.lo)/2, 0.5), trip, source: "LPIS-Serveruhr" }
  return   { offset: 0, uncertainty: 0.5, trip, source: "PC-Uhr (Abgleich fehlgeschlagen)" }  // + Warnung!
}
```
- Die **LPIS-Serveruhr ist die Autorität** (sie entscheidet die Öffnung). NTP liefert Präzision, wird aber verworfen, wenn es den HTTP-Schranken widerspricht.
- Fallback-NTP-Server (Vorschlag): `time.cloudflare.com`, `pool.ntp.org`, `time.google.com`, `time.apple.com`. UDP 123 ist in manchen Netzen gesperrt.
- **Verbesserungsidee (SOLL):** *Adaptive Sekundenkanten-Messung* – HEAD-Requests so takten, dass sie kurz vor/nach einem erwarteten Sekundenwechsel des Servers ankommen, und per Bisektion die Kante finden. Liefert ±RTT/2-Genauigkeit **ohne** NTP (wichtig in Netzen mit gesperrtem UDP).
- **Drift-Check:** Im Prüflauf zweimal im Abstand von 10 s messen; ändert sich der Offset um > 250 ms → „PC-Uhr instabil" warnen.
- Re-Sync: beim Scharfschalten, beim Preflight, **bei T-45 s** (final), nach jedem Aufwachen aus Standby. Ergebnisse < 30 s alt dürfen wiederverwendet werden.

### 4.3 Feuerzeitpunkt
```ts
fireAt = opensAt − offset − trip/2 + uncertainty + SAFETY_MARGIN   // SAFETY_MARGIN = 0,020 s
```
- Ziel: Der Reload-Request soll **knapp nach** der Öffnung (≈ +20 ms) beim Server ankommen. Zu früh = gesperrte Seite + eine verlorene Antwortzeit (unter Last oft Sekunden). Zu spät = Plätze weg.
- **Achtung:** Dieses Ziel stimmt nur, wenn LPIS den Öffnungszustand bei der **Ankunft** prüft (H-B). Prüft LPIS ihn erst beim **Abarbeiten** einer Warteschlange (H-A), ist ein Vorlauf besser. Welche Ankunft gilt, regelt §4.4 (`arrivalOffset`). Allgemein gilt `fireAt = opensAt − offset − trip/2 + uncertainty + arrivalOffset`; die Formel oben ist der Fall `arrivalOffset = +20 ms` (= SAFETY_MARGIN). Sollzeitpunkt der Ankunft ist Server-Öffnung + `arrivalOffset`. AC-06 (zielvertrag-v002, D-350, D-353): Mit +20 ms gilt 0–60 ms nach der Server-Öffnung (wie v001); mit Vorlauf (Stichprobe −2 s) 0–60 ms nach dem Sollzeitpunkt; S03 jeweils 0–150 ms.
- `uncertainty` verschiebt bewusst nach hinten: lieber 30 ms zu spät als 300 ms zu früh.
- **Präzises Warten:** grob schlafen bis `fireAt − 30…50 ms`, dann aktiv auf der monotonen Uhr warten (Spin). Windows-Timer sind nur ~1–16 ms genau. Alle Jobs mit derselben Öffnung werden **innerhalb weniger ms** nacheinander ausgelöst (nicht `await`-sequenziell!).
- Nachkalibrierung (KANN): nach jedem echten Lauf die gemessenen Zeiten (Dispatch → Antwort → Seite offen/gesperrt) in der Timeline speichern; daraus lässt sich die Sicherheitsmarge empirisch justieren.

### 4.4 Ankunftsstrategie: Vorlauf oder exakte Ankunft (Schwerpunkt, Nils 08.12.2026)

> **Warum das der größte Hebel ist:** Zur Öffnung lädt LPIS 10–35 s (D-051). In diesem Fenster entscheidet der **Platz in der Warteschlange des Servers** über den Fixplatz – um Sekunden, nicht um Millisekunden. Millisekunden-Präzision (§4.3, AC-06, AC-10) bringt wenig, wenn der Request hinter allen Hand-Nutzern einsortiert ist, die bei :58 neu geladen haben.

**Nils' Handablauf (D-051, sinngemäß):** Etwa 2 s vor der Öffnung die Seite neu laden. Sie lädt wegen Überlast 10–35 s. Währenddessen steht die Maus auf „Anmelden“; sobald die Seite da ist, sofort klicken. Einige Sekunden später zeigt LPIS, ob es ein Platz ist.

**Die zwei Hypothesen (D-052):**

| | H-A: Entscheidung beim Abarbeiten | H-B: Entscheidung bei Ankunft |
|---|---|---|
| Server | reiht Requests ein (FIFO), prüft „offen?“ erst beim Verarbeiten | prüft „offen?“ sofort bei Ankunft |
| Reload bei T−2 s unter Last | kommt nach 10–35 s **offen** zurück, steht weit vorne | kommt nach 10–35 s **gesperrt** zurück, Zeit verloren |
| Reload bei T+20 ms | steht hinter allen, die vorher geladen haben | steht vorne |
| Beleg | ⚠️ **Nils' Handerfahrung spricht dafür:** Sein Reload bei T−2 s liefert eine Seite mit aktivem Knopf. | ⚠️ Schlussfolgerung anderer Bots (02 §4), für die heutige Last nicht belegt |

**Festlegung für den Plan:**
1. **Arbeitshypothese ist H-A** (⚠️, bis der erste echte Lauf es belegt). Begründung: der einzige direkte Beleg aus der heutigen WU-Praxis; außerdem nutzen die meisten Bots einen Vorlauf (02 §4.2: 0,7–1 s; rafaelmohr: 500–1000 ms nötig).
2. Unter H-A ist ein Vorlauf **risikoarm**: Bei wenig Last kommt die Antwort schnell gesperrt zurück, und der nächste Reload folgt sofort (kleiner Verlust). Bei hoher Last – genau dann, wenn es zählt – wird der früh eingereihte Request erst nach der Öffnung verarbeitet und kommt offen zurück.
3. `arrivalOffset` wird **je Auftrag einstellbar** von −3 s bis +20 ms. Dafür steigt `openingSendLead` von 1 s auf 3 s, und die Zählfenster-Invariante wird angepasst (`openingUncertainty` 3 → 4,1 s, `finalSyncBefore` 75 → 77 s; ε deckt auch den Abstand Vorlauf-Request → Anker von bis zu 3,02 s). Der adaptive Modus behält seine Obergrenze 1 s (`adaptiveSendLead`, D-347 A1). Alle Aufträge einer Öffnung teilen einen Anker (D-128); ein abweichender Vorlauf in derselben Öffnung wird laut abgelehnt. Die Sanftheit (L3) bleibt unverändert: ein Request je Kurs in Flight, höchstens 15 Aufrufe in 10 s (AC-08).
4. **Standard für echte Läufe: entschieden (a) −2 s (Nils 09.12.2026, D-348; ersetzt (c) aus D-346): `arrivalOffset` = −2 s wie von Hand.** Je Auftrag einstellbar von −3 s bis +20 ms (Feld „Vorlauf (s)“ unter „Erweitert“; leer = Standard 2 s, als Platzhalter sichtbar). Die späteste Ankunft +20 ms ist eine eigene Konstante (`arrivalOffsetMax`, gleich safetyMargin) und zugleich die Ankunft am Anker (Punkt 5). Ein Auftrag mit ausdrücklich +20 ms feuert bitgenau wie vorher (D-347 A1). AC-06 seit E-079 (a) und E-080 (a) (zielvertrag-v002, D-350, D-353): S01–S04 mit +20 ms, Ankunft 0–60 ms nach der Server-Öffnung; dazu eine Stichprobe mit −2 s, Ankunft 0–60 ms nach dem Sollzeitpunkt Server-Öffnung + `arrivalOffset`. Zur Wahl standen:
   - (a) **Vorlauf 2 s wie von Hand (gewählt, D-348).** Gleiche Startposition wie die schnellsten Hand-Nutzer; danach klickt die App in 20–40 ms statt in mehreren hundert ms.
   - (b) Vorlauf 1 s (frühere Obergrenze) als Kompromiss.
   - (c) +20 ms (Standard nach D-346, jetzt nur noch als einstellbarer Wert je Auftrag). Nachjustieren erst mit Messwerten aus dem ersten echten Lauf (Punkt 6).
   - (d) Doppelstrategie (ein Reload bei T−2 s und ein zweiter bei T+20 ms in einem zweiten Tab): nicht beauftragt; L3 bleibt unverändert.
5. **Fällt die erste Antwort gesperrt aus** (Präzisierung D-347 A3/A4, Orchestrator 10.12.2026; mit D-348 der Normalfall): Der Anker A bleibt der Feuerzeitpunkt mit Ankunft +20 ms (`arrivalOffsetMax`); der Vorlauf verschiebt nur den ersten Reload. Vor A geht **höchstens ein** Request. Kommt seine Antwort vor A zurück (gesperrt o. Ä.), lädt die App erst am Anker neu, danach normaler Burst/Backoff nach §6. Burst und AC-08 zählen ab dem ersten tatsächlichen Senden. Kommt die Antwort nach A gesperrt, lädt die App sofort neu. `GIVE_UP_IF_LOCKED` zählt ab der ersten gesperrten Antwort **am oder nach dem Anker** (D-052 (1), LB-20); gesperrte Antworten vor der Öffnung zählen nicht – sonst gäbe ein Vorlauf zu früh auf.
6. **Messpflicht in jedem echten Lauf** (Timeline §14, Beobachtungslauf; Felder von `fire.finished`): gewählter `arrivalOffset`, Sendezeit (Engine-Uhr und LPIS-Uhr), Anker, Antwortzeit, Zustand der ersten Antwort (offen/gesperrt), erste Antwort vor dem Anker ja/nein, Zeit bis zum Klick, Ergebnis. Gemessen auf der monotonen Engine-Uhr, umgerechnet auf die LPIS-Uhr, angezeigt in Europe/Vienna (P-009). Nach dem ersten Lauf ist damit klar, ob H-A oder H-B gilt; danach wird der Standard nachjustiert (Nachkalibrierung §4.3).
7. Die Session muss bis T+120 s sicher halten, auch wenn der erste Reload schon bei T−3 s geht (Preflight §5 bleibt bei 10 min).
8. **Prioritäten:** Die Ankunftsstrategie geht vor weiterem Feinschliff an der Millisekunden-Staffel (AC-10, h6-s18). Die übrigen Kapitel und Abnahmekriterien bleiben unverändert.

## 5. Zeitplan eines Laufs

```
T − (Std./Tage)  Nutzer schaltet Auftrag scharf (ARMED). App darf in den Tray.
                 Ab jetzt: Standby-Sperre aktiv, Akku-Warnung, Erinnerung ans Offenlassen.
T − 30 min       Session-Gesundheitscheck: stiller Login möglich?
                 Nein → Alarm + OS-Notification „Bitte jetzt einloggen" (genug Vorlauf!)
T − 10 min       PREFLIGHT: frischer stiller Login (neuer Session-Pfad), Studienplan → PP-URLs
                 neu auflösen, je Job eigenen Tab laden, scan(): Gruppen da? Buttons da?
                 Öffnungszeit unverändert? Schon angemeldet? Uhr messen.
                 Status-Texte prüfen: zeigt LPIS für den Nutzer z. B. „Anmeldung nicht möglich"
                 / fehlende Teilnahmevoraussetzungen → sofort NEEDS_ATTENTION mit LPIS-Text
                 (statt erst 30 s nach Öffnung „nie geöffnet").
T − 10 min…−45 s HOLDING: Keepalive-Reload je Tab alle 120 s (prüft auch: noch eingeloggt?)
T − 45 s         FINAL_SYNC: letzter Reload + Uhr neu messen + fireAt neu berechnen
fireAt           FIRING: Reload aller Job-Tabs (innerhalb weniger ms) → scan → Klick
                 (fireAt folgt der Ankunftsstrategie §4.4, entschieden (a), D-348: erster Reload
                 Standard T−2 s, je Auftrag T−3 s … T+20 ms; kommt die Antwort vor dem Anker
                 gesperrt zurück, folgt der nächste Reload am Anker T+20 ms)
fireAt + ≤120 s  Terminalzustand je Job → Benachrichtigung → Zusammenfassung
```
Alle Zeiten sind Parameter (siehe §10). Der Preflight-Zeitpunkt muss so liegen, dass eine 30-min-Session bis zur Öffnung sicher reicht – daher **frischer Login 10 min vorher** statt „Nutzer startet 15–25 min vorher" (das war die Krücke der Skript-Bots).

## 6. Die Feuer-Schleife (JobRunner)

```ts
async function fire(job: Job, page: PageAdapter) {
  await clock.sleepUntil(job.fireAt)
  const tries = new Map(job.groups.map(g => [g, 0]))
  const deadline = job.fireAt + GIVE_UP_AFTER                // 120 s

  while (engineNow() < deadline) {
    const started = engineNow()
    const snap = await page.loadAndScan(job.url)             // goto(domcontentloaded, 60 s Timeout) + settle()
    rec.log("load", { dt: engineNow() - started, summary: describe(snap) })

    if (snap.kind === "LOGGED_OUT") { await recoverSession(job); continue }   // stiller Re-Login, URL neu auflösen
    if (snap.kind === "BUSY")       { /* Warteseite: settle() wartet bis 90 s */ continue }
    if (snap.kind === "NO_TABLE")   { failLoud(job, "LAYOUT"); return }

    const rows = snap.rowsByLv                               // normalisierte LV-Nummern
    const mine = registeredRow(rows, job.groups)             // Button "abmelden" oder "austragen"
    if (mine) return finish(job, classify(mine, snap))       // REGISTERED / WAITLISTED

    const target = chooseTarget(job, rows, tries)            // §7
    if (target) {
      tries.set(target.lv, tries.get(target.lv)! + 1)
      const after = await page.clickAndWait(target.lv)       // echter DOM-Klick, warten bis neue Seite steht
      rec.log("click", { lv: target.lv, label: target.button, alert: after?.alert })
      const res = interpret(after, job)                      // §8
      if (res.terminal) return finish(job, res)
      if (res.raceToWaitlist && job.policy.preferSeatOverWaitlist) {
        // Race: Gruppe war im Klickmoment voll → LPIS hat auf Warteliste gesetzt.
        // Wenn eine andere Wunschgruppe laut frischer Seite noch frei ist: dort anmelden (SOLL, Spike S-07)
        continue
      }
    } else if (allLocked(rows, job.groups)) {
      if (engineNow() > job.fireAt + GIVE_UP_IF_LOCKED) return finish(job, NEVER_OPENED)
    } else if (allFull(rows, job.groups) && job.policy.waitlist === "none") {
      // nichts klicken; weiter beobachten bis WATCH_AFTER_FULL (2 min), dann aufgeben
    }

    const since = engineNow() - job.fireAt
    await clock.sleepUntil(started + (since < 2 ? 0.15 : since < 10 ? 0.5 : 2.0))  // Backoff (L3)
  }
  finish(job, GAVE_UP)
}
```

**Details, die zählen**
- `loadAndScan` wartet auf `domcontentloaded`, nicht auf `load` (Bilder/CSS egal) – spart Zeit.
- Der Klick erfolgt **20–40 ms** nach Ankunft der Seite (nur DOM-Scan dazwischen).
- „Neue Seite steht"-Erkennung: vor dem Klick ein Marker im `window` setzen (`__botStale = true`); fertig, wenn Marker weg und `readyState !== "loading"`.
- Kein zweiter Reload, solange einer läuft (pro Tab genau ein Request in Flight).
- Bei Navigationsfehler → protokollieren, Backoff, erneut.

## 7. Gruppenwahl (`chooseTarget`)

```ts
function chooseTarget(job, rows, tries) {
  const candidates = job.groups.filter(lv =>
      rows[lv] && rows[lv].buttonEnabled && !isTaken(rows[lv]) && tries.get(lv)! < TRIES_PER_GROUP)
  const withSeats = candidates.filter(lv => rows[lv].free === null || rows[lv].free > 0)
  if (withSeats.length) return rows[withSeats[0]]                  // erste Wunschgruppe mit Platz

  // alle Kandidaten voll → Wartelistenregel
  switch (job.policy.waitlist) {
    case "firstChoice": return firstWithWaitlistButton(candidates.slice(0, 1))
    case "inOrder":     return firstWithWaitlistButton(candidates.filter(notYetWaitlisted))  // mehrere WL erlaubt, wenn alle voll (WU-Regel)
    case "none":        return null
  }
}
```

**Wartelistenregeln (pro Auftrag einstellbar)**

| Regel | Verhalten, wenn alle Wunschgruppen voll sind |
|---|---|
| `firstChoice` (Standard) | Eintrag auf die Warteliste der 1. Wahl. Danach Anzeige der freien Plätze anderer Gruppen. |
| `inOrder` | Nacheinander auf die Wartelisten aller gewählten Gruppen (WU erlaubt mehrere Wartelisten im selben PP, wenn alle voll sind). Erhöht die Chance auf Nachrücken. ❓ Spike: verhält sich LPIS wie dokumentiert? |
| `none` | Keine Warteliste. 2 min weiter beobachten; wird ein Platz frei → sofort anmelden. Dann aufgeben (oder Platz-Wächter, v1.1). |

**Option `preferSeatOverWaitlist`** (Standard: an): Landet ein Klick wegen eines Wettlaufs auf der Warteliste, aber eine **andere** Wunschgruppe zeigt noch freie Plätze → dort anmelden. LPIS storniert die Warteliste dann selbst (WU-Regel). Die App klickt dafür **nie** `austragen` (L2). ❓ Spike S-07 klärt, ob der Button in diesem Zustand aktiv ist; bis dahin hinter Feature-Flag.

## 8. Ergebnis-Auswertung (`interpret` / `classify`)

| Beobachtung nach dem Klick | Ergebnis |
|---|---|
| Zeile der Zielgruppe zeigt jetzt `abmelden`, Alert ohne „Warteliste" | **REGISTERED** (Fixplatz) ✅ |
| Alert enthält „Warteliste"/„waiting list" **oder** Button `austragen` / Status „Wartelisteneintrag" | **WAITLISTED** (+ Position „x / y" aus `title*="Wartelistenposition"`) |
| Alert enthält „bereits"/„already" | **ALREADY_REGISTERED** bzw. Stopp mit LPIS-Text |
| Seite unverändert, Button weiter aktiv | Klick nicht registriert → erneut (max. 3 je Gruppe) |
| Keine Antwort binnen 60 s | Erneut laden und Zustand prüfen (der Klick kann trotzdem angekommen sein!) |
| Nach allem kein eindeutiges Signal | **UNCLEAR** → Alarm: „Bitte in LPIS prüfen" |

- Alert-Texte werden **wörtlich** protokolliert und angezeigt („LPIS sagt: …").
- Die Muster sind konfigurierbare Regex-Listen (Deutsch + Englisch), weil die Texte erst im Spike exakt erhoben werden.
- Nach `REGISTERED`/`WAITLISTED`: Zeile vollständig protokollieren (Lehrende, Zeit, Kapazität) und andere Wunschgruppen mit freien Plätzen nennen.

## 9. Session während des Laufs

- **Keepalive:** Reload des Job-Tabs alle 120 s in `HOLDING`. Dabei immer prüfen: Tabelle da? Gruppen da? Öffnungszeit gleich? Sonst `NEEDS_ATTENTION`.
- **Logout mitten im Lauf** (Redirect auf `bach-id`): stiller Re-Login → **neuer Session-Pfad** → alle Job-URLs neu auflösen → weiter. Klappt das nicht: Alarm (Ton + OS-Notification + Fenster nach vorne), Login-Fenster öffnen, nach erfolgreichem Login automatisch weiter.
- **Standby/Ruhezustand:** Während scharf `powerSaveBlocker('prevent-app-suspension')` (verhindert Leerlauf-Standby und macOS App Nap – **nicht** das Zuklappen des Laptops → deutlicher Hinweis „Laptop offen lassen"). Beim Aufwachen (`powerMonitor 'resume'`): Uhr neu messen, Session prüfen, `fireAt` neu berechnen. Öffnung verpasst → sofort feuern + Hinweis.
- **Netzverlust:** erkennen (`net.isOnline()`, fehlgeschlagene Loads) → Alarm. Akku < 20 % und nicht am Strom → Warnung.
- **„Nur eine Session"-Warnung**: Beim Scharfschalten und im Dashboard sichtbar: „Öffne LPIS nicht gleichzeitig woanders."

### 9.1 Absturz- und Neustartsicherheit (MUSS)
- Scharfe Aufträge sind **persistent** (`jobs.json` mit Zustand `ARMED` und `opensAt`). Beim App-Start: Aufträge mit Öffnung in der Zukunft automatisch wieder scharf schalten (inkl. Standby-Sperre, Tray, Uhrabgleich) und melden „Nach Neustart wieder scharf ✓".
- Öffnung während der Ausfallzeit verstrichen → Auftrag als „verpasst" markieren, Alarm; ist die Anmeldung noch offen, „Jetzt anmelden" anbieten (nicht automatisch – der Nutzer soll den Stand kennen).
- Absturz eines Job-Tabs (`render-process-gone`) → Tab neu erzeugen, Seite neu laden, Zustand fortsetzen; Absturz des App-Fensters (Renderer) beeinflusst die Engine nicht (läuft im Main-Prozess).
- Unerwartete Ausnahme im Main-Prozess → protokollieren, Alarm, betroffenen Auftrag `NEEDS_ATTENTION`; die anderen laufen weiter.
- Beenden während scharf → Sicherheitsabfrage („2 Aufträge sind scharf – wirklich beenden?"); Schließen des Fensters → App bleibt im Tray.

## 10. Parameter (Startwerte, alle in einer Config-Datei)

| Parameter | Startwert | Herkunft/Begründung |
|---|---|---|
| `SAFETY_MARGIN` | 20 ms | discreteagent, live erfolgreich |
| `arrivalOffset` | −2 s (entschieden (a), Nils 09.12.2026, D-348; ersetzt +20 ms aus D-346); je Auftrag −3 s … +20 ms | §4.4; Nachjustieren erst mit Messwerten |
| `arrivalOffsetMax` | +20 ms (= safetyMargin) | späteste Ankunft je Auftrag und Ankunft am Anker (zweiter Versuch, D-347 A3, D-349) |
| `openingSendLead` | 3 s (vorher 1 s, §4.4) | Vorlauf bis −3 s zulassen, Sanftheit (L3) unverändert |
| `PREFLIGHT_BEFORE` | 10 min | frische Session sicher bis Öffnung |
| `SESSION_HEALTHCHECK_BEFORE` | 30 min | Zeit für manuellen Login, falls nötig |
| `KEEPALIVE_EVERY` | 120 s | discreteagent/kursfix |
| `FINAL_SYNC_BEFORE` | 45 s | discreteagent/kursfix |
| `NAV_TIMEOUT` | 60 s | LPIS ist zur Öffnung langsam |
| `SETTLE_TIMEOUT` / `BUSY_TIMEOUT` | 5 s / 90 s | Tabelle abwarten / Warteseite |
| Retry-Pausen | 0,15 s (< 2 s), 0,5 s (< 10 s), 2 s | sanft (L3) |
| `TRIES_PER_GROUP` | 3 | Doppelklick-Schutz |
| `GIVE_UP_IF_LOCKED` | 30 s | Öffnungszeit falsch? |
| `GIVE_UP_AFTER` | 120 s | danach manuell |
| `WATCH_AFTER_FULL` (Regel `none`) | 2 min | kursfix |
| HTTP-Date-Samples | 12–16 à ~60 ms | ≈ 1 s Messdauer |

## 11. Platz-Wächter (v1.1, SOLL)

Nach der Öffnung (Job endet mit `WAITLISTED`, `GAVE_UP` oder Regel `none`) kann der Nutzer einen Wächter starten: Er prüft die Kursseite **sanft** und meldet an, sobald eine Wunschgruppe einen freien Platz zeigt (typisch in der Add-&-Drop-Phase, wenn andere sich abmelden).

- Intervall: 60 s ± 20 % Jitter, Minimum 30 s (nicht verhandelbar nach unten – L3), maximale Dauer vom Nutzer gewählt (z. B. bis Fristende), nur solange die App läuft.
- Session: stiller Re-Login alle ~25 min; wenn interaktiv nötig → Push-Benachrichtigung.
- **Wichtig (WU-Regel):** Eine Anmeldung in Gruppe B storniert die Wartelistenplätze im selben Planpunkt. Darum fragt der Wächter explizit: „Fixplatz in einer niedrigeren Wunschgruppe ist mir lieber als mein Wartelistenplatz in Gruppe A" (ja/nein) und zielt sonst nur auf Gruppen, die **besser** sind als der aktuelle Stand.
- Ergebnis → sofortige Benachrichtigung (OS + Handy-Push).

## 12. Mehrere Aufträge gleichzeitig

- Ein Tab (WebContents) pro Auftrag, **alle in derselben Session-Partition** (eine LPIS-Session).
- Aufträge mit gleicher Öffnung werden im selben Takt ausgelöst; jeder Auftrag ist eine eigene async-Task – ein hängender Tab blockiert die anderen nicht.
- Obergrenze sinnvoll begrenzen (Vorschlag: 10 gleichzeitige Aufträge; lpisbot.app erlaubt 30 LVs pro Versuch). Mehr Tabs = mehr Last zur Öffnungssekunde.
- Validierung: Zwei Aufträge mit Gruppen aus demselben Planpunkt → Fehler mit Erklärung (L6).

## 13. Lauf-Modi

| Modus | Ziel | Klickt? | Zweck |
|---|---|---|---|
| **Echter Lauf** | lpis.wu.ac.at | ja | die Anmeldung |
| **Prüflauf** | lpis.wu.ac.at | **nie** | Vorab prüfen: Login ok, Gruppen gefunden, Buttons erkannt, Öffnungszeit gelesen, Uhr stabil. Ergebnis je Auftrag „geprüft ✓" oder konkretes Problem. Empfohlen vor jedem echten Lauf. |
| **Trockenlauf** | eingebauter Fake-LPIS auf `127.0.0.1` | ja (nur lokal) | kompletter Ablauf mit Countdown (z. B. Öffnung in 60 s) mit den eigenen Aufträgen; nichts verlässt den Rechner. Zum Üben und für Vertrauen. |

Der Modus ist **immer** groß sichtbar (rot „ECHTES LPIS", gelb „PRÜFLAUF", blau „TROCKENLAUF").

## 14. Timeline & Diagnose

Jeder Lauf schreibt eine Timeline (ms, Engine-Uhr und LPIS-Zeit): Uhrabgleich (Quelle, Offset, Unsicherheit, RTT), Dispatch je Tab, Antwortzeit, gesehener Zustand (gesperrt/offen/frei), Klickzeit, Antwortzeit auf den Klick, Alert-Text, Ergebnis. Daraus:
- **Ergebnis-Ansicht** mit kleinem Zeitstrahl („Reload um 14:00:00,021 angekommen, Seite nach 1,84 s da, Klick +32 ms, Bestätigung nach 2,9 s").
- **Diagnose-Export** (nur auf Knopfdruck, lokal gespeichert): Timeline + optional HTML-Snapshots, **anonymisiert** (Name, Matrikelnummer, E-Mail ersetzt).
- **Reihenfolge mehrerer Aufträge (LB-18, LB-16):** Fest ist die Auslösereihenfolge (Reihenfolge des Hinzufügens, 1-ms-Staffel, Timeline `scheduler.fire-order`). Die Ankunftsreihenfolge am Server ist innerhalb dieser Staffel **nicht garantiert**; Browser und Netz können Anfragen unter 1 ms vertauschen (gemessen: job-3 0,2 ms vor job-2). Das ist kein Fehler und wird nicht als solcher angezeigt.
- **Session-Fehlerbremse (D-049 a):** Timeline `gate.session-brake` und `job.session-brake`, wenn die Summe der Seitenaufrufe aller Tabs in den ersten 10 s die Grenze Aufträge × 15 (höchstens 150) erreicht.
