# LPIS-Erkundung auf Windows

Ohne Installer (Weg B, E-024): Starte Platzhirsch wie in [erkundung-ohne-installer.md](erkundung-ohne-installer.md) beschrieben und mach dann hier ab Schritt 2 weiter. Der Installer ist nicht signiert. Blockiert Windows ihn (z. B. Smart App Control), umgehe die Sperre nicht, sondern nimm Weg B.

Führe die Erkundung nach Freigabe E-004 auf deinem Windows-Rechner durch. Plane etwa 40 Minuten ein. Halte LPIS während der Prüfung auf diesem Rechner in Platzhirsch geöffnet und schließe andere LPIS-Fenster und Sitzungen auf weiteren Geräten.

1. Öffne PowerShell. Tippe `& `, ziehe die installierte Datei `Platzhirsch.exe` in das Fenster, ergänze dahinter ` --erkundung` und drücke die Eingabetaste. Platzhirsch zeigt **LPIS-Erkundung** an.
2. Wähle **Login öffnen und Rundgang starten**. Namen musst du nicht mehr eintragen, der Bericht enthält keine Seitentexte. Prüfe den Host und das Schloss in der Titelleiste. Melde dich im Login-Fenster selbst bei der WU an, bestätige 2FA und wähle **Angemeldet bleiben**, wenn Microsoft es anbietet.
   Bleibt der Login stehen, meldet Platzhirsch das jetzt selbst: Das Anmeldefenster zeigt **Login angehalten**, entweder sofort, wenn eine Weiterleitung blockiert wurde, oder nach einigen Minuten ohne Fortschritt. Schließe dann das Anmeldefenster und speichere den Bericht (Schritt 6). Hängt das Fenster ohne Meldung länger als 2 Minuten nach „Angemeldet bleiben“, mach es genauso.
3. Nach dem Login schließt sich das Anmeldefenster. Der Rundgang liest den Studienplan, bis zu drei LV-Seiten, eine Prüfungsseite und einen freigegebenen Ansichtslink zur Nummerneingabe. Warte, bis die Ergebnisliste erscheint. Lass alle An- und Abmeldeaktionen für Lehrveranstaltungen oder Prüfungen unberührt. Unbekannte Ansichtslinks werden als gesperrt angezeigt. Das gilt auch für eine noch unbekannte URL der Nummerneingabe.
   Die Auswertung prüft auch die Frage: Steht in einer Aktionszelle (`td.action`) neben dem Button „Abmeldung“ oder „Abmeldefrist“ als einfacher Text oder in einem nicht interaktiven `span`? Der Rundgang erfasst dazu Elementtyp und Token-Typ automatisch. Es ist kein Klick nötig.
4. Schließe Platzhirsch vollständig und starte es erneut mit `--erkundung`. Wähle **Neustart prüfen**, danach **Still erneut anmelden**. Halte die angezeigten Ergebnisse fest. Beide Prüfungen folgen zulässigen GET-Weiterleitungen im vorhandenen Browserprofil. Wenn die Anmeldung eine Interaktion verlangt, wird das gemeldet.
5. Warte nach der letzten erfolgreichen Sitzungsprüfung bei geöffneter App mindestens 35 Minuten. Lass den Rechner wach und führe in dieser Zeit keine weitere LPIS-Aktion aus. Wähle dann **Session nach 35 Minuten prüfen**. Die App prüft den zuletzt erreichten Sitzungspfad einmal. Das Ergebnis unterscheidet aktive Sitzung, abgelaufene Sitzung und offene Prüfung.
6. Wähle **Bericht speichern**. Der vorgeschlagene Dateiname ist `platzhirsch-erkundung-JJJJ-MM-TT.json`. Der Bericht enthält keine Seiteninhalte, nur Strukturbefunde. Er besteht nur aus Wörtern einer festen Liste und kleinen Zahlen, ohne Namen, LV-Nummern, Hostnamen oder Adressen. Dazu gehören die Prüfresultate mit Dauer in ganzen Sekunden und Minuten seit dem Login, je Seite Seitentyp und Zählungen, je LV-Zeile Ja/Nein-Merkmale, Präfix- und Beschriftungsklasse, für S-09 nur Hostklassen (z. B. `lpis`, `microsoft-login`, `other`) und die Kategorien passiv beobachteter Alerts. Das Feld `login.outcome` sagt, wie der Login endete: `session` (LPIS erreicht), `blocked-redirect` (eine Weiterleitung wurde blockiert), `idle-timeout` (einige Minuten ohne Fortschritt) oder `closed-by-user` (Fenster ohne Meldung geschlossen). `login.trail` zeigt die ersten 4 und die letzten 12 Schritte nur als Hostklasse mit erlaubt/gesperrt. Unter `blocked` stehen gesperrte Anfragen nur als Auswahlwerte (Ressourcenart, Methode, bei LPIS Pfad- und Query-Klasse, bei fremden Hosts die Art, z. B. `ms-family`) mit Anzahl. Schau kurz drüber: Siehst du einen Namen, eine Nummer mit mehr als 3 Stellen oder eine Adresse, schick den Bericht nicht weiter und melde es.
   Meldet Platzhirsch beim Start, dass ein alter Zwischenstand verworfen wurde, ist das gewollt: Ältere Zwischenstände mit Seiten-HTML werden nicht weiterverwendet und gelöscht. Starte den Rundgang dann neu.
7. Öffne im Windows-Explorer den folgenden Ordner, kopiere die JSON-Datei hinein und sag dem Taskmanager Bescheid.

```text
\\wsl.localhost\Ubuntu\home\nilsvc\projekte\lpis-bot-control\evidence\
```

## Zusatz: Wartelisten-Formular einer vollen LV erfassen (D-087)

Zweck: Platzhirsch nimmt für das Eintragen in eine Warteliste bisher die Signatur `WLADD_` mit der Beschriftung „eintragen“ an. Diese Annahme stammt aus dem Fake-LPIS und ist deshalb im Live-Betrieb gesperrt. Die Erkundung soll sie bestätigen oder korrigieren.

1. Sieh dir in LPIS vor dem Rundgang nur an, welche Planpunkte eine LV mit 0 freien Plätzen und aktiver Warteliste haben. Klicke dort nichts an: nicht „eintragen“, nicht „anmelden“, nicht „austragen“ (P-010).
2. Der Rundgang liest die ersten drei LV-Seiten aus den Links deines Studienplans. Eine LV kannst du nicht gezielt auswählen. Liegt die volle LV auf keiner dieser Seiten, notiere „Wartelisten-Formular nicht erfasst“ und den Grund. Erzwinge nichts.
3. Liegt sie auf einer erfassten Seite, notiere nur, in welcher Zeile der LV-Tabelle (von oben gezählt, ab 1) die volle LV steht. Den Rest liest der Taskmanager aus dem Bericht: Unter `structures` steht für diese LV-Seite je Zeile ein Eintrag mit `index` (Zeilennummer). Dort stehen
   - `forms[].prefix.class`: das Präfix des Formulars, `LVA`, `WLADD`, `WLDEL`, `LVDEL`, `other` oder `none`. Ein echtes `WLADD` ist direkt sichtbar. Bei `other` beschreibt `prefix.other` nur die Form des unbekannten Präfixes (Länge, Zeichenarten wie Groß- oder Kleinbuchstaben, Trennzeichen, Ziffern dahinter ja/nein und die Beschriftungsklasse des Absende-Elements), nie das Präfix selbst,
   - `submits[]`: Tag und Typ des Absende-Elements (z. B. `input` + `submit` oder `button`), die Beschriftungsklasse (z. B. `eintragen`, sonst `other`) und ob es gesperrt ist (`disabled`),
   - `capacity.waitlistCounter`: ob die Zeile einen Wartelistenzähler hat (Hinweis auf eine aktive Warteliste).
   Notiere zusätzlich, was LPIS dir an dieser Stelle sichtbar anzeigt, aber nur die Beschriftung, keine Nummern oder Namen.
4. Gib die Zeilennummer und die Beschriftung mit dem Bericht an den Taskmanager. Er gleicht sie mit der Annahme `WLADD_` + „eintragen“ ab.

Die 3-Seiten-Grenze bleibt: Erfasst werden die ersten drei LV-Links in der Reihenfolge deines Studienplans. Ob die volle LV darunter ist, siehst du vorher im Plan. Steuerbar ist das nicht.

Wenn der Login offen bleibt oder fehlschlägt, schließe das Anmeldefenster und speichere den Bericht. Die beobachteten Hostklassen bleiben für die Auswertung erhalten.
