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

Wenn der Login offen bleibt oder fehlschlägt, schließe das Anmeldefenster und speichere den Bericht. Die beobachteten Hostnamen bleiben für die Auswertung erhalten.
