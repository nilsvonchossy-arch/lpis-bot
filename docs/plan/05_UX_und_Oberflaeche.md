# 05 – UX und Oberfläche

> Gestaltungsfreiheit für Fat Man – dieses Dokument gibt Haltung, Informationsarchitektur, Abläufe und Zustände vor, **nicht** das finale Aussehen. Prozess wie bei Fat Man üblich: **Entwurf (Klickdummy, hell + dunkel) → Sichtabnahme Nils → Bau → Bildschirmfotos → Sichtabnahme.** Design-Skills `impeccable` und `apple-design` nutzen (Entwurf, Kritik, Feinschliff, Bewegung).

## 1. Haltung

- **Gefühl:** ruhig, präzise, vertrauenswürdig – wie eine gute Stoppuhr oder ein Startblock. Der Nutzer ist vor einer Anmeldung nervös; die App strahlt Kontrolle aus.
- **Kein Hacker-Look, kein Neon, keine „Bot"-Ästhetik.** Klare Flächen, viel Luft, eine Akzentfarbe, Zustandsfarben sparsam.
- **Zahlen sind Helden:** Uhrzeiten, Countdown, Offset in tabellarischen Ziffern (`font-variant-numeric: tabular-nums`), gut lesbar aus 1 m Abstand.
- **Hell und dunkel gleichwertig.** Systemeinstellung folgen, umschaltbar.
- **Keine WU-Farben/Logos.** Eigenes schlichtes Icon (z. B. Hirschgeweih + Uhrzeiger, falls Name „Platzhirsch").
- **Zustand nie nur über Farbe** – immer Symbol + Wort.

## 2. Informationsarchitektur

```
┌───────────────┬───────────────────────────────────────────────────────────────┐
│  [Icon] Name  │  Statusleiste: ● Eingeloggt  ·  ⏱ Uhr ±12 ms (WU)  ·  MODUS     │
│               ├───────────────────────────────────────────────────────────────┤
│  Übersicht    │                                                               │
│  Studienplan  │                    Inhaltsbereich                             │
│  Aufträge     │                                                               │
│  Verlauf      │                                                               │
│  ─────────    │                                                               │
│  Einstellungen│                                                               │
│  Hilfe        │                                                               │
└───────────────┴───────────────────────────────────────────────────────────────┘
```
- **Statusleiste immer sichtbar:** Session (Eingeloggt / Login nötig / prüfe …), Uhr (Abweichung + Quelle, Klick → Details), Modus-Badge nur während eines Laufs (rot „ECHTES LPIS", gelb „PRÜFLAUF", blau „TROCKENLAUF").
- **Tray/Menüleiste:** Zustand, nächste Öffnung mit Countdown, „App öffnen", „Beenden" (mit Warnung, wenn scharf).

## 3. Kernabläufe

### 3.1 Erster Start (Onboarding, ≤ 5 min)
```
① Willkommen            ② Kurz & ehrlich                 ③ Bei der WU anmelden        ④ Studienplan
"Melde dich auf die      • Was die App tut / nicht tut    [Login-Fenster öffnen]        "Gefunden: BaWiRe-23,
 Sekunde genau an."      • Nicht von der WU, kein          Tipp: „Angemeldet bleiben"     42 Planpunkte"
[Los geht's]               Support/keine Nachmeldung        anhaken → kein Login vor      [Kurse auswählen →]
                           durch die WU bei Problemen       jeder Anmeldung
                         • Eigene Verantwortung
                         [✓] Verstanden  [Weiter]
```
- Schritt ② ist eine **echte Einwilligung** (Checkbox), gespeichert mit Datum/Version; bei wesentlicher Änderung erneut.
- Schritt ③: Login-Fenster (siehe 3.2). Nach Erfolg automatisch weiter.

### 3.2 Login-Fenster
```
┌─────────────────────────────────────────────────────────────────┐
│ 🔒 login.microsoftonline.com            Du loggst dich direkt   │
│                                          bei der WU ein. Die App │
│                                          sieht dein Passwort nie.│
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│                 (echte WU-/Microsoft-Seite)                     │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```
- Kopfleiste gehört der App (nicht fälschbar durch die Seite): echter Host + Schloss, erklärender Satz.
- Schließt sich selbst, sobald LPIS erreicht ist; Erfolgsmeldung im Hauptfenster.

### 3.3 Kurse finden (Studienplan-Browser)
```
Studium: [BaWiRe-23 ▾]   🔍 Suche "Kompetenz"          Stand: heute 13:02 [↻]
─────────────────────────────────────────────────────────────────────────────
▾ Common Body of Knowledge
  ▾ PI  Soziale Kompetenz                         Öffnung ab 28.01. 14:00   [+ Auftrag]
       1567  Langer · Wagner      12/50 frei   WL 0   Mo 10:00 …   gesperrt
       1568  Langer · Müllauer     0/50 frei   WL 14               voll
       1569  Huber                 50/50 frei  WL 0                gesperrt
  ▸ VUE Mathematik
```
- Ein Klick auf „+ Auftrag" öffnet den Editor mit dem Planpunkt vorbelegt.
- Planpunkte, für die schon ein Auftrag existiert, sind markiert.

### 3.4 Auftrag bearbeiten
```
PI Soziale Kompetenz                                        Öffnung: 28.01.2027 14:00:00 (aus LPIS) [ändern]
────────────────────────────────────────────────────────────────────────────────────────────
Wunschreihenfolge (ziehen zum Sortieren)
  ⠿ 1.  1569  Huber              50/50 frei
  ⠿ 2.  1567  Langer · Wagner    12/50 frei
  ⠿ 3.  1568  Langer · Müllauer   0/50 frei (voll)            [– entfernen]
  [+ Gruppe hinzufügen]

Wenn alle meine Gruppen voll sind:
  (•) Warteliste meiner 1. Wahl     ( ) Wartelisten aller Gruppen in Reihenfolge     ( ) Keine Warteliste
  [✓] Fixplatz in einer anderen Wunschgruppe ist mir lieber als ein Wartelistenplatz

So läuft es ab:  Um 14:00:00 lade ich die Seite neu und melde dich bei 1569 an. Ist 1569 voll,
                 nehme ich 1567, dann 1568. Ist alles voll, trage ich dich auf die Warteliste von 1569 ein.

                                                   [Prüflauf]   [Speichern]   [Scharf schalten ▶]
```
- **Klartext-Zusammenfassung** ist Pflicht (versteht jeder, deckt Fehler auf).
- Unter „Erweitert“: Feld **„Vorlauf (s)“** (LB-VORLAUF, D-348). Leer = Standard 2 s vor der Öffnung (als Platzhalter „2“ sichtbar), erlaubt bis 3 s; „−0,02“ = Ankunft 20 ms nach der Öffnung. Alle Aufträge einer Öffnung brauchen denselben Vorlauf.
- Validierungsfehler direkt am Feld („1568 gehört zu einem anderen Planpunkt").

### 3.5 Übersicht (Dashboard)
```
Nächste Öffnung
   ┌───────────────────────────────────────────────┐
   │   00 : 12 : 41 . 3                           │   Do 28.01. 14:00:00 (Wiener Zeit)
   │   2 Aufträge scharf                           │   Laptop: am Strom ✓  · Standby gesperrt ✓
   └───────────────────────────────────────────────┘   ⚠ LPIS nicht parallel am Handy öffnen

Aufträge
  ┌ PI Soziale Kompetenz ──────────────── ● SCHARF ┐  ┌ VUE Mathematik ─────────────── ● SCHARF ┐
  │ 1569 › 1567 › 1568 · WL: 1. Wahl               │  │ 2210 › 2211 · keine WL                  │
  │ Frischer Login um 13:50 · Prüfung ✓ 13:40      │  │ Frischer Login um 13:50 · Prüfung ✓     │
  └────────────────────────────────────────────────┘  └─────────────────────────────────────────┘
  [+ Neuer Auftrag]                                     Letzter Lauf: 14.01. – 1 Fixplatz, 1 Warteliste
```
Zustände der Karte: Entwurf · Bereit · **Scharf** · Vorbereitung · Läuft · **Fixplatz ✓** · **Warteliste (3/14)** · Fehlgeschlagen ✕ · Unklar ? · Braucht dich !

### 3.6 Während des Laufs (Live)
```
ECHTES LPIS                                             14:00:01.874
PI Soziale Kompetenz                                    ◐ läuft
  14:00:00.021  Seite neu geladen (Anfrage um 13:59:59.968 abgeschickt)
  14:00:01.802  Seite da – 1569: 31 frei, anmelden offen
  14:00:01.836  Klick auf „anmelden" bei 1569
  …
[Live-Ansicht ▸]   (zeigt die echte LPIS-Seite des Auftrags, Eingaben gesperrt)
```
- Protokoll in Alltagssprache, Zeiten in LPIS-Zeit, ms-genau.
- Keine hektischen Animationen; in den letzten 10 s ein ruhiger, deutlicher Countdown.

### 3.7 Ergebnis
```
✓ Fixplatz – PI Soziale Kompetenz, Gruppe 1569 (Huber)
  LPIS sagt: „Die Anmeldung zur Veranstaltung 1569 wurde durchgeführt."
  Zeitstrahl:  Öffnung ─┬─ +21 ms Anfrage da ── +1,78 s Seite ── +34 ms Klick ── +2,9 s bestätigt
  [In LPIS gegenprüfen ↗]  [Details]
```
Warteliste: Position „3 von 14" + freie Plätze der anderen Gruppen + Hinweis „Platz-Wächter starten?" (v1.1).
Fehlgeschlagen/Unklar: Grund in einem Satz + genau eine Handlung („Bitte jetzt in LPIS prüfen").

### 3.8 Alarm („Braucht dich")
Vollflächiger, nicht übersehbarer Hinweis + Ton + OS-Benachrichtigung + Fenster nach vorne + (v1.1) Handy-Push:
- „Bitte bei der WU einloggen – noch 28 Minuten bis zur Öffnung." [Login-Fenster öffnen]
- „Du wurdest ausgeloggt (LPIS woanders geöffnet?)." [Neu einloggen]
- „Die LPIS-Seite sieht anders aus als erwartet. Verlass dich heute nicht auf die App." [Details]
- „Laptop läuft auf Akku (18 %)." [Ok]

## 4. Fehlermeldungen (Muster: Was ist los · was tun)

| Lage | Text (Vorschlag) | Handlung |
|---|---|---|
| Gruppe nicht auf der Seite | „Gruppe 1570 steht nicht (mehr) in diesem Planpunkt." | Auftrag bearbeiten |
| Kein Button erkannt | „LPIS hat sein Seitenlayout geändert. Melde dich heute lieber von Hand an." | Update prüfen / Nils informieren |
| Keine Öffnungszeit | „LPIS zeigt keine Öffnungszeit. Bitte Zeit eintragen." | Zeit eingeben |
| Uhrabgleich gescheitert | „Ich konnte die Uhr nicht mit der WU abgleichen. Ich klicke sicherheitshalber etwas später." | Netzwerk prüfen |
| Öffnung nie erfolgt | „30 Sekunden nach der Öffnungszeit war noch alles gesperrt. Stimmt die Zeit?" | In LPIS prüfen |
| Aufgegeben | „Nach 2 Minuten kein Erfolg. Bitte in LPIS nachsehen." | LPIS öffnen |
| Bereits angemeldet | „Du bist hier schon angemeldet (1567). Ich ändere nichts." | – |

## 5. Benachrichtigungen & Töne

- Zwei klar verschiedene Töne: **Erfolg** (kurz, freundlich) und **Alarm** (deutlich, wiederholt bis bestätigt). Lautstärke + Test in Einstellungen.
- OS-Benachrichtigungen nur bei: Ergebnis, Alarm, Erinnerung „in 30 min geht's los – App läuft ✓".
- Handy-Push (v1.1): gleiche Anlässe, Text ohne Namen/Matrikelnummer.

## 6. Einstellungen (Gliederung)

Allgemein (Sprache, Thema, Autostart nein/ja) · Benachrichtigungen (Töne, OS, Handy-Push + Test) · WU-Konto (Status, „Von WU abmelden") · Erweitert (Sicherheitsmarge, Keepalive – mit Warnhinweis, Zurücksetzen) · Daten & Privatsphäre (Speicherort, „Alle Daten löschen", Diagnose-Export) · Über (Version, Updates, Lizenzen, Haftungsausschluss).

## 7. Barrierefreiheit & Qualität

- Tastatur komplett bedienbar, sichtbarer Fokus, sinnvolle Tab-Reihenfolge, Drag & Drop auch per Tastatur (↑/↓).
- Kontrast WCAG AA, Tippziele ≥ 44 px, Screenreader-Beschriftungen, Live-Regionen für Countdown-Meilensteine (nicht jede ms!).
- `prefers-reduced-motion` respektieren; Bewegungen weich und unterbrechbar.
- Leere Zustände mit Anleitung („Noch keine Aufträge – wähle Kurse im Studienplan"), Ladezustände als Skelett, Offline-Zustand.
- Alle Texte zentral in `renderer/texte.ts` (Deutsch; Englisch später als Umschalter).

## 8. Arbeitsweise für Fat Man

1. **Design-Tokens** (`renderer/theme.css`): Farben hell/dunkel, Abstände, Radien, Typo-Skala, Zustandsfarben – an einer Stelle.
2. **Schein-API** (`renderer/demo-bridge.ts`): Die UI läuft im normalen Browser (Vite) mit Demo-Daten für jeden Zustand (Idle, Scharf, Läuft, Fixplatz, Warteliste, Alarm, Prüflauf-Bericht) → Fotos und UI-Tests in der Sandbox ohne Electron.
3. **Entwurf** zuerst: Onboarding, Übersicht (scharf + Ergebnis), Auftrag bearbeiten, Studienplan – je hell/dunkel als Bilder oder Klickdummy → **Sichtabnahme Nils**.
4. **Bau** in Etappen, jede mit Fotos (Fenstergrößen 1280×800 und 1024×700; hell/dunkel) und grünen UI-Tests.
5. Kritik-Runde mit `impeccable` vor jeder Sichtabnahme (Hierarchie, Abstände, Kontrast, Text).
