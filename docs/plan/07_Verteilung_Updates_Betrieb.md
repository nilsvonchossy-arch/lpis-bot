# 07 – Verteilung, Updates und Betrieb

> Vorgaben von Nils (03.12.2026): **nur Freundeskreis**, aber **privates GitHub-Repo** (zum Herzeigen bei Bewerbungsgesprächen), Geräte **Windows + Mac (Apple Silicon)**, **kein Budget für Code-Signing** (unsigniert).

## 1. Überblick

```
 Fat-Man-Team (Ubuntu)                GitHub (privat)                         Freunde
 ~/projekte/lpis-bot  ──push (Nils' Ja)──► nilsvonchossy-arch/lpis-bot
                                          │  Actions: ci.yml (jeder Push)
                                          │  Tag vX.Y.Z → release.yml
                                          │    ├─ windows-latest → Setup.exe (NSIS, x64)
                                          │    └─ macos-latest   → .dmg (arm64)
                                          ▼
                                   Release-Kanal (siehe §2) ──Download-Link──►  Installer
                                          ▲                                       │
                                          └──── Update-Prüfung / notice.json ◄────┘ (App)
```

## 2. Release-Kanal – Entscheidung für Nils (Stufe 3, Veröffentlichung)

Ein privates Repo kann seine Releases nicht ohne Token ausliefern, und ein Token gehört nie in die App. Darum braucht es einen getrennten Auslieferungsweg:

| Variante | So geht's | Updates | Privatheit | Aufwand |
|---|---|---|---|---|
| **A – Releases-Repo** (Empfehlung) | zweites GitHub-Repo **nur mit Installern** (kein Code), neutraler Name, wird nirgends verlinkt; `release.yml` lädt dorthin hoch (Actions-Secret mit Token, legt Nils an) | **Windows: echtes Auto-Update** (electron-updater); Mac: Hinweis + Download-Link | technisch öffentlich (wer den Link kennt), Code bleibt privat | gering |
| B – Geteilter Ordner | Nils lädt Installer in einen OneDrive-Ordner und teilt den Link in der Freundesgruppe; App prüft eine kleine `update.json` an fester Adresse | nur Hinweis + manueller Download (alle Systeme) | am privatesten | mittel (jedes Release händisch) |
| C – Eigener Speicher | statischer Speicher (z. B. Cloudflare R2/Pages) mit `latest.yml`, electron-updater „generic" | wie A | wie A | höher (Konto, Einrichtung) |

**Empfehlung A**, weil LPIS-Änderungen schnelle Updates erfordern und Windows-Freunde dann nichts tun müssen. Die Installer enthalten keine Geheimnisse; „nur Freundeskreis" wird über die Weitergabe des Links gesteuert.

## 3. Unsigniert – was das bedeutet (und wie man es Freunden erklärt)

### 3.1 Windows
- Beim Download warnt ggf. der Browser („wird selten heruntergeladen") → „Beibehalten".
- Beim Start: **„Der Computer wurde durch Windows geschützt"** → „Weitere Informationen" → „Trotzdem ausführen".
- Installer: **NSIS pro Benutzer** (kein Admin nötig), Startmenü-Eintrag, Deinstallation über Windows-Einstellungen.
- Auto-Update funktioniert auch unsigniert (electron-updater prüft sha512).
- Gegen Antivirus-Fehlalarme: SHA-256-Prüfsumme veröffentlichen; keine exotischen Packer.
- T0-1 bei Nils: Start über Weg B (offizielles Electron + CI-Bündel, D-126, D-152), ohne Smart App Control abzuschalten (`docs/anleitungen/erkundung-ohne-installer.md`). Die Installer-Ziele für Freunde bleiben unverändert.

### 3.2 macOS (Apple Silicon)
- Apple-Silicon-Apps müssen mindestens **ad-hoc signiert** sein (electron-builder ohne Zertifikat → ad-hoc). → **In T0-1 prüfen**, dass die App bei einem Freund startet (Anleitung `docs/anleitungen/mac-start.md`, D-152).
- Beim ersten Öffnen blockiert Gatekeeper. Ab macOS 15 reicht Rechtsklick → „Öffnen" nicht mehr: **Systemeinstellungen → Datenschutz & Sicherheit → „Dennoch öffnen"** → bestätigen.
- Falls macOS „App ist beschädigt" meldet: einmalig im Terminal `xattr -dr com.apple.quarantine "/Applications/<App>.app"` (Anleitung mit Bild, Befehl zum Kopieren).
- **Kein Auto-Update am Mac** (Squirrel.Mac verlangt eine echte Signatur) → App zeigt „Neue Version x.y" mit Download-Knopf; Neuinstallation behält alle Daten (liegen im Benutzerordner).
- DMG mit „In Programme ziehen"-Hintergrund.

### 3.3 Später aufrüsten (optional)
Apple Developer Program (~99 $/Jahr) → Notarisierung, keine Gatekeeper-Warnung, Auto-Update am Mac. Windows-Signatur (Cloud-Signing-Dienst oder OV-Zertifikat) → weniger SmartScreen. Beides ist reine Konfiguration in `electron-builder.yml` + CI-Secrets; die Architektur muss dafür nicht geändert werden.

## 4. Build & Release

### 4.1 electron-builder (Eckpunkte)
- `appId`: neutral, **ohne** „wu" (z. B. `app.platzhirsch.desktop`), `productName` = finaler Name.
- Windows: `nsis` (x64; ARM64 optional), `perMachine: false`, `oneClick: false` mit Ordnerwahl oder `oneClick: true` – Teamentscheidung (Stufe 1).
- macOS: `dmg` + `zip` (arm64), Kategorie Utilities, ad-hoc.
- `asar: true`, `electronFuses` gemäß `03_…` §6, Artefaktnamen mit Version.
- `publish`: Releases-Repo (Variante A) bzw. `generic`.
- Drittanbieter-Lizenzen: Electron/Chromium-Lizenzen liegen bei; zusätzlich beim Build eine Lizenzliste der npm-Abhängigkeiten erzeugen (kleines eigenes Skript, kein Paket) → „Über → Lizenzen".

### 4.2 Ablauf eines Releases
1. Team: Version erhöhen (SemVer), `CHANGELOG.md`, alle Tests grün, Trockenlauf grün.
2. **Nils gibt Push + Tag frei** (`vX.Y.Z` bzw. `vX.Y.Z-beta.N`).
3. `release.yml` baut Installer, Prüfsummen, **Entwurf** im Releases-Repo.
4. Nils installiert den Windows-Build (Rauchtest: Start, Trockenlauf, Prüflauf), optional ein Mac-Freund.
5. Nils veröffentlicht den Entwurf → Windows-Apps aktualisieren sich, Mac-Apps zeigen Hinweis.

### 4.3 Kanäle
- **beta** (Nils + 1–2 Testfreunde, Versionen `-beta.N`) und **stabil** (alle). Umschalter in den Einstellungen (versteckt unter „Erweitert").
- Vor Anmeldesaisonen nur noch Fehlerbehebungen auf stabil.

## 5. Hinweisdatei (`notice.json`) – „Notbremse" ohne Fremdcode

Liegt im Releases-Repo (bzw. an fester Adresse). Die App liest sie beim Start, alle 6 h und **vor dem Scharfschalten**:
```json
{
  "minVersion": "1.2.0",
  "message": "LPIS hat die Anmeldeseite geändert. Bitte auf 1.2.1 aktualisieren.",
  "severity": "block",
  "until": "2027-02-15T00:00:00+01:00"
}
```
- `severity`: `info` (Banner), `warn` (Banner + Hinweis beim Scharfschalten), `block` (Scharfschalten gesperrt für Versionen < `minVersion`).
- **Nur Daten, nie Code oder Selektoren.** Nicht erreichbar → still ignorieren (App funktioniert offline weiter).

## 6. Freunde-Paket (Onboarding außerhalb der App)

- **Download-Seite** (README des Releases-Repos oder kleine statische Seite): zwei große Knöpfe Windows/Mac, Prüfsummen, Systemanforderungen (Windows 10/11 x64, macOS 13+ Apple Silicon – im Spike prüfen).
- **Anleitung mit Bildern** (eine Seite je System): Download → Warnung umgehen → erster Start → WU-Login → Kurs auswählen → Prüflauf → scharf schalten.
- **Checkliste „Vor jeder Anmeldung"**: App aktuell · Prüflauf ✓ · Laptop am Strom, nicht zuklappen · LPIS nirgends sonst offen · Handy-Push getestet.
- **Kommunikation**: eine WhatsApp-/Signal-Gruppe für Ankündigungen („Update 1.2.1 – bitte installieren") und Hilfe.

## 7. Support-Ablauf

```
Freund: „Hat nicht geklappt"  →  App: Hilfe → „Diagnose exportieren" (anonymisiert, lokal)
  →  Datei an Nils  →  Nils legt sie dem Fat-Man-Team vor (als Fixture/Fehlerauftrag)
  →  Team reproduziert im Fake-LPIS, behebt, Test dazu  →  Release (beta → stabil)
```
Vorlage für Fehlermeldungen im Repo (`.github/ISSUE_TEMPLATE` bzw. `docs/fehlerbericht.md`): Version, System, Was erwartet/passiert, Diagnose-Datei, Zeitpunkt (Wiener Zeit).

## 8. Saisonbetrieb (wiederkehrend)

| Wann | Was |
|---|---|
| 1–2 Wochen vor einer Anmeldesaison (Ende Jan./Feb., Ende Aug./Sep., Prüfungsfenster) | Nils: Prüflauf gegen echtes LPIS mit aktueller Version. Bricht etwas → `notice.json` auf `warn/block`, Fehlerbehebung, Release. |
| Am Anmeldetag | Nils nutzt die App zuerst/zeitgleich; Auffälligkeiten sofort in die Gruppe. |
| Danach | Timelines (mit Einverständnis) sammeln → Sicherheitsmarge/Retry-Werte nachjustieren; Lehren als Regelkandidaten (Fat Man) festhalten. |

## 9. Portfolio-Tauglichkeit (privates Repo zum Herzeigen)

- **README** als Fallstudie: Problem, Lösung, Architekturbild, die drei harten Probleme (Millisekunden-Timing mit Uhrabgleich, SSO mit 2FA ohne Passwortzugriff, Testbarkeit ohne Zugriff auf das Zielsystem → Fake-LPIS), Teststrategie, Screenshots/GIF **nur mit Demo-Daten**.
- `docs/adr/` mit den wichtigsten Entscheidungen (Electron statt Tauri/Python, echter Klick statt Requests, lokal statt Cloud, unsigniert + Releases-Repo).
- CI-Badge, Testzahlen, saubere Commit-Historie, Changelog.
- Hinweis zur Entstehung (mit KI-Agenten-Team „Fat Man" gebaut) – für Bewerbungen ein Pluspunkt, wenn ehrlich dargestellt.
- Zeigen: Interviewer temporär als Leser einladen oder Bildschirm teilen. Später optional eine öffentliche Fallstudie ohne den Anmeldekern.
- **Lizenz:** privat „Alle Rechte vorbehalten". Falls Code aus MIT-Projekten übernommen wird (hofstaetter, blueqwertz, PreyMa): Lizenzhinweis beilegen. Aus kursfix/discreteagent (ohne Lizenz) und MoritzRenkin (GPLv3) **keinen Code** übernehmen – nur Ideen.
