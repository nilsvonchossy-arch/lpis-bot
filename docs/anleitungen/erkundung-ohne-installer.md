# LPIS-Erkundung ohne Installer (Weg B, E-024)

Statt `Platzhirsch.exe` startest du das App-Bündel aus der CI mit dem offiziellen Electron-Binary. Du installierst dabei nichts und führst kein Skript aus. Alle Befehle tippst du selbst in PowerShell. Plane für die Vorbereitung etwa 10 Minuten ein.

## 1 · Electron 42.11.18 laden und prüfen

1. Öffne die Release-Seite `https://github.com/electron/electron/releases/tag/v42.11.18`. Lade von dort `electron-v42.11.18-win32-x64.zip` und `SHASUMS256.txt` in denselben Ordner, z. B. `C:\Platzhirsch-B`.
2. Prüfe die Prüfsumme in PowerShell in diesem Ordner:

   ```powershell
   cd C:\Platzhirsch-B
   $soll = (Select-String -Path SHASUMS256.txt -SimpleMatch 'electron-v42.11.18-win32-x64.zip').Line.Split(' ')[0]
   (Get-FileHash electron-v42.11.18-win32-x64.zip -Algorithm SHA256).Hash -eq $soll
   ```

   Die Ausgabe muss `True` sein. Bei `False` oder einer Fehlermeldung brichst du hier ab und meldest es.
3. Entpacke die ZIP-Datei nach `C:\Platzhirsch-B\electron`. Darin liegt dann `electron.exe`.

## 2 · App-Bündel aus der CI laden und prüfen

1. Öffne den CI-Lauf, den dir der Taskmanager nennt. Lade unter **Artifacts** die Datei `Platzhirsch-app-bundle` und entpacke sie nach `C:\Platzhirsch-B\app-bundle`. Darin liegen `package.json`, `SHA256SUMS.txt` und der Ordner `dist`.
2. Prüfe alle Dateien:

   ```powershell
   cd C:\Platzhirsch-B\app-bundle
   Get-Content SHA256SUMS.txt | ForEach-Object { $h, $p = $_ -split '  ', 2; if ((Get-FileHash $p -Algorithm SHA256).Hash -ne $h) { "FEHLER: $p" } }
   ```

   Ist alles in Ordnung, gibt der Befehl nichts aus. Erscheint eine Zeile `FEHLER: …`, brichst du ab und meldest es. Die Prüfung erkennt beschädigte oder unvollständige Downloads. Die Herkunft belegt der CI-Lauf selbst.

## 3 · Starten

```powershell
Remove-Item Env:PLATZHIRSCH_TESTNETZ -ErrorAction SilentlyContinue
& "C:\Platzhirsch-B\electron\electron.exe" "C:\Platzhirsch-B\app-bundle" --erkundung
```

Die erste Zeile stellt sicher, dass der Testschalter `PLATZHIRSCH_TESTNETZ` nicht gesetzt ist. Sonst sperrt die App jede Verbindung zu LPIS. Platzhirsch zeigt **LPIS-Erkundung** an. Blockiert Windows den Start, z. B. über Smart App Control, umgehe die Sperre nicht, sondern melde den genauen Text der Meldung.

Für den Neustart in Schritt 4 von `erkundung.md` nimmst du dieselben zwei Zeilen statt `Platzhirsch.exe`.

Zeigt das Anmeldefenster **Login angehalten**, oder hängt es ohne Meldung länger als 2 Minuten nach Microsofts „Angemeldet bleiben“, schließe es und speichere den Bericht. Das Feld `login.outcome` im Bericht zeigt dann, wo der Login hing (Erklärung in `erkundung.md`, Schritt 6).

## 4 · Weiter mit der Erkundung

Ab hier gilt [erkundung.md](erkundung.md) ab Schritt 2 (**Login öffnen und Rundgang starten**) unverändert: Rundgang, Neustart, 35-Minuten-Prüfung, Bericht speichern, kurz drüberschauen und in `evidence/` ablegen. Die Variante B nutzt denselben Datenordner wie die installierte App (`%APPDATA%\Platzhirsch`). Ein Hinweis auf einen verworfenen alten Zwischenstand ist deshalb möglich und gewollt.

## Anhang · macOS (Apple Silicon)

Gleicher Ablauf mit `electron-v42.11.18-darwin-arm64.zip`. Die Prüfsumme prüfst du mit `shasum -a 256 electron-v42.11.18-darwin-arm64.zip` und vergleichst sie mit der Zeile in `SHASUMS256.txt`. Das Bündel prüfst du in seinem Ordner mit `shasum -a 256 -c SHA256SUMS.txt`. Gestartet wird mit:

```sh
unset PLATZHIRSCH_TESTNETZ
<ordner>/Electron.app/Contents/MacOS/Electron <ordner>/app-bundle --erkundung
```

Lehnt macOS den Start ab (Gatekeeper), umgehe das nicht, sondern melde es.
