# Klickpfad strukturell (LB-22, Runde 3 zu K1 / L3.1 / L3.2; D-054, D-056)

Stand: Skizze für den Orchestrator, Basis b0eed54. **Regel 13:** Das ist die letzte Runde. Scheitert sie, wird der Klickpfad auf eine Allowlist bekannter Fixture-Signaturen reduziert. Ziel: Jede Lücke aus PR-03a/b wird durch die **Form** des Codes ausgeschlossen, nicht durch einen weiteren Sonderfall.

## Drei Engstellen

```
DOM ──collectElementFacts──▶ PageFacts ──evaluateDocument──▶ Verdict ──Feuer-Schleife/JobRunner──▶ RequestGate ──▶ Adapter (goto/Klick)
     (einziger Erhebungspunkt)          (einzige Auswertung)                                       (einziger Netzweg)
```

**1. Erhebung `collectElementFacts(el)`** (in-page, `src/core/lpis/element-facts.ts`, per `toString()` wie heute):
- **Kandidaten:** jedes `button`, `input`, `a` der Seite und jedes Element in `td.action`.
- **Erhobene Fakten:**
  - `tag`, `type`
  - **alle** Attribute, aus `el.attributes` als Liste `[name, value]` (keine Liste von Hand)
  - `textContent` und `value`
  - `title`/`aria-label` (stehen schon in den Attributen, werden für die Prüfung auf Widerspruch aber eigens geführt)
  - **alle** Attribute des umgebenden Formulars (`el.form ?? closest("form")`)
  - die Zeile (`lv` aus `td.ver_id`)
- K1.1 (`name` am Link fehlt) ist damit strukturell erledigt, weil kein Feld mehr ausgewählt wird.
- Das Klickskript erhebt im selben synchronen Aufruf erneut, vergleicht die Fakten mit dem Snapshot (tiefer Vergleich, kein Feldauszug) und prüft das Dokument-Token (B2 bleibt). Erst dann klickt es.

**2. Auswertung `evaluateDocument(facts, ctx)`** (rein, im Kern, `src/core/lpis/evaluate-document.ts`):
- **Eingaben:** die Fakten aus der Erhebung und `ctx ∈ {initial, click-response, after-busy}`.
- **Ergebnis:** `BUSY | LOGGED_OUT | LAYOUT | GROUPS{rows}`; jede Zeile hat ein `status` und ein `candidate`.
- Die Einstufung des Ergebnisses (`classify`, LB-12) läuft **innerhalb** dieser Funktion, mit dem Button der Zielzeile.
- Die Feuer-Schleife ruft `settled` nicht mehr direkt auf; `settled` wird privat in `evaluateDocument` (K1.2).
- Ist irgendein Element einer Wunschzeile mehrdeutig, ergibt das **in jedem Kontext** `CLICK_REFUSED`/`UNCLEAR` mit Alarm, nie ein Endzustand „angemeldet“.
- **Element-Urteil `judge(facts)`**, Reihenfolge fest, **deny wins**:
  1. **Verbot:** Ein Verbotstoken (`abmeld|austrag|wldel|lvdel`) in irgendeinem Attributwert oder -namen, im Text oder in einem Formularattribut ergibt `forbidden`. Normalisierung wie heute: NFKD, Kombinationszeichen entfernen, %-Dekodierung bis zum Fixpunkt, Leerraum, Kleinschreibung.
  2. **Link:** `tag === "a"` ergibt immer `link`, nie `allowed` (D-054).
  3. **Erlaubt, nur wenn alles zusammen gilt:**
     - Es ist ein Absende-Element, also `input[type=submit]` oder ein `button` mit `type` gleich `submit` oder ohne `type`, in einem Formular.
     - Die normalisierte Beschriftung ist **genau** `anmelden` oder `eintragen` (bei `input` der `value`, bei `button` der Text).
     - `title`/`aria-label` sind leer oder gleich.
     - Das Präfix des Formularnamens widerspricht nicht (`LVA_` ↔ anmelden, `WLADD_` ↔ eintragen).
     - Kein zweites Absende-Element in der Zeile.
  4. **Sonst:** `ambiguous`, wenn eine Anmelde-Vokabel vorkommt, andernfalls `none`.
- `click-guard.checkClick` wird zur dünnen Prüfung „Snapshot frisch, Ziel = `allowed`, nicht doppelt“ und wertet keine Felder mehr selbst aus.

**3. Engpass `RequestGate`** (`src/core/engine/request-gate.ts`, je Tab):
- Einzige Methoden: `load(url)`, `submit(target)`, `observe()`. `observe` liest nur erneut, ohne Netz, für BUSY.
- Feuer-Schleife und JobRunner bekommen **nur das Gate**, nie den `PageAdapter`; das ist im Typ erzwungen.
- `load` und `submit` laufen über **ein** Budget: `nextLoadAt` mit 15 je 10 s, Burst 2 s, danach 0,5 s, ab 10 s 2 s, Reserve 3, nie zwei gleichzeitig (Mutex).
- **Submits zählen mit (L3.1).** Liefert ein Submit eine Warteseite, gilt dasselbe Abwarten über `observe` wie nach `load`: kein neues Laden während BUSY (L3.2).
- **Statik-Test** (`tests/unit/request-gate-static.test.ts`):
  - `page.goto/reload/click/waitForNavigation` kommen nur in `playwright-page-adapter.ts` vor.
  - `loadAndScan/clickAndWait/scan` kommen in `src/` nur in `request-gate.ts` vor.
  - `.click()` im DOM steht nur im Klickskript.

## Links (D-054, Vorbehalt: Nils' Bestätigung von Stufe A steht aus)
- Links werden **nie geklickt**. Sie werden erhoben, auf Verbote geprüft und erkannt, aber das Gate hat keinen Link-Weg.
- **Zeile mit nur einem Link als Anmeldeweg:** Das wird beim Scharfschalten (`validate` → READY) und im Preflight erkannt.
  - Es gibt einen Alarm `job.link-only` mit dem Text „Diese LV kann Platzhirsch nicht anmelden, bitte selbst um hh:mm anmelden“.
  - Der Auftrag lässt sich nicht scharfschalten. Taucht eine solche Zeile erst in FIRING auf, endet der Lauf mit UNCLEAR und Alarm, ohne Klick.
- **Folge:** S24 (Bestätigung über Aktionslink) wird umgestellt auf „früh erkannt, laut abgelehnt, 0 POST, 0 Link-GET“. Der Fake-LPIS bleibt unverändert.
- **Achtung, Stufe 2:** AC-26/S24 erwartet heute eine Anmeldung. Die Abnahme ändert sich, wenn Nils Stufe A bestätigt.

## RECOVERING → FIRING (D-056)
- Statt `resume → FIRING` gibt es den neuen Zustand **RECOVERING** in `job-machine` (Tabelle und `job-zustaende.json` werden angepasst).
- Mini-Vorprüfung:
  1. Session über den SessionManager (stiller Re-Login, sonst interaktiv mit Alarm)
  2. Kurs-URL neu auflösen
  3. `gate.load` und dann `evaluateDocument`
  4. Ist die Zielzeile schon **angemeldet oder auf der Warteliste**, wird der Endzustand übernommen, ohne zweiten Klick.
- `clicksByGroup` steht im Job-Zustand und zählt über die Erholung hinweg; die Obergrenze ist 3.
- Scheitert die Erholung, gibt es NEEDS_ATTENTION mit Alarm.

## Testmatrix (Sollwerte aus L2/L3/AC-08, nie aus der Implementierung, L3.3)
- **Handgenerator ohne Paket** (`tests/gemeinsam/klick-matrix.ts`), Fälle:
  - **Fall** (je Fall, je Fundort und je Variante):
    - Verbotstoken: abmelden, austragen, WLDEL, LVDEL, abmeld, austrag.
    - Fundort: Text bzw. value, name, id, class, title, aria-label, `data-*`, href, `formaction`, Formular-`action`/`name`.
    - Variante: Groß-/Kleinschreibung, Entity, Leerraum, Vollbreite, doppelt %-kodiert, Kombinationszeichen.
    - Mehrdeutigkeit: Präfix gegen Label, Label gegen title, zwei Absende-Elemente.
  - **× Element:** {button, input, a}
  - **× Kontext:** {initial, click-response, after-busy}
- **Soll:** 0 Klicks bzw. kein Endzustand „angemeldet“, Abbruch laut; Links nie `allowed`. Positivfälle: genau 1 Klick.
- **L3 (Fake-Uhr):** Grenzen als Literal aus AC-08 (15 in 10 s; 0,15/0,5/2 s), dazu ein Fall mit gemischten Loads und Submits und ein Fall mit BUSY nach dem Submit (0 Zusatz-Loads). `TRIES_PER_GROUP = 3` steht als Literal aus 04 §10 im Test.
- **U1:** `ntp-imprecise` beim Rückfall wird `alarm`, und `clockNeedsAlarm` liefert `true` (Uhr-Fall).
- **D-056:**
  - Logout nach erfolgreichem Klick: kein zweiter Klick, angemeldet.
  - Logout vor dem Klick: Klick nach der Erholung.
  - Erholung scheitert: Abbruch laut.

## Commit-Plan Schritt 2 (je Gruppe ein Commit, Tests im selben Commit)
1. **Erhebung + Urteil** (K1.1): `element-facts.ts`, `course-page.ts` (Leser/Klickskript), `click-guard.ts` (verschlankt), `klick-faelle.json`, `klick-matrix.ts`
2. **`evaluateDocument`** (K1.2): `evaluate-document.ts`, `fire-loop.ts`, `job-runner.ts`, `classify`-Aufruf, Matrix über alle 3 Kontexte
3. **RequestGate** (L3.1/L3.2): `request-gate.ts`, `fire-loop.ts`, `job-runner.ts`, `scheduler.ts`, `ports.ts`, `playwright-page-adapter.ts`, Statik-Test, L3-Tests mit festen Sollwerten
4. **Links nie klicken** (D-054, erst nach Bestätigung durch Nils): `job-machine.ts` (Guard), `job-runner.ts`, `texte.ts`, Umstellung der S24-Integration und -Unit-Tests
5. **RECOVERING** (D-056): `job-machine.ts`, `job-zustaende.json`, `job-runner.ts`
6. **U1:** `clock-math.ts`, `uhr-faelle.json`
7. **Browser-Nachlauf** (keine Produktänderung): Playwright S27, Snapshot-Identität, Sanftheit (B3/S12/D-043), JobRunner S14/S23, Scheduler S18, Kurzprobe der Engine; Abgabe-SHA für die AC-27-Gegenmessung
