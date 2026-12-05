# 09 – Recht, Risiko und Fairness

> Einordnung auf Basis öffentlicher Quellen (Stand 12/2026), **keine Rechtsberatung**. Hauptquelle: die ausführliche Recherche im Repo `LeonBinder/kursfix` (`reports/LPIS Automatisierung Sperrrisiko WU.md`, Nov. 2026) plus eigene Prüfung der WU-Seiten.

## 1. Was die WU sagt

- **LPIS-Seite (DE/EN):** „Bitte verwendet ausschließlich LPIS für eure Anmeldungen." Bei WU-fremder Software keine Erfolgsgarantie; **„Kein Support und keine Nachmeldung bei Problemen durch fremde Tools!"**
- **IT-ServiceGuide:** Nutzung des WU-Accounts unterliegt den Richtlinien von IT-SERVICES; „Unzulässige Verwendung führt zum Entzug der Benutzungsberechtigung" (Zitat aus Sekundärquelle, nicht neu am Dokument verifiziert).
- **Ein ausdrückliches Verbot von Bots/Skripten für LPIS wurde in keinem öffentlichen WU-Dokument gefunden.** Interne Regelwerke (Intranet) sind nicht öffentlich einsehbar.
- **Kein dokumentierter Sanktionsfall** in acht Jahren öffentlicher LPIS-Bots (seit 2018) und mehreren kommerziellen Anbietern. Das ist ein Negativbefund, **kein Beleg für Sicherheit** – interne Maßnahmen werden üblicherweise nicht veröffentlicht.
- Unter Studierenden gelten Bots als Fairnessproblem (StudyCheck-Bericht Jan. 2026: „anmelde Bots im Umlauf") → Beschwerden an WU/ÖH werden wahrscheinlicher, je verbreiteter Bots sind.

## 2. Risikoeinschätzung

| Frage | Einschätzung |
|---|---|
| Account-Maßnahme durch die WU | real, aber nach Quellenlage **niedrig und nicht bezifferbar**; steigt mit Anfragefrequenz, Auffälligkeit und Verbreitung |
| Stornierung einer per Tool erlangten Anmeldung | keine Regel und kein Fall gefunden; denkbar |
| Strafrecht (§ 118a StGB u. a.) | bei „Reload + echter Klick" (Variante A) sehr gering: Zugang über den vorgesehenen Login, nichts wird „überwunden", Geschwindigkeit ist kein Tatbestandsmerkmal |
| „Direktschuss" (gesperrte/vorab geladene Formulare absenden) | deutlich schlechter: ließe sich als Umgehung der Öffnungssteuerung darstellen, Serverreaktion unbekannt → **ausgeschlossen** (L1) |
| Folge bei Fehlern der App | WU hilft nicht („keine Nachmeldung") → Ehrlichkeit und Prüflauf sind Pflicht |

**Fazit:** Wer automatisiert, verlässt sich auf Duldung, nicht auf Erlaubnis. Je näher die App an einem einzelnen menschlichen Klick bleibt, desto kleiner die Angriffsfläche. Verbindliche Klarheit gäbe nur eine schriftliche Auskunft der WU (IT-SERVICES bzw. studienrecht@wu.ac.at; anonym über die ÖH-Beratung möglich) – ob Nils fragt, ist seine Entscheidung.

## 3. Gestaltungsregeln, die das Risiko senken (verbindlich)

1. **Echter Klick, echte Seite** (L1) – keine selbst gebauten Requests, kein Direktschuss.
2. **Sanft** (L3) – eine Session, ein Request je Versuch, kurze Burst-Phase, Backoff, harte Obergrenzen; Platz-Wächter ≥ 30 s Intervall.
3. **Kein Umgehen von Sicherheit** – 2FA macht der Nutzer; kein CAPTCHA-Lösen; keine Tarnung (kein Fingerprint-Spoofing, kein „Stealth"); nur der User-Agent wird auf den echten Chrome-UA der eingebauten Engine gekürzt.
4. **Nie abmelden/austragen** (L2).
5. **Einwilligung** im Onboarding mit klarer Risikoaufklärung; gespeichert mit Datum/Version.
6. **Kleiner Kreis** – nur Freunde, kein Marketing, kein Verkauf, keine öffentliche Download-Seite mit Suchmaschinen-Sichtbarkeit.
7. **Kein WU-Branding** – keine Logos/Farben, „WU" nicht im Produktnamen; beschreibend „für LPIS der WU Wien" ist ok, mit Hinweis „nicht mit der WU verbunden".

## 4. Datenschutz

- **Architektur = Datenschutz:** Alles läuft lokal. Nils betreibt keinen Server und verarbeitet keine Daten seiner Freunde. Die App spricht nur mit WU/Microsoft (wie ein Browser), Zeitservern und dem Release-Kanal (GitHub sieht dabei IP-Adressen – wie bei jedem Download).
- **Keine Telemetrie**, keine Analytics, keine Absturzberichte nach außen.
- **Diagnose-Export** nur auf Knopfdruck, lokal gespeichert, **anonymisiert**; Weitergabe an Nils ist freiwillig. Nils nutzt Exporte nur zur Fehlerbehebung und löscht sie danach; ins Repo gelangen nur synthetische Fixtures; echte Seiteninhalte nie.
- **Handy-Push (v1.1):** ntfy mit zufälligem, langem Topic (nicht erratbar), Nachrichten ohne Namen/Matrikelnummer; Hinweis, dass der ntfy-Dienst die Nachricht transportiert. Alternativ eigener Telegram-Bot des Nutzers.

### Textvorlage „Datenschutz" (in der App)
> Diese App läuft vollständig auf deinem Gerät. Dein WU-Passwort gibst du nur auf der echten Login-Seite der WU bzw. von Microsoft ein – die App liest es nicht aus und speichert es nicht. Gespeichert werden lokal: deine Einstellungen, deine Anmeldeaufträge, Protokolle deiner Läufe und die Anmelde-Cookies der WU (verschlüsselt durch dein Betriebssystem). Es werden keine Daten an den Entwickler oder Dritte gesendet. Verbindungen gehen nur zu Servern der WU und von Microsoft (Login), zu Zeitservern und zur Update-Quelle. „Alle Daten löschen" entfernt alles inklusive WU-Anmeldung.

## 5. Haftung und Lizenz

- Kostenlos, privat, „wie besehen", ohne Gewähr. Kein Erfolgsversprechen – nirgends in App, Anleitung oder Nachrichten.
- Repo privat: „Alle Rechte vorbehalten". Übernommener MIT-Code nur mit Lizenzhinweis; kein Code aus Projekten ohne Lizenz oder mit GPL (siehe `07_…` §9).

### Textvorlage „Einwilligung" (Onboarding, Checkbox)
> **Bevor du startest**
> • Diese App ist ein privates Projekt und **nicht von der WU Wien**.
> • Die WU empfiehlt, nur LPIS selbst zu verwenden. Bei Problemen durch fremde Programme gibt es von der WU **keinen Support und keine Nachmeldung**.
> • Die WU behält sich vor, unzulässige Nutzung ihres Accounts zu ahnden. Ob sie automatisierte Anmeldungen so einstuft, ist nicht öffentlich geregelt. Die Nutzung erfolgt **auf eigene Verantwortung**.
> • Die App klickt nur, was du auch selbst klicken könntest – nur schneller. Ein Platz ist **nie garantiert**.
> ☐ Verstanden – ich nutze die App auf eigene Verantwortung.

### Textvorlage „Über / Haftungsausschluss"
> Privates, nicht-kommerzielles Projekt. Nicht mit der Wirtschaftsuniversität Wien verbunden. Bereitstellung ohne Gewähr; keine Haftung für nicht erfolgte Anmeldungen oder Folgen der Nutzung. Prüfe Ergebnisse immer in LPIS.

## 6. Fairness – bewusst gestalten

Ein Bot verschiebt Chancen zugunsten derer, die ihn haben. Das lässt sich nicht wegdiskutieren, aber verantwortungsvoll begrenzen:
- **Kein Horten:** ein Auftrag pro Planpunkt; keine Mehrfach-Accounts im Standard; Platz-Wächter zielt nur auf *bessere* Gruppen.
- **Plätze zurückgeben:** Nach erfolgreichem Lauf sanfter Hinweis „Brauchst du alle Plätze? Melde dich in LPIS ab, damit andere nachrücken" (die WU bittet ausdrücklich um frühzeitige Abmeldung). Die App meldet nie selbst ab.
- **Sanft zu LPIS:** keine Last-Spitzen, die anderen (auch manuellen) Nutzern die Seite verlangsamen.
- **Kleiner Kreis:** kein öffentliches Angebot.
