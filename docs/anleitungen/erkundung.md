# LPIS-Erkundung auf Windows

Führe die Erkundung nach Freigabe E-004 auf deinem Windows-Rechner durch. Plane etwa 40 Minuten ein. Halte LPIS während der Prüfung auf diesem Rechner in Platzhirsch geöffnet und schließe andere LPIS-Fenster und Sitzungen auf weiteren Geräten.

1. Öffne PowerShell. Tippe `& `, ziehe die installierte Datei `Platzhirsch.exe` in das Fenster, ergänze dahinter ` --erkundung` und drücke die Eingabetaste. Platzhirsch zeigt **LPIS-Erkundung** an.
2. Trage bei Bedarf sichtbare Namensvarianten zur Anonymisierung ein, eine Variante pro Zeile. Wähle **Login öffnen und Rundgang starten**. Prüfe den Host und das Schloss in der Titelleiste. Melde dich im Login-Fenster selbst bei der WU an, bestätige 2FA und wähle **Angemeldet bleiben**, wenn Microsoft es anbietet.
3. Nach dem Login schließt sich das Anmeldefenster. Der Rundgang liest den Studienplan, bis zu drei LV-Seiten, eine Prüfungsseite und einen freigegebenen Ansichtslink zur Nummerneingabe. Warte, bis die Ergebnisliste erscheint. Lass alle An- und Abmeldeaktionen für Lehrveranstaltungen oder Prüfungen unberührt. Unbekannte Ansichtslinks werden als gesperrt angezeigt. Das gilt auch für eine noch unbekannte URL der Nummerneingabe.
   Die Auswertung prüft auch die Frage: Steht in einer Aktionszelle (`td.action`) neben dem Button „Abmeldung“ oder „Abmeldefrist“ als einfacher Text oder in einem nicht interaktiven `span`? Der Rundgang erfasst dazu Elementtyp und Token-Typ automatisch. Es ist kein Klick nötig.
4. Schließe Platzhirsch vollständig und starte es erneut mit `--erkundung`. Wähle **Neustart prüfen**, danach **Still erneut anmelden**. Halte die angezeigten Ergebnisse fest. Beide Prüfungen folgen zulässigen GET-Weiterleitungen im vorhandenen Browserprofil. Wenn die Anmeldung eine Interaktion verlangt, wird das gemeldet.
5. Warte nach der letzten erfolgreichen Sitzungsprüfung bei geöffneter App mindestens 35 Minuten. Lass den Rechner wach und führe in dieser Zeit keine weitere LPIS-Aktion aus. Wähle dann **Session nach 35 Minuten prüfen**. Die App prüft den zuletzt erreichten Sitzungspfad einmal. Das Ergebnis unterscheidet aktive Sitzung, abgelaufene Sitzung und offene Prüfung.
6. Wähle **Bericht speichern**. Der vorgeschlagene Dateiname ist `platzhirsch-erkundung-JJJJ-MM-TT.json`. Die JSON-Datei enthält die Prüfresultate mit Dauer und Minuten seit dem Login. Sie enthält auch anonymisierte Ansichtsstrukturen, Hostnamen für S-09 und Kategorien passiv beobachteter Alerts. Der Export enthält statt LV-Nummern und Studienplan-IDs Platzhalter wie <lv1>. Prüfe vor der Ablage, dass sichtbare personenbezogene Daten ersetzt sind.
7. Öffne im Windows-Explorer den folgenden Ordner, kopiere die JSON-Datei hinein und sag dem Taskmanager Bescheid.

```text
\\wsl.localhost\Ubuntu\home\nilsvc\projekte\lpis-bot-control\evidence\
```

## Zusatz: Wartelisten-Formular einer vollen LV erfassen (D-087)

Zweck: Platzhirsch nimmt für das Eintragen in eine Warteliste bisher die Signatur `WLADD_` mit der Beschriftung „eintragen“ an. Diese Annahme stammt aus dem Fake-LPIS und ist deshalb im Live-Betrieb gesperrt. Die Erkundung soll sie bestätigen oder korrigieren.

1. Sieh dir in LPIS vor dem Rundgang nur an, welche Planpunkte eine LV mit 0 freien Plätzen und aktiver Warteliste haben. Klicke dort nichts an: nicht „eintragen“, nicht „anmelden“, nicht „austragen“ (P-010).
2. Der Rundgang liest die ersten drei LV-Seiten aus den Links deines Studienplans. Eine LV kannst du nicht gezielt auswählen. Liegt die volle LV auf keiner dieser Seiten, notiere „Wartelisten-Formular nicht erfasst“ und den Grund. Erzwinge nichts.
3. Liegt sie auf einer erfassten Seite, halte aus dem maskierten Snapshot dieser LV-Seite im gespeicherten Bericht für die Zeile der vollen LV fest:
   - den Formularnamen bzw. das Präfix vor der Nummer, z. B. `LVA_`, `WLDEL_` oder `other_`,
   - Tag und Typ des Absende-Elements, z. B. `<input type="submit">` oder `<button>`,
   - die genaue Beschriftung des Absende-Elements, z. B. „eintragen“.
   Hinweis: Die Maske zeigt als Präfix derzeit nur `LVA`, `WLDEL` und `LVDEL` im Klartext. Jedes andere Präfix, auch ein echtes `WLADD`, erscheint als `other_`. `other_` heißt also nur „keines der drei bekannten Präfixe“. Notiere zusätzlich, was LPIS dir an dieser Stelle sichtbar anzeigt, aber nur die Beschriftung, keine Nummern oder Namen.
4. Gib die drei Angaben mit dem Bericht an den Taskmanager. Er gleicht sie mit der Annahme `WLADD_` + „eintragen“ ab.

Wenn der Login offen bleibt oder fehlschlägt, schließe das Anmeldefenster und speichere den Bericht. Die beobachteten Hostnamen bleiben für die Auswertung erhalten.
