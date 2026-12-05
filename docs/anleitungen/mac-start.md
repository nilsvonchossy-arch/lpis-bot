# Platzhirsch auf dem Mac starten (DMG-Build)

Zweck (AC-25 T0-1, D-152): Wir wollen nur belegen, dass die App auf einem Mac startet und ihr Hauptfenster zeigt. Du brauchst kein LPIS-Konto, keinen Login und keine LPIS-Daten. Plane etwa 10 Minuten ein.

Kennzeichen: ✅ steht so im Repo · ⚠️ nicht im Repo belegt, hängt vom Mac oder von der macOS-Version ab.

## 1 · Vorher prüfen: Welcher Mac?

Öffne  → **Über diesen Mac**. Notiere die macOS-Version und den Chip.
- ✅ Es gibt nur einen Build für **Apple Silicon** (Chip „Apple M…“). `release.yml` baut für macOS nur `arm64`, `build/electron-builder.yml` ebenso.
- Steht dort „Intel“, gibt es keinen passenden Build. Starte dann nichts und melde „Intel-Mac, nicht getestet“.

## 2 · DMG holen und Prüfsumme prüfen

1. Den Link auf den Lauf bekommst du von Nils bzw. dem Taskmanager. ✅ Das DMG entsteht nur im Workflow **Installer** (`release.yml`), und der läuft nur, wenn ein Tag `v…` gepusht wird. Ein normaler CI-Lauf (`ci.yml`) baut kein DMG.
2. Öffne den Lauf und lade unter **Artifacts** das Paket `Platzhirsch-mac-arm64`. GitHub liefert es als ZIP. ✅ Darin liegen `Platzhirsch-<Version>-arm64.dmg` und `SHA256SUMS.txt`.
3. Entpacke das ZIP in einen eigenen Ordner. Öffne **Terminal**, wechsle in diesen Ordner (`cd ` tippen, den Ordner ins Fenster ziehen, Eingabetaste) und prüfe:

```sh
shasum -a 256 -c SHA256SUMS.txt
```

Erwartet wird eine Zeile, die auf `OK` endet. Steht dort `FAILED` oder fehlt die Datei, öffne das DMG nicht und melde es.

## 3 · Installieren und starten

1. Öffne das DMG per Doppelklick und ziehe **Platzhirsch** in den Ordner **Programme**. Wirf das DMG danach aus.
2. Starte Platzhirsch aus **Programme** per Doppelklick, ohne Zusatzangaben.
3. ✅ Der Build ist nicht von Apple beglaubigt: nur ad-hoc signiert (`identity: "-"`), ohne Notarisierung (`notarize: false`). ⚠️ Deshalb erwarten wir eine Warnung von macOS (Gatekeeper). Schreib ihren Wortlaut genau ab. Danach:
   - ⚠️ **macOS 15 (Sequoia) und neuer:** Schließe die Warnung mit **Fertig**. Öffne **Systemeinstellungen → Datenschutz & Sicherheit** und scrolle zu **Sicherheit**. Dort steht ein Hinweis zu „Platzhirsch“. Wähle **Trotzdem öffnen**, bestätige mit deinem Mac-Passwort bzw. Touch ID und starte die App noch einmal mit **Öffnen**.
   - ⚠️ **macOS 14 und älter:** Klicke mit der rechten Maustaste (oder Ctrl-Klick) auf Platzhirsch in **Programme** und wähle **Öffnen**. Bestätige im Dialog mit **Öffnen**. Klappt das nicht, nimm den Weg über die Systemeinstellungen wie oben.
   - Meldet macOS, die App sei „beschädigt“ und solle in den Papierkorb, oder fehlt **Trotzdem öffnen**: Hör hier auf und melde den Wortlaut.
4. Nicht verwenden: Befehle, die Gatekeeper abschalten (`spctl --master-disable`, `spctl --global-disable` o. ä.), und `xattr` zum Entfernen der Quarantäne. Wir wollen sehen, wie sich der Build für normale Nutzer verhält.

## 4 · Was du sehen sollst

✅ Ein Fenster mit dem Titel **Platzhirsch** und der Zeile **Hallo, Platzhirsch!**. Mehr zeigt der normale Start nicht, und es gibt dort nichts anzuklicken. Die App baut dabei keine Verbindung zu LPIS auf. Beende sie mit **⌘Q**. Das Fenster zu schließen reicht auf dem Mac nicht, die App läuft dann weiter.

## 5 · Notiz an Nils bzw. den Taskmanager

Schick keine Bildschirmfotos, auf denen Namen, E-Mails oder andere Fenster zu sehen sind.

```text
Datum (TT.MM.JJJJ):
macOS-Version:
Chip (Apple M… / Intel):
Prüfsumme OK (ja/nein/keine Datei):
Warnung beim ersten Start (Wortlaut oder „keine“):
Weg zum Öffnen (Trotzdem öffnen / Rechtsklick → Öffnen / keiner nötig / blockiert):
Start ok, Hauptfenster „Hallo, Platzhirsch!“ sichtbar (ja/nein):
```
