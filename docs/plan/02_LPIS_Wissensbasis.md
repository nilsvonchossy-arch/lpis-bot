# 02 – LPIS-Wissensbasis

> Alles, was über LPIS (WU Wien) bekannt ist und für den Bau relevant ist – mit Herkunft und Verlässlichkeit.
> Stand: 03.12.2026. Quellen: öffentlicher Code von 13 LPIS-Bots (2018–2026), offizielle WU-Seiten, Anbieter-Websites. Details in `Anhang_Wettbewerb_und_Quellen.md`.

**Kennzeichnung**
- ✅ **belegt** – steht so in Code/README eines funktionierenden Bots oder auf einer WU-Seite
- 🟡 **Einzelquelle / plausibel** – nur eine Quelle oder abgeleitet
- ❓ **unbekannt** – muss im Spike am echten LPIS geprüft werden (siehe `10_Offene_Entscheidungen_und_Spikes.md`)

Wichtig: „belegt" heißt „von Bot-Autoren am echten LPIS beobachtet", nicht „von uns verifiziert". **Fat Man soll jede Annahme in Phase 0 (Spikes) am echten System bestätigen**, bevor er Logik darauf baut.

---

## 1. Was LPIS ist

- LPIS = „Lehrveranstaltungs- und Prüfungsinformationssystem" der WU. Darüber laufen An- und Abmeldungen zu Lehrveranstaltungen (LVs) und Prüfungen, Noteneinsicht, „Nummerneingabe" für Wahlfächer. ✅
- Einstieg: `https://lpis.wu.ac.at/lpis` (bzw. `https://short.wu.ac.at/wu-lpis`). ✅
- Die Vergabe bei beschränkten LVs ist meist **First come – first served** (FCFS): Wer zuerst beim Server ankommt, bekommt den Platz. ✅
- Die WU schreibt auf ihrer LPIS-Seite sinngemäß: Nur LPIS benutzen; bei „WU-fremder Software" keine Erfolgsgarantie, **kein Support und keine Nachmeldung**. ✅ (Details und Bewertung in `09_Recht_Risiko_Fairness.md`)

## 2. Login (seit 2026 grundlegend anders!)

### 2.1 Die SSO-Kette ✅
LPIS hat seit 2026 **kein eigenes Login-Formular** mehr. Der Login läuft so (laut `blueqwertz/wu-lpis-api`, `ms_login.py`, Commit vom 11.08.2026):

```
lpis.wu.ac.at/lpis
  → short.wu.ac.at/wu-lpis → bach.wu.ac.at → lpis.wu.ac.at/lpispd
  → bach-id.wu.ac.at            (Keycloak, realm "bach", client "bach-lpislg-prod")
  → login.microsoftonline.com   (Microsoft Entra ID)
       → Benutzername (h12345678@s.wu.ac.at) → Passwort
       → 2FA (Standard: Authenticator-Push mit Number Matching)
       → „Angemeldet bleiben?" (KMSI)
  → zurück zu Keycloak → lpis.wu.ac.at/kdcs/<instance>/<session>/
```

- 2FA ist für WU-Studierende **Pflicht**. ✅
- Die Keycloak-Seite bietet nur den Identity Provider `wu-microsoft` an. ✅
- **Konsequenz für uns:** Ein Bot, der nur Benutzername + Passwort an LPIS schickt, funktioniert nicht mehr. Bots, die das alte Formular nutzten (hofstaetter, MoritzRenkin u. a.), sind tot. Der Cloud-Anbieter LPIS Ninja hat seinen Dienst deswegen eingestellt. ✅

### 2.2 Persistente Anmeldung ✅/❓
- Wählt der Nutzer bei Microsoft „Angemeldet bleiben", setzt Microsoft das Cookie `ESTSAUTHPERSISTENT`. Mit diesem Cookie läuft die ganze Kette später **ohne Passwort und ohne 2FA** durch (blueqwertz nutzt das für unbeaufsichtigte Läufe). ✅
- ❓ Wie lange das Cookie gilt, bestimmt die WU-Tenant-Richtlinie (typisch Tage bis Wochen). Muss gemessen werden.
- ❓ Ob Keycloak (`bach-id`) ebenfalls ein langlebiges Cookie setzt, ist offen.
- **Konsequenz:** Der Nutzer loggt sich **einmal interaktiv** im eingebetteten Browserfenster ein (mit 2FA). Danach kann die App vor jeder Anmeldung **still neu einloggen**, solange die Microsoft-Session gilt. Das ist das zentrale Komfort-Feature (lpisbot.app macht genau das seit v0.8.37: „meldet sich vor dem Start selbst frisch bei WU an").

### 2.3 LPIS-Session ✅/🟡
- Nach dem Login liegt die Session **im URL-Pfad**: `https://lpis.wu.ac.at/kdcs/<instance>/<session>/` (früher `kdcs/bach-s##/#####/`). Alle weiteren Links sind **relativ** dazu (`DLVO?ASPP=…;SPP=…;…`). ✅
  - **Konsequenz:** Kurs-URLs sind **nach jedem Login andere**. Nie absolute Kurs-URLs speichern – immer stabile IDs (Planpunkt-ID, LV-Nummern) speichern und die URL nach jedem (Re-)Login neu auflösen.
- Sitzungsdauer: „WU's login asks for a fresh sign-in every 30 minutes" (discreteagent README). 🟡 Ob Idle-Timeout oder absolute Lebensdauer: ❓. Bewährte Praxis: Keepalive-Reload alle 120 s **und** frischer Login wenige Minuten vor der Öffnung.
- **Nur eine aktive LPIS-Session pro Account** (lpisbot.app FAQ: Wer LPIS woanders öffnet, „fliegt der Bot raus"). 🟡 Mehrere Tabs **derselben** Browser-Session sind dagegen unproblematisch (discreteagent nutzt einen Tab pro Kurs). ✅
  - **Konsequenz:** Die App muss den Nutzer deutlich warnen: „Öffne LPIS nicht parallel am Handy oder in einem anderen Browser, solange die App scharf ist."
- Ausgeloggt erkennt man daran, dass man auf `bach-id.wu.ac.at` (oder `login.microsoftonline.com`) umgeleitet wird und keine Kurstabelle da ist. ✅

## 3. Seitenstruktur

> Die Selektoren sind von 2018 bis 2026 bemerkenswert stabil geblieben (`table.b3k-data`, `td.action form`, `.timestamp`, `.b3k_alert_content`). Trotzdem: **robust parsen** (Text-/Label-basiert, mehrere Fallbacks) und bei Unsicherheit **laut scheitern**.

### 3.1 Studienplan-Seite (Einstieg nach Login) ✅
- Formular `ea_stupl` mit einem Dropdown für Studium/Abschnitt. Der Name des Dropdowns war früher `ASPP`, wird aber **inzwischen dynamisch vergeben** („Jedes Mal nach dem Einloggen steht was anderes bei name"). → Über Position (`form.controls[0]`) oder Inhalt ansprechen, nie über den Namen.
- Optionen: Studium (z. B. „BaWiRe-23"), Unterpunkte „Studium / Abschnitt" (Text enthält `/`), mit `title`-Attribut als Langname.
- Tabelle `table.b3k-data > tbody > tr` = **Planpunkte** (PP / SPP):
  - `a[id="S<sppId>"]` im Zeilenkopf → Planpunkt-ID (ohne das führende `S`).
  - `td:nth-of-type(1)` hat ein `style` mit Einrückung; `padding/16` = Tiefe im Baum.
  - `td:nth-of-type(1) span:nth-of-type(1)` = Typ (z. B. PI, VUE, LVP), `span:nth-of-type(2)` = Name.
  - Link zur LV-Anmeldung: `a[title="Lehrveranstaltungsanmeldung"]` (href enthält `DLVO`, Linktext z. B. „PI 1567 Langer H. · Wagner D. (Anmeldung 03.09.2018 15:00)"). Der Selektor wurde 2024 einmal angepasst (früher `a[href*="DLVO"]`).
  - Link zur Prüfungsanmeldung: `a[href*="GP"]`. ❓ Struktur der Prüfungsseite ungeprüft.
  - `td:nth-of-type(2)`: Antrittsversuche „x / y" (zwei Spans).
  - `td:nth-of-type(3)` Ergebnis, `td:nth-of-type(4)` Datum.
- Noten liegen unter der relativen Seite `NT`. ✅ (für spätere Zusatzfeatures)

### 3.2 LV-Seite eines Planpunkts (DLVO) – die eigentliche Anmeldeseite ✅
Eine Tabelle `table.b3k-data`, **eine Zeile pro Gruppe/Parallel-LV**:

| Element | Selektor (historisch) | Inhalt |
|---|---|---|
| LV-Nummer | `td.ver_id a` (erste Zelle, erstes Wort) | 4-stellige Nummer, z. B. `1094` (führende Nullen normalisieren) |
| Semester | `td.ver_id span` | z. B. `WS 2026` |
| Titel / Lehrende | `td.ver_title` (Text) / `td.ver_title div` | Name, Lehrende „Langer H. · Wagner D." |
| Status | `td.box div` / `.box` | „Anmeldung", „Anmeldung nicht möglich", „Wartelisteneintrag", … ; `div.box.possible` = Anmeldung jetzt möglich; `td.box.active` = man ist angemeldet |
| Kapazität | `td.capacity div[class*="capacity_entry"]` | „frei / gesamt", z. B. `19 / 25` |
| Warteliste | `td.capacity div[title*="Anzahl Warteliste"]` bzw. nach Eintrag `title*="aktuelle Wartelistenposition / Anzahl Wartelisteneinträge"` | Zahl(en) |
| Aktion | `td.action form` (Name `<PRÄFIX>_<interneID>`) mit `input[type=submit]` | Button-Wert siehe unten |
| Zeitstempel | `td.action .timestamp span` | `ab 28.09.2026 14:00` (= Öffnung) oder `bis 30.11.2026 23:59` (= Fristende einer **offenen** Anmeldung!) |
| Meldung nach Klick | `.b3k_alert_content` | Erfolgs-/Warteliste-/Fehlertext |

**Button-Beschriftungen** ✅
- `anmelden` – Anmeldung (vor der Öffnung im DOM vorhanden, aber **`disabled`**)
- `eintragen` – Wartelisteneintrag (eigener Button, wenn Gruppe voll)
- `abmelden` – man hat einen **Fixplatz** in dieser Gruppe → **niemals klicken**
- `austragen` – man steht auf der **Warteliste** dieser Gruppe → **niemals klicken**
- Formulare mit Präfix `WLDEL…` = Warteliste austragen → **niemals absenden**
- Manche Zeilen haben einen **Link** statt eines Submit-Buttons (`td.action a`, PreyMa-Fix 2022) → beides unterstützen.

**Anti-Bot-Felder** 🟡
- Laut discreteagent trägt jedes Formular pro Seitenaufruf **zufällige Felder** („`seed`, a randomly named hidden input"). Selbst gebaute POST-Requests scheitern daran; ein echter Klick im DOM nicht. Unabhängig belegt sind dynamische Feldnamen (Login 2018, Dropdown 2021+). ✅
- **Konsequenz (Leitplanke):** **Nie Requests selbst zusammenbauen.** Immer den echten Button auf der frisch geladenen Seite klicken.

**Vorab geladenes Formular („Direktschuss")** ❓
- Ob LPIS ein **vor** der Öffnung geladenes Formular (Button per JS aktiviert) **zur** Öffnung annimmt, ist öffentlich weder belegt noch widerlegt. Kein bekannter Bot macht das.
- **Entscheidung im Plan: nicht implementieren** (Gründe: unbekannte Serverreaktion, auffälliger, rechtlich/regelseitig deutlich schlechter darstellbar – siehe `09_…`).

**JavaScript-Dialoge** 🟡
- discreteagent akzeptiert Dialoge („LPIS asks: … → OK"). Welche Dialoge LPIS beim Anmelden zeigt: ❓ → Spike. Die App muss Dialoge abfangen, Text loggen und nur erwartete bestätigen.

### 3.3 Weitere Seiten / Wege
- **Nummerneingabe**: eigenes Formular für Wahlfächer/Zusatz-LVs, LV-Nummer eintippen → „anmelden …" (mit Folgeschritt). ❓ Struktur ungeprüft. Zwei alte Bots haben diesen Weg genutzt und wieder verworfen.
- **Warte-/Queue-Seite** unter Last: ❓ nie dokumentiert beobachtet; discreteagent wartet vorsorglich bis 90 s, wenn statt der Tabelle ein Text mit `warte|queue|wait` erscheint.
- **Prüfungsanmeldung** (`GP`-Link): ❓ vermutlich ähnliche Tabelle mit `anmelden`-Buttons → Spike.

## 4. Zeitverhalten zur Öffnung

- Die Freischaltung passiert **serverseitig zur vollen Minute der LPIS-Uhr**. ✅ Wer zu früh lädt, bekommt die gesperrte Seite und verliert eine Antwortzeit – ⚠️ das gilt sicher nur bei wenig Last. **Widerspruch aus der Praxis (Nils, D-051):** Ein Reload etwa 2 s vor der Öffnung lädt unter Überlast 10–35 s und kommt mit **aktivem** Anmelde-Knopf zurück. Das spricht dafür, dass LPIS den Öffnungszustand erst beim Abarbeiten prüft (H-A). Folgen für die Engine: 04 §4.4. ❓ Belegt erst durch den ersten echten Lauf.
- Typische Öffnungszeit: **14:00 Uhr** Wiener Zeit; Fristende meist **12:00 Uhr** am letzten Tag. ✅ (WU Termine & Fristen)
- **Andrang ist extrem**: „Popular groups lost more than a third of their seats within two seconds of opening" (WiSe 2026). ✅
- LPIS antwortet zur Öffnungssekunde **deutlich langsamer** (discreteagent: Navigations-Timeout 60 s; rafaelmohr: Vorlauf 500–1000 ms nötig). ✅
- Ein Klick auf `anmelden`, der zu spät verarbeitet wird, führt **nicht zu einem Fehler, sondern zu einem Wartelistenplatz** in genau dieser Gruppe (wenn Warteliste möglich). ✅ → Das muss die Engine erkennen (Alert-Text „Warteliste").
- LPIS zeigt die eigene Anmeldezeit minutengenau an (`td.box.active .timestamp`). ✅

### 4.1 Uhrzeit-Quellen ✅
- **`timeserver.wu.ac.at`** (NTP, UDP 123) – WU-eigener Zeitserver. Off-Campus/öffentliches WLAN blockiert UDP 123 manchmal → Fallbacks nötig (blueqwertz PR #3, Nov. 2026).
- **HTTP-`Date`-Header von `lpis.wu.ac.at`** – nur sekundengenau, liefert aber **harte Schranken** für die LPIS-Serveruhr (die eigentliche Autorität). Mit mehreren `HEAD /`-Anfragen engt man das Fenster ein (discreteagent: 16 Samples).
- PC-Uhren liegen oft **0,5 s und mehr** daneben. Unter WSL2 wurden 8 % Gangfehler und 3-s-Sprünge gemessen (kursfix) → Timing auf **monotoner Uhr**, nie auf der springenden Systemuhr.

### 4.2 Beobachtete Vorläufe/Strategien anderer Bots ✅
| Bot | Strategie |
|---|---|
| hofstaetter (2018) | 1,0 s vor Öffnung Reload-Schleife ohne Pause |
| blueqwertz (2026) | 0,7 s Vorlauf + NTP, Reload-Schleife ohne Pause, Re-Login 5 min vorher |
| PreyMa (2022/23) | Reload 60 ms vorher, max. 10 s |
| discreteagent (09/2026, live getestet, Erstwunsch-Gruppen erhalten) | Request so getimt, dass er **~20 ms nach Öffnung ankommt**; 0,15-s-Retries nur in den ersten 2 s, dann 0,5 s, dann 2 s; Abbruch nach 30 s gesperrt / 120 s gesamt; max. 3 Klicks je Gruppe |

**Empfehlung:** discreteagent-Strategie (präzise zielen statt Dauerfeuer). Sie war im September 2026 erfolgreich **und** ist die sanfteste.

**Ergänzung (08.12.2026):** „Präzise zielen“ bleibt, das **Ziel** ist aber offen: knapp nach der Öffnung (H-B) oder mit Vorlauf wie von Hand (H-A). Die meisten Bots oben nutzen einen Vorlauf (0,06–1 s), Nils von Hand etwa 2 s. Festlegung und Optionen: 04 §4.4.

## 5. Vergaberegeln & Wartelisten (offizielle WU-Angaben) ✅

- Wartelisten gibt es meist bei **PI, VUE, FS, AG** (LV-Typen mit Anwesenheitspflicht).
- Man darf sich auf **mehrere Wartelisten im selben Planpunkt** eintragen, **wenn alle Parallel-LVs voll sind**.
- Nachrücken passiert automatisch; Benachrichtigung per E-Mail an den WU-Account.
- **Nach erfolgreicher Anmeldung in einer Parallel-LV desselben Planpunkts werden alle anderen Wartelisteneinträge dieses Planpunkts storniert.** ← wichtig für Engine und Platz-Wächter.
- Vergabe von Wartelistenplätzen: FCFS **oder** nach Studienfortschritt (steht in den „Teilnahmevoraussetzungen" im VVZ, `vvz.wu.ac.at`).
- Nach Ende der Anmeldefrist kein automatisches Nachrücken mehr über LPIS.
- Ein Wartelisteneintrag zählt **nicht** als Anmeldung (Spezialisierungs-FAQ).
- Keine Warteliste für Mitbelegende und außerordentliche Studierende.
- **Tauschbörse**: Wer angemeldet ist, kann bei „Tauschanfrage möglich" einen Tausch zu einer Parallel-LV desselben Planpunkts anfragen. Freie Plätze → sofortiger Tausch; sonst bleibt die Anfrage bis Fristende aktiv. Kein Ranking, nicht umkehrbar. Warteliste hat Vorrang vor Tausch.
- LV-Typen: **PI** (prüfungsimmanent, Anwesenheitspflicht), **VUE** (Vorlesung mit Übung), **FS** (Forschungsseminar), **AG** (Arbeitsgemeinschaft, keine ECTS), **LVP** (LV-Prüfung, eigene Prüfungsanmeldung, 3 Prüfungswochen/Semester).
- LV-Nummern ändern sich **jedes Semester**.
- Spezialisierungen/SBWL laufen über **myWU**, nicht LPIS → **außerhalb des Scopes**.
- Prüfungsrecht: Versäumte Prüfungsabmeldung kann zu einer **Sperre von zehn Wochen** führen (RL Prüfungsordnung ab 01.10.2026, laut kursfix-Recherche) 🟡 → Bei Tests mit Prüfungsanmeldungen aufpassen!

## 6. Kalender – reale Anmeldefenster als Testanker ✅

(WU „Termine und Fristen", abgerufen 03.12.2026 – vor jedem Einsatz in LPIS gegenprüfen)

| Was | Öffnung | Ende |
|---|---|---|
| Prüfungsanmeldung WS 26/27, 3. Prüfungswoche | **11.01.2027 14:00** | 21.01.2027 12:00 |
| STEOP-LV-Anmeldung SS 2027 | **27.01.2027 14:00** | 09.03.2027 |
| Prüfungsanmeldung SS 2027, 1. Prüfungswoche | 15.02.2027 14:00 | 25.02.2027 12:00 |
| Prüfungsanmeldung SS 2027, 2. Prüfungswoche | 12.04.2027 14:00 | 22.04.2027 12:00 |
| Prüfungsanmeldung SS 2027, 3. Prüfungswoche | 07.06.2027 14:00 | 17.06.2027 12:00 |
| Reguläre LV-Anmeldungen SS 2027 | je LV, meist Ende Jan./Feb.; Zeit steht auf der LV-Seite („ab …") | |

## 7. Bekannte Brüche in der Vergangenheit (Lehren)

| Wann | Änderung | Folge für Bots |
|---|---|---|
| ≤2021 | Dynamische Feldnamen (Dropdown `ASPP`) | Bots mit festen Namen brachen |
| 2022 | Manche Aktionen als Link statt Button; Query-Parameter-Format | Selektor-Anpassungen |
| 2024 | Link zur LV-Anmeldung je Planpunkt anders | Selektor `title="Lehrveranstaltungsanmeldung"` |
| 2026 | SSO mit Microsoft + 2FA | **alle** Passwort-Bots tot; Cloud-Dienst eingestellt |

**Lehre:** LPIS ändert sich ~1× pro Jahr in einer Weise, die Bots bricht. Darum: Parser zentral und austauschbar, Prüflauf vor jeder Saison, Remote-Hinweis an alle Nutzer, Update-Mechanismus (siehe `07_…`).

## 8. Was Fat Man am echten LPIS erheben muss (Checkliste für Spikes)

(IDs wie in `10_Entscheidungen_und_offene_Fragen.md` §3 – dort stehen auch die Fallbacks.)

- **S-01** Läuft der Microsoft-Login inkl. Number-Matching in einem eingebetteten Chromium (Electron) ohne Warnung? Welche User-Agent-Einstellung ist nötig?
- **S-02** Bleibt man mit „Angemeldet bleiben" über App-Neustarts eingeloggt? Wie lange? Läuft ein stiller Re-Login nach Ablauf der LPIS-Session ohne Interaktion durch?
- **S-03** LPIS-Session: Idle- oder absolute Lebensdauer? Wirft ein Re-Login bestehende Tabs raus (neuer Session-Pfad)?
- **S-04** Strukturen von Studienplan-, LV-, Prüfungs- und Nummerneingabe-Seite als **anonymen Strukturexport** erheben (nur Klassen und Zähler, D-093); daraus synthetische Fixtures mit Rundweg-Nachweis (D-152).
- **S-05** Exakte Alert-Texte nach: Erfolg, Warteliste, „bereits angemeldet", Fehler, Frist abgelaufen (Erfolg/Warteliste erst beim ersten echten Lauf oder im Beobachter-Modus). Erkundung liefert nur Alert-Klassen; Wortlaute nicht im Repo.
- **S-06** Gibt es JS-Dialoge beim Anmelden/Eintragen?
- **S-07** Ist der `anmelden`-Button einer anderen Gruppe klickbar, während man auf einer Warteliste desselben Planpunkts steht?
- **S-08** Struktur der Nummerneingabe-Seite.
- **S-09** Welche Hosts lädt der Microsoft-Login (für die Navigations-Allowlist)?
- **S-10** Reaktionszeiten von LPIS (normal vs. zur Öffnung) – Messung über die eingebaute Timeline.

**Sicherheitsregel für Spikes:** Lesen ist unkritisch. **Klicks nur bei LVs/Prüfungen, die der Nutzer wirklich will** – Prüfungsanmeldungen haben Abmeldefristen und Sperrfolgen.

**Wer erhebt das?** Die Fat-Man-Rollen laufen in einer Sandbox, deren Netz nur `registry.npmjs.org` und PyPI erlaubt – **LPIS, Microsoft-Login und `timeserver.wu.ac.at` sind für das Team unerreichbar** (gewollt: kein Agent kann versehentlich echte Anmeldungen auslösen). Alle Punkte oben erhebt **Nils auf Windows** mit einem vom Team gebauten **Erkundungs-Build** (Etappe T0-2 in `08_Etappen_und_Abnahme.md`), der einen anonymen Strukturexport (Klassen und Zähler) in eine Datei schreibt. Das Team arbeitet danach ausschließlich mit daraus abgeleiteten synthetischen Fixtures und dem Fake-LPIS.
