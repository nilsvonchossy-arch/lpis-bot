# LPIS-Erkundung ohne Installer (Weg B, E-024)

Statt `Platzhirsch.exe` startest du das App-Bündel aus der CI mit dem offiziellen Electron-Binary. Du installierst dabei nichts und führst kein Skript aus. Alle Befehle tippst du selbst in PowerShell. Plane für die Vorbereitung etwa 10 Minuten ein.

**Gut zu wissen (E-032):** Weg B schützt weniger als der spätere Installer.
- Das offizielle `electron.exe` hat keine Fuses. Fuses sind Schalter im Programm, die z. B. Debug-Zugänge abschalten. Der Installer setzt sie, Weg B kann das nicht, ohne die Signatur zu brechen.
- Deine Anmelde-Cookies liegen unverschlüsselt im App-Profil (`%APPDATA%\Platzhirsch`). Ein Schadprogramm mit deinen Rechten könnte sie lesen. Das gilt genauso für dein normales Browserprofil.
- Das Profil bleibt beim Beenden erhalten. So musst du dich nicht jedes Mal mit 2FA anmelden.
- Die volle Härtung kommt erst mit einem signierten Installer.

## 1 · Electron 42.11.18 laden und prüfen

1. Öffne die Release-Seite `https://github.com/electron/electron/releases/tag/v42.11.18`. Lade von dort `electron-v42.11.18-win32-x64.zip` und `SHASUMS256.txt` in denselben Ordner, z. B. `C:\Platzhirsch-B`.
2. Prüfe die Prüfsumme in PowerShell in diesem Ordner. Kopiere den ganzen Block, füge ihn ein und drücke die Eingabetaste:

   ```powershell
   cd C:\Platzhirsch-B
   & {
     $ErrorActionPreference = 'Stop'
     try {
       $zip = 'electron-v42.11.18-win32-x64.zip'
       $treffer = @(Get-Content -LiteralPath 'SHASUMS256.txt' | Where-Object { $_ -match '^[0-9a-f]{64} [ *]?electron-v42\.11\.18-win32-x64\.zip$' })
       if ($treffer.Count -ne 1) { throw "SHASUMS256.txt enthält $($treffer.Count) passende Zeilen statt genau einer" }
       $soll = $treffer[0].Substring(0, 64)
       if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $soll) { throw "Prüfsumme von $zip stimmt nicht" }
       "OK: $zip geprüft"
     } catch { "FEHLER: $($_.Exception.Message)" }
   }
   ```

   Am Ende steht genau eine Zeile. Nur bei `OK: …` geht es weiter. Bei `FEHLER: …` brichst du hier ab und meldest die Zeile.
3. Entpacke die ZIP-Datei nach `C:\Platzhirsch-B\electron`. Darin liegt dann `electron.exe`.

## 2 · App-Bündel aus der CI laden und prüfen

1. Öffne den CI-Lauf, den dir der Taskmanager nennt. Lade unter **Artifacts** die Datei `Platzhirsch-app-bundle` und entpacke sie nach `C:\Platzhirsch-B\app-bundle`. Darin liegen `package.json`, `SHA256SUMS.txt` und der Ordner `dist`.
2. Prüfe alle Dateien. Kopiere den ganzen Block, füge ihn ein und drücke die Eingabetaste:

   ```powershell
   cd C:\Platzhirsch-B\app-bundle
   & {
     $ErrorActionPreference = 'Stop'
     try {
       $zeilen = @(Get-Content -LiteralPath 'SHA256SUMS.txt')
       if ($zeilen.Count -eq 0) { throw 'SHA256SUMS.txt ist leer' }
       $liste = @{}
       foreach ($zeile in $zeilen) {
         if ($zeile -notmatch '^([0-9a-f]{64})  ([A-Za-z0-9_][A-Za-z0-9._/-]*)$') { throw "ungültige Zeile in SHA256SUMS.txt: $zeile" }
         $hash = $Matches[1]; $pfad = $Matches[2]
         if ($pfad -match '(^|/)\.{1,2}(/|$)|//') { throw "ungültiger Pfad in SHA256SUMS.txt: $pfad" }
         if ($liste.ContainsKey($pfad)) { throw "doppelter Eintrag: $pfad" }
         $liste[$pfad] = $hash
       }
       $basis = (Get-Location).ProviderPath
       $dateien = @(Get-ChildItem -LiteralPath $basis -Recurse -File -Force |
         ForEach-Object { $_.FullName.Substring($basis.Length + 1).Replace('\', '/') } | Where-Object { $_ -ne 'SHA256SUMS.txt' })
       foreach ($datei in $dateien) { if (-not $liste.ContainsKey($datei)) { throw "zusätzliche Datei: $datei" } }
       foreach ($pfad in $liste.Keys) {
         $voll = Join-Path -Path $basis -ChildPath $pfad
         if (-not (Test-Path -LiteralPath $voll -PathType Leaf)) { throw "fehlende Datei: $pfad" }
         if ((Get-FileHash -LiteralPath $voll -Algorithm SHA256).Hash -ne $liste[$pfad]) { throw "Prüfsumme falsch: $pfad" }
       }
       "OK: $($liste.Count) Dateien geprüft"
     } catch { "FEHLER: $($_.Exception.Message)" }
   }
   ```

   Am Ende steht genau eine Zeile. Erwartet ist `OK: 36 Dateien geprüft` (die Zahl nennt dir der Taskmanager mit dem CI-Lauf). Bei `FEHLER: …` brichst du ab und meldest die Zeile. Die Prüfung erkennt leere oder ungültige Listen, fehlende, zusätzliche und veränderte Dateien. Die Herkunft belegt der CI-Lauf selbst.

## 3 · Starten

```powershell
Remove-Item Env:PLATZHIRSCH_TESTNETZ -ErrorAction SilentlyContinue
& "C:\Platzhirsch-B\electron\electron.exe" "C:\Platzhirsch-B\app-bundle" --erkundung
```

Die erste Zeile stellt sicher, dass der Testschalter `PLATZHIRSCH_TESTNETZ` nicht gesetzt ist. Sonst sperrt die App jede Verbindung zu LPIS. Platzhirsch zeigt **LPIS-Erkundung** an.

**Prüfpunkt Testschalter:** Steht in der Titelleiste von Platzhirsch oder des Anmeldefensters **TESTNETZ AKTIV**, schließe Platzhirsch vollständig, führe beide Zeilen oben noch einmal in derselben PowerShell aus und prüfe die Titelleiste erneut. Erscheint der Hinweis weiter, brich ab und melde es. Blockiert Windows den Start, z. B. über Smart App Control, umgehe die Sperre nicht, sondern melde den genauen Text der Meldung.

Für den Neustart in Schritt 4 von `erkundung.md` nimmst du dieselben zwei Zeilen statt `Platzhirsch.exe`.

Zeigt das Anmeldefenster **Login angehalten**, oder hängt es ohne Meldung länger als 2 Minuten nach Microsofts „Angemeldet bleiben“, schließe es und speichere den Bericht. Das Feld `login.outcome` im Bericht zeigt dann, wo der Login hing (Erklärung in `erkundung.md`, Schritt 6).

## 4 · Weiter mit der Erkundung

Ab hier gilt [erkundung.md](erkundung.md) ab Schritt 2 (**Login öffnen und Rundgang starten**) unverändert: Rundgang, Neustart, 35-Minuten-Prüfung, Bericht speichern, kurz drüberschauen und in `evidence/` ablegen. Die Variante B nutzt denselben Datenordner wie die installierte App (`%APPDATA%\Platzhirsch`). Ein Hinweis auf einen verworfenen alten Zwischenstand ist deshalb möglich und gewollt.

**Runde 3 (LB-ERK3):** Der Ablauf ist derselbe wie in Runde 2; die App lässt jetzt zusätzlich die Rückleitung des WU-Logins auf eine LPIS-Adresse unter `/kdcs/` zu, aber nur direkt nach dem WU-Login und höchstens zweimal. Endet der Login wieder mit `blocked-redirect`, stehen die Antworten für Runde 4 im Bericht unter `blocked` in den Feldern `kdcsShape` (Form der Adresse), `source` (wer gesperrt hat) und `method`. Neu sind außerdem die Ergebnisse `oidc-error` (der WU-Login meldet einen Fehler) und `session-root-failed` (Login gelungen, aber die Startseite ließ sich nicht lesen); in beiden Fällen Fenster schließen und den Bericht speichern.

**Runde 4 (LB-ERK4):** Der Ablauf bleibt gleich; die App folgt jetzt zusätzlich genau einer Weiterleitung von LPIS selbst direkt nach der Rückleitung, nur innerhalb derselben Sitzung und ohne Abmelde- oder Löschwörter in der Adresse, und `login.landing` zeigt `post-return`, wenn der Login so endete. Endet es wieder mit `blocked-redirect`, sind `sameSession`, `queryKeyShape`, `queryForbidden` und `blockedDropped` im Bericht die Antwort für die nächste Runde.

## Anhang · macOS (Apple Silicon)

Gleicher Ablauf mit `electron-v42.11.18-darwin-arm64.zip`. Die Prüfsumme prüfst du mit `shasum -a 256 electron-v42.11.18-darwin-arm64.zip` und vergleichst sie mit der Zeile in `SHASUMS256.txt`. Das Bündel prüfst du in seinem Ordner mit `shasum -a 256 -c SHA256SUMS.txt`. Gestartet wird mit:

```sh
unset PLATZHIRSCH_TESTNETZ
<ordner>/Electron.app/Contents/MacOS/Electron <ordner>/app-bundle --erkundung
```

Lehnt macOS den Start ab (Gatekeeper), umgehe das nicht, sondern melde es.

## Hinweis für den ersten echten Lauf (D-296)

Die Anmeldung im Erkundungsfenster gilt nur für die Erkundung. Die App kann sie nicht nutzen. Für den Beobachtungslauf meldest du dich in der App über „Login-Fenster öffnen“ an. Den Ablauf beschreibt `beobachtung-s03.md`, Abschnitt „Ablauf des Beobachtungslaufs“.
