# Beobachtung im ersten echten Lauf (S-03, Einzelauftrag)

Zweck: Im ersten echten Lauf wollen wir fünf Dinge sehen, die wir im Übungs-LPIS nicht prüfen können. Du klickst dafür nichts zusätzlich. Du beobachtest nur und gibst danach das Protokoll ab.

Kennzeichen: ✅ steht so im Code (Stand 41676d9, Log-Datei und Belegklasse ab LB-OBS1) · ⚠️ Annahme, vor S-03 zu prüfen · 🔜 folgt mit einem späteren Stand.

## Grundregeln

- Ein Auftrag, eine LV, die du wirklich willst (P-010). Keine Prüfungsanmeldung zum Testen.
- Du kopierst **nie** Werte: keine Adressen, keine Kurs- oder Sitzungsnummern, keine Namen. Wir brauchen nur **Ereignisnamen und Klassen** (z. B. `session.login-start`, `reason: logout-observed`). Platzhirsch schreibt ohnehin nur solche Codes ins Protokoll (P-003).
- Du greifst nicht ein, solange Platzhirsch keinen Alarm zeigt. Bei einem Alarm machst du, was die Meldung sagt.

## Ablauf des Beobachtungslaufs (D-296)

Dieser erste Lauf ist ein **Beobachtungslauf**. Er soll vor allem Belege liefern. Er gilt auch dann als gelungen, wenn die Anmeldung zur LV nicht klappt, solange Platzhirsch sicher und laut bleibt.

**Vor dem Lauf: in der App anmelden.**
1. Starte Platzhirsch. Oben neben dem Anmeldestatus steht der Knopf **„Login-Fenster öffnen“**. Er erscheint, solange du nicht angemeldet bist, und zusätzlich, solange die Warnung „kann nicht automatisch verlängert werden“ gilt (LB-HOST1-N7).
2. Melde dich in diesem Fenster wie gewohnt bei der WU an und schließe es danach.
3. Melde dich **nicht** im Erkundungsfenster und **nicht** im normalen Browser an. Beide speichern ihre Anmeldung getrennt von der App. Die App kann diese Anmeldung nicht nutzen. ✅ (App: Partition `persist:wu`, Erkundung: `persist:wu-erkundung`)
4. Lege **einen** Auftrag an, für **eine** LV, die du wirklich willst (P-010). Nie eine Prüfung.
5. Bleib während des Anmeldefensters am Rechner.

**Während des Laufs bei der Warnung „kann nicht automatisch verlängert werden“** ✅ (LB-HOST1-N7, D-307):
- Text: „Die Anmeldung läuft ab und kann nicht automatisch verlängert werden. Bitte jetzt in der App anmelden.“ (Ereignis `session.renewal-interactive-required`).
- Das bedeutet: Die geplante Verlängerung der Anmeldung braucht deine Eingabe. Der Auftrag **läuft weiter** mit der bestehenden Anmeldung. Platzhirsch versucht keine weitere stille Verlängerung (im Protokoll `session.renewal-blocked`).
- Melde dich jetzt über **„Login-Fenster öffnen“** in der App an. Nach erfolgreicher Anmeldung macht Platzhirsch genau einen neuen Versuch ohne Eingabe (`session.renewal-unblocked`, danach `session.login-start`).
- Notiere die Uhrzeit (Minute).

**Während des Laufs bei einem Alarm zur Anmeldung** (Auftrag „braucht Aufmerksamkeit“, Grund Anmeldung):
- Alarmtext: „Die LPIS-Anmeldung ist abgelaufen. Platzhirsch versucht eine neue Anmeldung ohne Eingabe. Gelingt das nicht oder verlangt LPIS eine Eingabe, endet dieser Auftrag. Dann bitte über „Login-Fenster öffnen“ anmelden und den Auftrag neu starten.“ ✅
- Das bedeutet: LPIS verlangt eine Anmeldung mit deiner Eingabe. Der Auftrag ist damit **beendet**. Die App übernimmt die Anmeldung aus dem Fenster nicht selbst und setzt den alten Auftrag nicht fort.
- **Anmelden, dann neuen Auftrag starten** ✅ (LB-HOST1-N7, D-307): Melde dich über **„Login-Fenster öffnen“** in der App an, nicht im Browser. Nach erfolgreicher Anmeldung macht Platzhirsch genau **einen** neuen Versuch ohne Eingabe (`session.interactive-retry`, `by: app-login`). Ebenso macht ein **neu angelegter Auftrag** genau einen Versuch (`by: new-job`). Gelingt er, läuft der neue Auftrag normal. Verlangt LPIS wieder eine Eingabe, endet der neue Auftrag laut, und es folgt kein weiterer Versuch, bis du dich wieder anmeldest oder einen neuen Auftrag startest.
- Notiere die Uhrzeit (Minute). Das ist ein Beleg für uns, kein Fehler von dir.

**Nach dem Lauf:**
1. Mach einen Screenshot von **Verlauf → Protokoll dieser Sitzung**, bevor du Platzhirsch schließt.
2. Öffne **Einstellungen → Protokolldateien → „Log-Ordner öffnen“** und nimm die Datei dieses Laufs. Diese Datei ist der Bericht des Laufs. Einen eigenen Knopf „Bericht speichern“ gibt es nur im Erkundungsfenster.
3. Gib beides unverändert an den Taskmanager, dazu die Notiz unten.

## Wo du die Ereignisse siehst

- **In der App:** **Verlauf → Protokoll dieser Sitzung** zeigt die Meldungen (Info, Ergebnis, Alarm) seit dem Start. ✅ Nach einem Neustart beginnt es neu. Mach also einen Screenshot, bevor du Platzhirsch schließt.
- **Engine-Ereignisse:** Platzhirsch schreibt jedes Engine-Ereignis als eine JSON-Zeile in eine **Protokolldatei** (`{"time": "…", "event": "…", …}`). ✅ (LB-OBS1)
  - Ort: **Einstellungen → Protokolldateien → „Log-Ordner öffnen“**. Der Ordner heißt `logs` und liegt im Datenordner der App. Der Knopf findet ihn immer. ⚠️ Den genauen Pfad unter Windows (vermutlich `%APPDATA%\lpis-bot\logs`, weil kein eigener Produktname gesetzt ist) prüfen wir im Trockenlauf.
  - Je Start entsteht eine neue Datei `platzhirsch-<Datum und Uhrzeit>.jsonl`. Die letzten fünf bleiben erhalten, ältere löscht Platzhirsch beim Start. Nimm also die Datei vom Lauf, bevor du Platzhirsch öfter als viermal neu startest.
  - Die Datei enthält nur Ereignisnamen, Klassen und Zahlen (P-003). Platzhirsch lässt dafür nur Felder aus einer festen Liste durch (LB-OBS1-N1):
    - Fehlertexte stehen nur als Klasse da (z. B. `net::ERR_ABORTED`, `TimeoutError`). Ein ganzer Meldungstext wird zu `other`.
    - LV-, Auftrags- und Öffnungsnummern stehen nur als Kurzschlüssel da, z. B. `lv: k3f9a01c2`. Innerhalb einer Datei bedeutet derselbe Schlüssel dieselbe LV. In der nächsten Datei ist er anders. Die echte Nummer lässt sich daraus nicht zurückrechnen.
    - Unbekannte Felder fallen weg. Dann steht nur ihre Anzahl da (`dropped`). Wird eine Datei zu groß (5 MB), endet sie mit der Zeile `log.limit-reached`. Das ist im Einzelauftrag nicht zu erwarten, melde es aber.
- Abgeben: die Protokolldatei des Laufs und den Screenshot an den Taskmanager, unverändert. Er zählt die Ereignisse aus.

## 1 · Wie weist LPIS eine abgelaufene Session ab?

Frage: Leitet LPIS die abgelaufene Session per 3xx auf den Login-Host (bach-id) um (D-269, `login-document`)? Oder zeigt es eine Seite mit Status 200 und dem Hinweis „abgelaufen“ (`logout-document`)?

Ereignisse ✅:
- `session.logout-observed` mit `evidence` (LB-OBS1): Platzhirsch hat eine Abmeldung erkannt. Das Feld sagt, woran:
  - `evidence: navigation`: LPIS hat per 3xx auf den Login-Host weitergeleitet (Weg D-269).
  - `evidence: login-document`: LPIS hat mit Status 200 ein Anmeldeformular gezeigt.
  - `evidence: logout-document`: LPIS hat mit Status 200 eine Abmelde- oder „Sitzung abgelaufen“-Seite gezeigt.
  - `late: true` heißt: Die Abmeldung kam erst nach Ablauf einer Frist an. Sie zählt trotzdem.
- `session.login-start` mit `reason: logout-observed` und `evidenceEpoch`: Danach erholt sich Platzhirsch (AC-11).
- `adapter.evidence-without-document` mit `outcome: failed | unloaded`: Begleitzeile zum Weg 3xx. Die Navigation ist abgebrochen, weil der Kurs-Tab-Filter den Login-Host sperrt.
- `course-tab.login-host-loaded` (in der Datei und zusätzlich als Info in der App): Der Kurs-Tab hat den Login-Host doch geladen. Der Filter hätte das sperren müssen.

So liest du es:
- **Gut:** Auf `session.logout-observed` folgt `session.login-start` mit `logout-observed`, danach geht der Lauf weiter. Welche Klasse kommt, ist die Antwort auf die Frage, nicht gut oder schlecht.
- **Auffällig:** `course-tab.login-host-loaded`. Oder die Session läuft ab, ohne dass ein `session.logout-observed` folgt (siehe Punkt 2). Oder `session.logout-observed` kommt ohne folgendes `session.login-start`.

Was du tust: nur beobachten. Kam eine Abmeldung, notiere die ungefähre Uhrzeit (Minute reicht).

## 2 · Zähler `navigation.no-loader-id` und `session-suspect`

Frage (D-271): Wie oft liefert Electron bei einer gescheiterten Navigation keine `loaderId`? Ohne sie gibt es keinen Beleg, nur einen Verdacht.

Ereignisse ✅:
- `navigation.no-loader-id` mit `outcome`, `error` (nur Fehlerklasse wie `net::ERR_ABORTED`) und `count` (laufende Anzahl je Tab).
- `job.unexpected-page` mit `pageClass: session-suspect` und `count`. Dazu `job.session-suspect` mit `outcome: renewed | deferred | kept | failed | no-session`.

So liest du es:
- **Gut:** `navigation.no-loader-id` kommt nicht oder selten vor. Folgt ein `session-suspect`, kommt danach `job.session-suspect` mit `outcome: renewed`, und der Lauf geht weiter.
- **Auffällig:** `navigation.no-loader-id` kommt bei jeder Abmeldung. Oder `session-suspect` kommt zweimal hintereinander. Dann hält der Auftrag laut an (siehe Punkt 5).

Was du tust: nur beobachten. Die Häufigkeit entscheidet, ob die Zuordnung später erweitert wird (OR-SESSION-E, Messauftrag).

## 3 · Beleg, während dein sichtbarer Login offen ist (H4, D-281)

Frage: Wie oft trifft eine erkannte Abmeldung auf ein offenes Anmeldefenster, in dem du dich gerade selbst anmeldest?

🔜 Die Regel „kein Maschinen-Login, solange dein sichtbarer Login offen ist“ mit dem Ereignis `deferred: user-login-open` folgt mit UI-LOGIN1 (worker-4, nach N6). Im Stand 41676d9 gibt es das Ereignis noch nicht. Nach dem Einbau wird hier der genaue Ereignisname nachgetragen.

So liest du es (nach dem Einbau):
- **Gut:** Höchstens selten `deferred: user-login-open`. Nach deiner Anmeldung folgt `job.session-changed`, und der Auftrag läuft mit der neuen Session weiter.
- **Auffällig:** Es kommt oft, oder der Auftrag hängt, solange dein Fenster offen ist.

Was du tust: Melde dich im Fenster an oder schließe es. Lass es nicht lange offen liegen.

## 4 · Login nach Beleg neben deinem sichtbaren Login (PR-62c)

Frage: Startet ein Maschinen-Login nach Beleg, während dein sichtbarer Login läuft? Und wirft LPIS dann eine der beiden Sessions hinaus?

Ereignisse:
- 🔜 `session.login-start` mit `reason: user-visible` (dein Fenster): Im Stand 41676d9 öffnet die App das Anmeldefenster noch direkt, ohne dieses Ereignis. Es kommt mit UI-LOGIN1 (PR-62c). Bis dahin erkennst du dein Fenster nur daran, dass du es selbst geöffnet hast. Notiere die Minute.
- ✅ `session.login-start` mit `reason: logout-observed` (Login nach Beleg).
- Danach `job.session-changed` oder ein neuer Beleg (wieder `session.login-start` mit `logout-observed`).

So liest du es:
- **Gut:** Die beiden Logins überschneiden sich nicht (kein `logout-observed` in der Minute, in der dein Fenster offen war). Oder es kommt danach genau ein `job.session-changed`, und dann geht es normal weiter.
- **Auffällig:** Auf eine Überschneidung folgt ein weiterer Beleg. Dann hat LPIS die erste Session beim zweiten Login hinausgeworfen (offene Frage aus D-098).

Hinweis: Mit der Regel aus Punkt 3 sollte die Überschneidung nicht mehr vorkommen. Bis dahin ist dieser Punkt die Beobachtung.

## 5 · Session-Alter, Keepalive und Folgezähler

Frage (D-098): Läuft die Session ab Login ab (`absolute`, Standard) oder ab der letzten Aktivität (`sliding`)? Und erneuert Platzhirsch sie rechtzeitig vor der Öffnung?

Ereignisse ✅:
- `job.keepalive`: steht vor jedem Keepalive-Load (alle 120 s bis zur Vorbereitung).
- `session.early-renewal`, bzw. verschoben `session.early-renewal-deferred`: frühe Erneuerung vor der Altersgrenze. Der Vorlauf `earlyRenewLead` ist 300 s, das Modell `sessionTtlMode` ist `absolute`.
- `session.scheduled-renewal` mit `kind: final-sync | retry | suspect`, verschoben `session.scheduled-renewal-deferred`, abgebrochen `session.scheduled-renewal-aborted`. Kein Ersatz: `session.renewal-kept` (die alte Session gilt weiter).
- Folgezähler D-113: `job.unexpected-page` mit `count` (Datei). Beim zweiten Mal in Folge folgt `NEEDS_ATTENTION` mit Alarm `job.attention.layout`. Diesen Alarm siehst du **nur in der App** (Verlauf, Screenshot), nicht in der Datei.

So liest du es:
- **Gut:** Vor der Öffnung höchstens eine `session.early-renewal` und kein Beleg zwischen den Keepalives. Kein `job.attention.layout`.
- **Auffällig:** Ein Beleg (`session.login-start` mit `logout-observed`) kommt trotz Keepalive kurz nach einem `job.keepalive`. Das spräche für eine kürzere Lebensdauer als angenommen oder für `sliding`. Ebenfalls auffällig: `job.attention.layout`.

Was du tust: nur beobachten. Bei `job.attention.layout` siehst du in LPIS selbst nach, ob du angemeldet bist, und meldest die Uhrzeit.

## Notiz an den Taskmanager

Bitte nach dem Lauf in dieser Form, ohne Werte:

```
S-03 Datum/Uhrzeit (Minute):
Ergebnis des Auftrags (REGISTERED / WAITLISTED / … ):
1 Abweisung: session.logout-observed evidence = navigation / login-document / logout-document (Anzahl je Klasse) · login-host-loaded ja/nein
2 navigation.no-loader-id: Anzahl ___ · session-suspect: Anzahl ___
3 user-login-open: Anzahl ___ (oder „noch nicht eingebaut“)
4 user-visible und logout-observed überschneiden sich: ja/nein · danach weiterer Beleg ja/nein
5 early-renewal: Anzahl ___ · job.attention.layout ja/nein
6 Alarm zur Anmeldung (INTERACTIVE_REQUIRED): ja/nein · Uhrzeit (Minute) ___ · danach über „Login-Fenster öffnen“ angemeldet ja/nein
Protokolldatei/Screenshot abgegeben: ja/nein
```
