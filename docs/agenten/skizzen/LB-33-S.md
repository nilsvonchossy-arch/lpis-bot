# LB-33-S · Skizze: Erkundungsexport als geschlossenes Schema (D-093)

Stand: worker-4, Basis 8196c08 (Tree 6a1283a). Grundlage: D-093, E-018 (Stellungnahme Orchestrator), PR-06, PR-07 (P1/P2), LB-32, LB-DOC2 (9cd3622), D-060/065/067/068/070/071/080/083/089. Das hier ist ein Entwurf ohne Produktcode.

## 0 · Grundsatz: zwei Riegel

1. **Erfassung:** Ein neuer In-Page-Collector liest das inerte Template wie heute (D-024). Er gibt nur Enums, Ja/Nein und Zählungen zurück. Er kopiert nie einen Text, Attributwert, Namen oder Host in sein Ergebnis.
2. **Validierung in main:** `parseExport()` prüft jedes Objekt gegen eine geschlossene Spezifikation. Es baut eine **frische Kopie** nur aus den Spec-Feldern auf. Jeder Fehler (zusätzlicher Schlüssel, String außerhalb des Enums, Zahl außerhalb der Grenzen, zu langes Array) verwirft die Seite bzw. den ganzen Export und meldet das laut (L5).

Ein Leck ist damit konstruktiv ausgeschlossen. Kein Feld des Schemas hat den Typ „freier String“, deshalb kann Seitentext höchstens als eines der fest gelisteten Wörter erscheinen. Der Collector ist kein Sicherheitsanker. Selbst wenn er fehlerhaft wäre, lässt der Validator nichts durch, was nicht im Vokabular steht.

## 1 · Schema

Neue Datei `src/shared/exploration-schema.ts`. Eine deklarative Spezifikation besteht aus kleinen Kombinatoren `obj/enumOf/int/bool/arr`, ohne Paket (P-007). Daraus entstehen drei Dinge:
- (a) der TS-Typ per Inferenz,
- (b) der Validator `parseExport`/`parseStructure`,
- (c) `toJsonSchema()`, das für jedes Objekt `additionalProperties: false` und `required` erzeugt (für Tests und Doku).

Es gibt also eine Stelle für alle drei (P-004).

```ts
// Count = Ganzzahl 0..200 (Zeilen, Formulare) bzw. 0..50 (sonst); Arrays mit fester Obergrenze
interface ExplorationExportV3 {
  schemaVersion: 3;
  pages: { page: ExplorationPage; result: PageResult }[];            // ≤ 8, wie heute
  structures: PageStructure[];                                         // ≤ 6 (Plan + 3 LV + GP + Nummerneingabe)
  rejectedStructures: Count;                                           // vom Validator verworfene Seiten (L5)
  probes: Partial<Record<Probe, ProbeObservation>>;                    // wie heute, Zahlen begrenzt (F7)
  network: { hostClass: HostClass; allowed: boolean; count: Count }[]; // ≤ 14
  login: { steps: Count; hostClasses: HostClass[] };                   // ≤ 12, Reihenfolge der Login-Frames
}
type HostClass = "lpis" | "wu-entry" | "wu-auth" | "wu-other" | "microsoft-login" | "microsoft-asset" | "other";

interface PageStructure {                    // je Seite
  page: ExplorationPage;                     // angeforderte Seite (Rundgang)
  detected: "plan" | "course" | "exam" | "unknown";
  counts: { tables: Count; dataTables: Count; rows: Count; courseRows: Count; forms: Count;
            submitElements: Count; links: Count; scripts: Count; iframes: Count };
  linksTo: { course: Count; exam: Count; numberEntry: Count };
  headers: HeaderClass[];                    // Treffer der Kopf-Allowlist, eindeutig, sortiert
  otherHeaders: Count;
  metaRefresh: boolean;
  busyIndicator: boolean;                    // „bitte warten“ wie course-page.ts
  alerts: ("WAITLISTED" | "UNCLEAR")[];      // ≤ 8
  rows: RowStructure[];                      // ≤ 60
  rowsTruncated: boolean;
  outsideForms: FormStructure[];             // ≤ 20, Formulare außerhalb bestätigter Zeilen (D-070)
}
type HeaderClass = "lv-nr" | "typ" | "titel" | "termin" | "plaetze" | "kapazitaet" | "freie-plaetze-gesamt"
  | "status" | "antritte" | "antrittsversuche" | "ergebnis" | "note" | "datum" | "pruefung";

interface RowStructure {                     // je Zeile
  index: Count;                              // 1-basierte Position in der Tabelle
  kind: "course-row" | "exam-form";
  lvId: { anchor: boolean; shape: "4d" | "other-digits" | "missing"; references: Count; places: LvPlace[] };
  capacity: { cell: boolean; entry: boolean; entries: Count; counterFormat: boolean;
              waitlistCounter: boolean; cellLabel: "none" | "capacity" | "other"; extraContent: boolean };
  timestamp: { present: boolean; format: "ab-exact" | "bis-exact" | "with-seconds" | "other" | "absent" };
  forms: FormStructure[];                    // ≤ 4
  submits: SubmitStructure[];                // ≤ 4
  linkAction: boolean;                       // S31: Aktionsvokabel nur an <a>, kein Absende-Element
  actionCellTokens: { token: "abmeld" | "austrag" | "wldel"; element: "text" | "span" }[]; // ≤ 8, wie heute
  engine?: EngineView;                       // nur bei F1 = ja
}
type LvPlace = "anchor" | "ver-id-text" | "form-name" | "form-id" | "form-action" | "control-name" | "control-value" | "control-id" | "href";
type PrefixClass = "LVA" | "WLADD" | "WLDEL" | "LVDEL" | "other" | "none";
type LabelClass = "anmelden" | "anmeldung" | "abmelden" | "eintragen" | "austragen" | "warteliste" | "other" | "empty";

interface FormStructure {
  placement: "wraps-row" | "inside-row" | "outside";
  prefix: { source: "name" | "id" | "none"; class: PrefixClass; other?: PrefixShape }; // other nur bei class "other"
  method: "get" | "post" | "other" | "none";
  actionRoute: "DLVO" | "GP" | "Nummerneingabe" | "other" | "none";
  submits: Count; hiddenInputs: Count; seedInput: boolean;
}
interface PrefixShape {                      // LB-32, nie das Präfix selbst
  length: number;                            // Ganzzahl 1..13, 13 = „13 oder mehr“
  classes: ("upper" | "lower" | "digit" | "otherAscii" | "nonAscii")[]; // eindeutig, sortiert
  separator: "underscore" | "none" | "other";
  suffix: "digits" | "none" | "other";
  submitLabel: LabelClass;                   // Allowlist-Treffer des zugehörigen Absende-Elements
}
interface SubmitStructure {
  tag: "button" | "input" | "a" | "other";
  type: "submit" | "button" | "image" | "reset" | "none" | "other";
  label: LabelClass; labelSource: "text" | "value" | "none";
  ariaLabel: LabelClass | "absent";
  disabled: boolean; inForm: boolean; formPrefix: PrefixClass;
}
interface EngineView {                       // F1: Urteil von createElementJudge, nur als Enum
  verdict: "allowed" | "forbidden" | "link" | "ambiguous" | "none";
  action: "register" | "waitlist" | "unregister" | "leave-waitlist" | "none";
  enabled: boolean;
  reason: "attributes-unreadable" | "no-form" | "not-submit" | "label" | "label-conflict"
    | "attribute-conflict" | "prefix-conflict" | "other" | "none";
}
```

Der Zwischenstand (`erkundung-zwischenstand.json`) speichert dasselbe validierte Objekt.

## 2 · Feldliste: Quelle und warum kein Leck

Für alle Felder gilt: Der Collector gibt nur den Klassifikationswert zurück. Der Validator akzeptiert nur Werte aus der Spec. Ein Seitenwert kann also nicht in die Ausgabe kopiert werden, auch nicht als Token, denn es gibt keine Token-Zuordnung mehr (keine `<lv1>`, `x-el1`, `k1`).

| Feld | Quelle (DOM-Stelle, Funktion) | Wertebereich | Warum kein Text/Wert/ID/Host/Script |
|---|---|---|---|
| `detected` | Seitenerkennung wie `inspectFragment` (ea_stupl+b3k-data → plan, GP-Formular → exam, bestätigte Zeile → course) | Enum 4 | festes Vokabular |
| `counts.*`, `linksTo.*` | Längen der vom Collector gesammelten Elementlisten; `linkPage()` für die Linkart | Count, gedeckelt | nur `.length`. Der Code weist nie einen geparsten Seitenwert zu (Review- und Testpunkt T2). Deckel 200/50 |
| `headers`, `otherHeaders` | `th`-Text, exakter Treffer gegen die Kopf-Allowlist (`headers`/`capacityHeaders`) | Enum-Menge, Count | Treffer → Enum-Name, sonst nur gezählt |
| `metaRefresh` | `meta[http-equiv=refresh]` vorhanden | Ja/Nein | Inhalt/URL wird nicht gelesen |
| `busyIndicator` | `/bitte warten/i` auf Seitentext (wie `course-page.ts`) | Ja/Nein | 1 Bit |
| `alerts` | `.b3k_alert_content`-Text geht **flüchtig** nach main, dort `observeAlert()` → Kategorie | Enum 2 | Der Text wird nicht gespeichert, nur die Kategorie |
| `rows[].index` | Position der `tr` in `table.b3k-data` | Count 1..60 | Ordinalzahl, kein Seitenwert |
| `lvId.anchor` | `td.ver_id a[href^="#LV"]` passt auf `anchorPattern` | Ja/Nein | – |
| `lvId.shape` | Ziffernform der LV im ver_id (wie `lvOf`: genau 4 Ziffern) | Enum 3 | Form statt Zahl |
| `lvId.references`, `places` | Der Collector vergleicht **in der Seite** die Zeilen-LV mit name/id/value/action/href der Zeilen-Elemente und zählt die Treffer | Count, Enum-Menge | Ersetzt die LV-Häufigkeit aus D-067 ohne Token. Ausgegeben wird nur Anzahl und Ort |
| `capacity.*` | `td.capacity`, `div.capacity_entry` (D-080 a), Zähler `^\d{1,4} / \d{1,4}$`, `title="Anzahl Warteliste"`, Label an td und Kind | nur Ja/Nein, Count, Enum 3 | Die Zahl selbst ist nie im Ergebnis, nur „passt aufs Format“ |
| `timestamp.format` | `.timestamp` bzw. Element nur mit Zeitstempel; Regeln wie D-080 b; Sekunden wie D-047 | Enum 5 | Datum und Uhrzeit sind nie im Ergebnis |
| `forms[].placement` | `formOf`/Vorfahre relativ zur Zeile | Enum 3 | – |
| `prefix.class` | name/id von form; Präfix vor `_`, exakter Treffer in `signatureClasses` = {LVA, WLADD, WLDEL, LVDEL} | Enum 6 | festes Vokabular (D-070) |
| `prefix.other` | siehe §3 | Count 1..13, Enums | Form statt Zeichen |
| `method`, `actionRoute` | `form@method`, `routePattern` auf `form@action` | Enum | Pfad, Query und Host werden verworfen |
| `submits`/`hiddenInputs`/`seedInput` | Steuerelemente im Formular; `input[name=seed]` | Count, Ja/Nein | Der seed-Wert wird nicht gelesen |
| `SubmitStructure.*` | button/input/a der Zeile; Beschriftung aus Text bzw. value, exakter Treffer (NFC, trim, lower) in `actionValues` | Enums, Ja/Nein | Treffer → Enum, sonst `other`/`empty` |
| `ariaLabel` | `aria-label`, gleiche Klassifikation | Enum | – |
| `linkAction` | `a` mit Aktionsvokabel und kein Absende-Element | Ja/Nein | – |
| `actionCellTokens` | `observe()` aus `exploration-dom.ts`, unverändert | Enums | schon heute ohne Text |
| `engine` (F1) | `createElementJudge().rowControl()` auf den Zeilenkandidaten, wie im Klickpfad | Enums, Ja/Nein | `label`, `path` und `facts` des RowControl werden verworfen. Ein unbekannter `reason` wird zu `other` |
| `network[]` | `onBeforeRequest`: `hostClass(hostname)` über die Policy-Funktionen (`isKnownExplorationHost` usw., nur lesend) plus Zähler | Enum 7, Ja/Nein, Count | Der Hostname wird nie gespeichert. `lv7634.wu.ac.at` wird zu `wu-other` |
| `login` | Frame-Navigationen im Login-Fenster → `hostClass`-Folge | Count, Enum-Liste | keine URL, keine Query, kein Tenant |
| `probes` | App-Messung (keine Seitenwerte) | Enum, Ganzzahlen begrenzt | F7 |

## 3 · LB-32 eingearbeitet

- **WLADD** ist ein Wert von `PrefixClass`. Es ist dieselbe eine Konstante `signatureClasses` im Collector (P-004).
- **Form-Deskriptor für `other`:** Das Präfix ist der Teil vor dem ersten `_`, sonst vor den Endziffern, sonst der ganze Wert. Exportiert werden:
  - `length` (1–12, 13 = „13 oder mehr“),
  - die Zeichenklassen als Menge (`upper`/`lower`/`digit`/`otherAscii`/`nonAscii`; Unicode wird zu `nonAscii`),
  - `separator`, `suffix` (nur „Ziffern ja/nein“, keine Stellenzahl),
  - `submitLabel` als Allowlist-Treffer des Absende-Elements.

  Das Präfix selbst kann nicht erscheinen, weil kein Feld Zeichen aufnimmt (D-065/D-089). Ein Beispiel für ein unbekanntes `XYZAB_7634` mit „eintragen“: `{class:"other", other:{length:5, classes:["upper"], separator:"underscore", suffix:"digits", submitLabel:"eintragen"}}`.
- Die Maskenänderung aus LB-32 entfällt (D-093). Die LB-32-Pflichttests gehen in T1/T3/T5 auf: Marker nie im Export, Klassen statt Zeichen, bekannte Präfixe ohne Deskriptor, Gegenprobe.

## 4 · PR-06/PR-07-Befunde

| Befund | Status im neuen Pfad |
|---|---|
| N1-Rest: `aria-label="Antrittsversuche"` am td gibt „7 / 9“ aus | Konstruktiv ausgeschlossen. Die Kapazität liefert nur `counterFormat`/`cellLabel:"other"`. Es gibt kein Feld für die Ziffern |
| N1-Rest: Tabulatoren im Zähler, zweiter Eintrag neben ungültigem Nachbarn | Konstruktiv ausgeschlossen. Normalisierung ändert höchstens ein Bit (`counterFormat`), nie die Ausgabe von Zeichen |
| Zeitstempel mit Tab | Konstruktiv ausgeschlossen. `timestamp.format` ist ein Enum, Datum und Uhrzeit werden nie übernommen |
| `<script>` nur mit Zeitstempel | Konstruktiv ausgeschlossen. script/style/template-Inhalte liest der Collector nicht. Exportiert wird nur `counts.scripts`. Selbst ein gelesener Text würde am Enum scheitern |
| N4-Rest: fremdes Formular `WLDEL_` + „Abmelden“ ohne Anmeldekontext | Konstruktiv ausgeschlossen als Leck. Ausgegeben werden `outsideForms[{placement:"outside", prefix.class:"WLDEL"}]` und `label:"abmelden"`, also nur festes Vokabular. D-070 verlangt genau das auf jeder Seite. Der fehlende Kontext ist als `placement` sichtbar, statt Text freizugeben. Die Nummer 7634 hat kein Feld |
| N3-Rest: Host-Zuordnung bei zusammengesetzter LV (73-461) | Konstruktiv ausgeschlossen. Es gibt keine Hostnamen, nur `hostClass`. Damit gibt es auch keine Zuordnung, die stimmen müsste |
| N3: Roh-ID in hosts/loginUrls | Konstruktiv ausgeschlossen. Hosts und URLs sind nicht im Schema |
| N2 (stabile Namen), N5/N6 (Token, Arten) | Entfallen. Es gibt keine Tag- oder Attributnamen und keine Token. Die LV-Häufigkeit (D-067) liefert `lvId.references/places` |
| B5-Rest (eTLD+1) | Entfällt (`hostClass`) |
| P3-Probe (Formular in `.b3k_alert_content`) | Der Alert-Text geht nur flüchtig in `observeAlert`. Das Formular ist ein `outsideForms`-Eintrag ohne Wert |
| D-083 / spec:52 (`<script` im Export) | Entfällt für den Export, es gibt kein HTML mehr. Die alte Projektion und ihre Tests bleiben unverändert |

## 5 · Datenfluss

```
GET (Rundgang unverändert: Plan, ≤ 3 LV, 1 GP, 1 Nummerneingabe; Policy unverändert)
 → executeJavaScriptInIsolatedWorld(1001, structureScript(html))   inertes <template>, D-024
     createStructureCollector().collect(fragment)
       → { navigation: { studyPlan, links[], alertTexts[] },  ← flüchtig, nur für Rundgang/observeAlert
           structure: PageStructure }                          ← nur Enums/Bool/Count
 → main: navigation steuert runReadOnlyTour/probeSession/probeIdleSession, wird nie gespeichert
 → main: parseStructure(structure) → frische Kopie | Fehler → rejectedStructures++, page "unavailable"
 → report.structures
 → vor JEDEM saveJson (Zwischenstand und Export): parseExport(report) → Fehler → state("error"), nichts geschrieben
Netz: onBeforeRequest → hostClass + allowed → Zähler      Login: Frame-URL → hostClass-Folge
Alter Zwischenstand v1/v2 (mit HTML): wird nicht neu projiziert, sondern verworfen (F6)
```

- **Was bleibt im Code und wird nicht aufgerufen:**
  - `createInspector`/`inspectionScript`/`inspectionWithObservationsScript`, `begin/endProjectionExport`,
  - `anonymize`/`anonymizeHost`/`anonymizeLoginUrl`/`maskHostNumbers`,
  - `sanitizeStoredReport`.

  Ihre bestehenden Tests laufen weiter. `observeAlert`/`observeProbe` werden weiter genutzt (kein Masken-Code).
- **Beleg, dass der alte Pfad nicht aufgerufen wird (T7):**
  - (a) Statischer Test im Stil von engine-sperre: Im Importgraphen ab `exploration-electron.cts` und `exploration-tour.ts` darf aus `exploration-anonymizer` nur `observeAlert`/`observeProbe` importiert werden. Aus `exploration-dom`/`-projection` darf nur `structureScript` bzw. Typen importiert werden.
  - (b) Laufzeittest mit dem vorhandenen Electron-Doppel aus `exploration-export.test.ts`: Die Masken- und Anonymizer-Funktionen werden per `vi.mock` durch werfende Attrappen ersetzt. Login, Rundgang, Proben und Export laufen danach grün.
  - (c) Gegenprobe: Ein eingefügter `anonymize`-Aufruf macht (a) und (b) rot.
- **Leitplanken:** Der Collector liest nur. Er hat kein click/submit/fetch, damit greift der Statiktest D-061(d) weiter. Die Engine wird nicht geändert, L1–L6 bleiben unberührt. P-005: Der Collector ist selbstenthalten in `src/core/lpis`, der Validator liegt in `src/shared`.

## 6 · Testplan

| Nr | Test | Rot, wenn |
|---|---|---|
| T1 | **Schema-Test:** `toJsonSchema` hat auf jedem Objektknoten `additionalProperties:false`. Generierte Mutationen über **alle** Objektpfade: zusätzlicher Schlüssel, Marker-String in jedem Enum-Feld, Zahl außerhalb der Grenzen und nicht ganzzahlig, Array über der Grenze, `__proto__` per JSON.parse | Eine Mutation wird angenommen. Gegenprobe: Der Schlüssel-Check wird vorübergehend ausgebaut, dann wird T1 rot, danach zurückgesetzt |
| T2 | **Vokabeltest:** Jeder erzeugte Export wird rekursiv durchlaufen. Jeder Schlüssel ist ein Spec-Schlüssel, jeder String ein Spec-Enum-Wert, jede Zahl liegt in ihrem Bereich | ein fremder String oder eine fremde Zahl |
| T3 | **Nulltreffer-Probe:** alle Fixture-Rohwerte aus `tests/fixtures/lpis/synthetisch/*.html`, den Fake-Seiten (`fakelpis/pages.ts`, nur lesend), dem `hostile`-Block aus exploration-dom.spec sowie den Eingaben von PR-06/PR-07. Gesammelt werden jeder Textknoten, jeder Attributwert, jede Ziffernfolge ab 2 Stellen und jeder Tag- und Attributname. Gesucht wird im serialisierten Export | Treffer außerhalb der expliziten Vokabularliste. Die Ausnahmen (z. B. `submit`, `post`, `LVA`) werden gezählt ausgegeben |
| T4 | **PR-07-Regression:** die 7 P1-Proben, die P3-Probe, N1–N6 und B5 aus PR-06 als Eingaben. Erwartet: kein Treffer für `7 / 9`, `26 / 30`, `03.12.2026`, `16:30`, `7634`, `Abmelden`, `lv7634`, `73-461`. Dazu die erwarteten Enums (`cellLabel:"other"`, `counterFormat:false` bei Tab, `scripts:1`, `placement:"outside"`, `hostClass:"wu-other"`) | ein Treffer oder ein falsches Enum |
| T5 | **Nutzwert:** lv-offen, gebucht und gesperrt; Fake-Szenarien S23/S24/S31, meta refresh, BUSY, WLADD, unbekanntes Präfix (Deskriptor), Präfix mit Kleinbuchstaben, Unicode und Ziffern → Klassen | Ein Merkmal, das LB-28/die Engine braucht, fehlt |
| T6 | **Echter DOM:** `exploration-dom.spec.ts` führt `structureScript` in Chromium auf den Fixtures aus, mit der vorhandenen Instrumentierung (kein Klick, Submit, Netz, Navigation), und prüft T2+T5. Damit wird die Lücke „Handknoten statt Browser-Parser“ aus PR-06 geschlossen | Abweichung oder Aktion |
| T7 | Alter Pfad nicht aufgerufen, statisch und zur Laufzeit (§5) | Import oder Aufruf |
| T8 | **Sperrtest P4** (`engine-sperre.test.ts`) bleibt unverändert grün, die Gegenprobe bleibt rot. Bei F1 ist zusätzlich `element-facts.ts` erreichbar; es hat keinen clickScript-Export, der Test bleibt also gültig | Engine-Modul erreichbar |
| T9 | **Eigenschaftstest:** Der vorhandene Marker-Generator (2.200 Fälle) speist den Collector, Prüfung mit T2 und Markersuche | ein Marker oder ein fremder String |

Dazu: beide Typechecks, Vitest gesamt mit TCP, Playwright gesamt (exploration-dom und electron-smoke bleiben grün, electron-smoke prüft weiter den alten Pfad, siehe F5).

## 7 · Anleitung `docs/anleitungen/erkundung.md`

LB-DOC2 (9cd3622) wird vorher übernommen.
- **Schritt 2:** Die Namensvarianten entfallen (F3), weil der Export keinen Text mehr enthält.
- **Schritt 6** wird neu formuliert: „Der Bericht enthält keine Seiteninhalte, nur Strukturbefunde: Seitentyp, Zählungen, je Zeile Ja/Nein-Merkmale, Präfix- und Beschriftungsklasse, keine Hostnamen, nur Hostklassen. Er besteht nur aus Wörtern einer festen Liste und kleinen Zahlen.“ Der Satz zu `<lv1>` (D-068) und die Bitte „prüfe, dass personenbezogene Daten ersetzt sind“ entfallen (F8).
- **Zusatz Warteliste, Schritt 3** wird neu formuliert: In `structures[]` der LV-Seite nennt jede Zeile
  - `forms[].prefix.class` (`WLADD` direkt sichtbar, sonst `other` mit Deskriptor),
  - `submits[].tag/type/label` und `disabled`,
  - `capacity.waitlistCounter` als Hinweis auf eine aktive Warteliste.

  Nils notiert dazu nur, in welcher Zeile (von oben gezählt, `index`) die volle LV steht. Den Hinweis „Maske zeigt nur LVA/WLDEL/LVDEL“ ersetzt die neue Aussage.
- **3-Seiten-Grenze bleibt.** Ehrlicher Hinweis nach Prüfung von `exploration-tour.ts`: Erfasst werden die ersten drei LV-Links in der Reihenfolge des Studienplans. Ob die volle LV darunter ist, sieht Nils vorher im Plan. **Steuerbar ist das nicht.**
- Unverändert: nur ansehen, nie klicken (P-010).

## 8 · Aufwand und offene Fragen

**Aufwand (ein Strang, Opus):**

| Teil | Stunden |
|---|---|
| Spec, Validator, JSON-Schema | 1,5 |
| Collector inkl. Deskriptor und LV-Referenzen | 2,5 |
| Verdrahtung main/Rundgang/Zwischenstand/hostClass | 1,5 |
| Tests T1–T9 | 3 |
| Anleitung und Renderer | 0,5 |
| Prüfläufe | 1 |
| **Summe** | **≈ 10 h Arbeit, etwa 6–8 h Laufzeit** |

Minimalpfad bis zum Fenster am 05.12. 09:00: ohne F1 und mit T9 nur über den vorhandenen Generator, ≈ 7 h.

**Offene Fragen an den Orchestrator** (jeweils mit meiner Empfehlung):
- **F1:** `engine`-Sicht je Zeile (Urteil von `createElementJudge` als Enum) aufnehmen? Sie zeigt direkt, ob die Engine eine Live-Zeile als allowed/forbidden/ambiguous sieht, und ist der stärkste Beleg für den Live-Riegel. Der Import von element-facts (nur lesend) ist erlaubt, der Sperrtest bleibt gültig. **Empfehlung: ja**, wenn die Zeit reicht, sonst im Nachgang.
- **F2:** Der Collector bekommt eine neue Datei `src/core/lpis/exploration-structure.ts`. Das ist eine Erweiterung meines Dateibereichs, die der Taskmanager festlegt. Ersatz wäre `exploration-projection.ts`, das vermischt aber Alt und Neu. **Empfehlung: neue Datei.**
- **F3:** Das Namensfeld im Renderer entfernen? Das IPC-Kommando `login.names` bleibt kompatibel und wird ignoriert. Die Text-Schlüssel in `texte.ts` liegen außerhalb meines Bereichs und bleiben ungenutzt. **Empfehlung: entfernen.**
- **F4:** Ein Bit „voll“ (0 freie Plätze)? Es wäre aus einer Seitenzahl abgeleitet. **Empfehlung: nein** (D-093 streng); `waitlistCounter` und `index` reichen.
- **F5:** Der neue Pfad wird in echtem Chromium über exploration-dom.spec (T6) belegt. Soll `electron-smoke.spec.ts` (nicht mein Bereich, worker-2) zusätzlich `structureScript` prüfen, für die CI auf macOS und Windows vor dem Tag?
- **F6:** Alte Zwischenstände v1/v2 verwerfen statt umrechnen? **Empfehlung: ja**, nichts aus altem HTML gelangt in v3.
- **F7:** `probes` behalten als App-Messwerte? Vorschlag: Minuten ganzzahlig 0–720, Dauer in 100-ms-Schritten bis 120 000. **Empfehlung: ja**, das sind keine Seitenwerte.
- **F8:** Darf der Pflichtsatz aus D-068 („Platzhalter wie <lv1>“) in der Anleitung ersetzt werden? Der Export hat keine Platzhalter mehr.
