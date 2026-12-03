# 11 – Fat-Man-Einrichtung für lpis-bot: Rollen, Modelle, Konten

Stand 2026-12-03 (überarbeitet nach Nils' Wunsch: Taskmanager auf Opus, mehr Claude bei den Workern) · Vorschlag zur Freigabe durch Nils · Grundlage: Messwerte aus Fat Man (Hackathon-Projekt 28.11.–01.12., Startwerte, Lernwissen), aktuelle Kontostände, Modellvergleiche (Quellen am Ende).

## Kurzfassung (für Nils)

1. **Team: 5 Rollen.** Orchestrator, Taskmanager, 2 Worker, Prüfer. Antigravity bleibt als Reserve draußen, einen Tester gibt es erst in der Oberflächen-Phase.
2. **Claude Konto 2 ist die Zentrale:** Orchestrator **und Taskmanager auf Opus 5.5**, sonst nichts. Ein erschöpftes Konto 2 legt das ganze Team lahm, darum läuft dort keine weitere Rolle.
3. **Ein Claude-Worker mit Opus 5.5** (auf Konto 1) für die Kernlogik und **ein Codex-Worker** (GPT-6.2-Sol, Denktiefe high) für die Grundlast. Der Claude-Worker pausiert automatisch ab 70 % (5 h) bzw. 75 % (Woche) auf Konto 1. Dann übernimmt Codex, und dir bleiben mindestens 25 %.
4. **Prüfer auf Codex mit GPT-6.2-Astra** (stärkstes OpenAI-Modell): Er prüft die Opus-Kernlogik unabhängig und belastet keines der Claude-Konten.
5. **Grenzen:** 90 % im 5-h-Fenster und 85 % pro Woche für alle Konten. Konto 1 bekommt die engeren Grenzen aus Punkt 3.

**Deine Entscheidung:** Go für diese Besetzung.

---

## 1. Ausgangslage (heute gemessen bzw. letzter Messwert)

| Konto | Tarif | Stand | Reset | Bemerkung |
|---|---|---|---|---|
| **Claude Konto 1** (dieser Chat/die App) | Pro | **47 %** 5-h-Fenster · **37 %** Woche (gemessen 03.12. ~15 Uhr) | 5 h: **heute 19:00** · Woche: Di 08.12. 12:00 | du nutzt es nebenher; App und Claude Code teilen sich dasselbe Kontingent |
| **Claude Konto 2** | Pro | laut dir ~0 % im 5-h-Fenster; letzter Fat-Man-Messwert 01.12. 21:10: 7 % 5 h · **42 % Woche** | Woche laut Messung: **Fr 04.12. 00:00** (heute Nacht) | trug beim Hackathon alles und war an der Grenze |
| **ChatGPT (Codex)** | Plus (laut Messung) | laut dir **28 % verbraucht** (72 % frei) | Woche laut Messung: Sa 05.12. 22:44 | beim Hackathon nach 6 Aufträgen erst 1 % pro Woche, viel Luft |
| **Antigravity** | Starter | kein Messer, Stand unbekannt | – | kleines, sprunghaftes Kontingent |

Grenze für alle Fenster laut dir: höchstens 85–90 %.

## 2. Was das letzte Projekt gezeigt hat (Fat Mans eigene Auswertung)

- **Konto 2 war erschöpft.** Es trug Orchestrator, Taskmanager, einen Worker und den Prüfer. Wenn die Zentrale kein Kontingent mehr hat, vergibt niemand mehr Aufträge. Dann stehen alle, auch die Konten mit Luft.
- **Codex hatte reichlich Luft** (1 % pro Woche), lief aber mit **Denktiefe „low“**. Fat Man setzt sie nicht, und deine Codex-Konfiguration auch nicht. Dein Eindruck „Claude liefert bessere Ergebnisse“ stammt also auch von einem gebremsten Codex.
- **Sonnet als Worker brauchte bei 37–50 % der Aufträge Nacharbeit.** Fat Man empfiehlt selbst ein stärkeres Modell.
- **3 Worker waren zu viele:** Sie warteten 85 % der Zeit. Jede zusätzliche Rolle kostet außerdem Taskmanager-Tokens auf Konto 2.
- **Antigravity** lief mit dem Claude-Modell `claude-opus-4-6-thinking`. Damit nutzt es den kleinsten Kontingent-Topf von Antigravity. Ab 29.11. 19:58 stand es (wie Codex) rund 7,5 Stunden auf „blockiert“, und laut deiner Erfahrung war es der Engpass.
- **Startverzögerung von 15 Stunden** für vier Rollen: Ursache war ein herdr-Namenskonflikt mit einem noch offenen älteren Team. Vor dem Start dürfen keine anderen Fat-Man-Teams offen sein. Heute ist das erfüllt.

## 3. Modelle im Vergleich

| Modell | Konto | Programmier-Stärke (Benchmarks, grob) | Verbrauch* | Am besten für |
|---|---|---|---|---|
| **Claude Opus 5.5** | Claude | **stärkstes Modell** (Repo-Studie 55 % gelöst; Bito 85 %; Coding-Agent-Index 58) | 9 %/h | Orchestrator, Taskmanager, Kernlogik, Oberfläche |
| Claude Sonnet 5.5 | Claude | schwächster Programmierer dieser Gruppe (Repo-Studie 35 %; Bito 66 %) | 4 %/h | günstige Koordination/Prüfung, Notfall |
| Claude Haiku 5.5 | Claude | einfache Aufgaben | 1,5 %/h | Notfall-Hebel |
| Claude Fable 5.2 | Claude | knapp unter/auf Opus-Niveau beim Programmieren, doppelter Preis | ≫ Opus | auf Pro nicht sinnvoll |
| **GPT-6.2-Sol** | Codex | bei hoher Denktiefe nah an Astra (Bito 76,5 % vs. 77,5 %; Repo-Studie 47 % = Astra) | 5 %/h bei „low“, mehr bei „high“ | Grundlast-Worker |
| **GPT-6.2-Astra** | Codex | stärkstes OpenAI-Modell | etwa 3–4× Sol | Prüfer (kurze Sitzungen) |
| GPT-6-Luna | Codex | für einfache Aufgaben | 2,5 %/h | Tester |
| Gemini 3.8 Flash (agy) | Antigravity | schnell, eigener Kontingent-Topf | unbekannt | Reserve |

\* Fat-Man-Startwerte: Prozent des jeweiligen 5-h-Fensters pro Arbeitsstunde einer Rolle. Fat Man ersetzt sie nach 3 Lieferungen durch echte Messwerte.

**Kernaussagen:** Claude ist beim Programmieren nur mit **Opus** besser als Codex, mit Sonnet schlechter. Opus ist aber auch das teuerste Modell auf den knappsten Konten. Sol mit hoher Denktiefe ist der günstigste starke Programmierer und läuft auf dem Konto mit der meisten Luft.

## 4. Deine Änderungswünsche – was dafür und was dagegen spricht

| Wunsch | Bewertung | Umsetzung |
|---|---|---|
| **Taskmanager auf Opus 5.5** | **Übernommen, mit Wächter.** Dafür spricht: Der Taskmanager schneidet Aufträge und legt Abnahmekriterien fest; bessere Aufträge heißt weniger Nacharbeit (beim Hackathon kamen nur 54 % im ersten Anlauf durch). Dagegen spricht: Er ist der häufigste Verbraucher, und Opus kostet etwa doppelt so viel wie Sonnet. Das geht nur, weil auf Konto 2 sonst nichts läuft. | Konto 2: Orchestrator + Taskmanager auf Opus. Steigt Konto 2 über 70 % pro Woche, schlägt der Taskmanager vor, beim nächsten Neustart auf Sonnet zu wechseln. |
| **Ein Claude-Worker statt zweier Codex-Worker** | **Übernommen, aber nur mit Opus und nur auf Konto 1.** Sonnet wäre als Worker schlechter als Sol, also kommt nur Opus infrage. Konto 2 kann keine dritte Opus-Rolle tragen: Rechnerisch würde das 5-h-Fenster in Arbeitsphasen überlaufen, und das ganze Team stünde. Der Haken: Konto 1 wird dadurch **nicht mehr nur leicht** genutzt. | worker-2 = Konto 1 · Opus für die Kernlogik. Er pausiert automatisch ab 70 %/75 %, dann übernimmt worker-1 (Codex). Dir bleiben so mindestens 25–30 %. |
| *Folge daraus:* Prüfer | Der Prüfer darf nicht auf Konto 1 bleiben: Wenn Konto 1 pausiert, würden Prüfungen und damit Merges stehen. Auf Konto 2 würde er die Zentrale belasten. | Prüfer = **Codex · GPT-6.2-Astra**. Er prüft die Opus-Kernlogik unabhängig (Regel 19) und kostet kein Claude-Kontingent. |
| *Folge daraus:* Antigravity | Mit dem Taskmanager auf Opus kostet jede zusätzliche Rolle mehr Taskmanager-Tokens auf Konto 2. Mehr Worker-Kapazität braucht es nicht (Hackathon: 85 % Leerlauf). | Antigravity ist **Reserve, nicht gestartet**. Nur falls Codex erschöpft ist und nach Rückfrage bei dir, dann nur mit Gemini-Modellen und nur für Unkritisches. |

## 5. Einrichtungsvorschlag für M1–M2 (Machbarkeit, Kern, Electron-Shell)

| Rolle | Konto | Modell | Denktiefe | Warum |
|---|---|---|---|---|
| **orchestrator** | Claude Konto 2 | **Opus 5.5** | high (Rollenvorgabe) | Architektur, Zielvertrag, Stufe-2-Fragen; arbeitet selten, braucht dann das beste Urteil |
| **taskmanager** | Claude Konto 2 | **Opus 5.5** | medium (Rollenvorgabe) | Aufträge schneiden und Abnahme festlegen: bessere Aufträge, weniger Nacharbeit |
| **worker-1** | Codex | **GPT-6.2-Sol** | **high** | Grundlast und Rückfallebene: Fake-LPIS, Parser/Fixtures, CI, Build, Electron-Gerüst, Tests, Doku; pausiert nie |
| **worker-2** | **Claude Konto 1** | **Opus 5.5** | medium (Rollenvorgabe) | Kernlogik: Anmelde-Engine, Uhrabgleich/Timing, Zustandsautomaten, Session-Erholung, Electron-Sicherheit |
| **pruefer** | Codex | **GPT-6.2-Astra** | **high** | unabhängig von der Opus-Kernlogik, stark, kurze Sitzungen, kein Claude-Kontingent |
| tester | – | – | – | in M1–M2 nicht nötig: Integrationstests laufen automatisch, der Prüfer führt sie aus |
| Antigravity | – | – | – | Reserve (nicht gestartet) |

### Grenzen und Projektregeln (zusätzlich zu P-001 bis P-010)

- **P-000 (setzt der Leitstand beim Start):** keine neuen Aufträge an ein Konto ab **90 %** im 5-h-Fenster. Stufe 2 gibt es ab 90 % (5 h) oder ab **85 %** pro Woche, aber nur, wenn **alle** Konten drüber sind. Eine Wochengrenze je Konto setzt P-000 also nicht, darum P-011.
- **P-011 Grenzen je Konto:** Kein Konto bekommt ab **85 %** im Wochenfenster neue Aufträge. **Konto 1** (worker-2) nur unter **70 %** im 5-h-Fenster und unter **75 %** pro Woche, weil Nils das Konto nebenher nutzt. Darüber pausiert worker-2, und seine Aufträge gehen an worker-1. **Konto 2**: Steigt es über 70 % pro Woche, schlägt der Taskmanager Nils vor, ihn beim nächsten Neustart auf Sonnet zu stellen.
- **P-012 Arbeitsteilung der Worker:** Kernlogik geht bevorzugt an worker-2 (Opus): Engine, Timing/Uhrabgleich, Zustandsautomaten, Session-Erholung, Electron-Sicherheit. Grundlast geht an worker-1 (Codex): Fake-LPIS, Parser/Fixtures, CI/Build, Tests, Doku. Ist worker-2 pausiert oder Konto 1 über der Grenze, übernimmt worker-1. Kein Auftrag wartet länger als 30 Minuten auf worker-2.
- **P-013 Zentrale schützen:** Konto 2 trägt nur Orchestrator und Taskmanager. Zusätzliche Rollen dort nur nach Rückfrage bei Nils (Stufe 2). Antigravity ist Reserve: nur bei erschöpftem Codex und nach Rückfrage bei Nils, dann nur Gemini-Modelle und nur Aufträge, auf die niemand wartet.

### Erwarteter Verbrauch (Schätzung, bis Fat Man selbst misst)

| Konto | pro aktivem 5-h-Fenster | pro Woche (~10 aktive h/Tag) | Spielraum |
|---|---|---|---|
| Claude Konto 2 (Orchestrator + Taskmanager, beide Opus) | ca. 45–70 % | ca. 60–85 % in 5 Arbeitstagen | knapp, aber machbar; heute Nacht Wochen-Reset, Wächter bei 70 % |
| Claude Konto 1 (worker-2 Opus) | bis zur Grenze 70 % | bis zur Grenze 75 % (heute 37 %) | worker-2 pausiert automatisch; dir bleiben ≥ 25 % |
| Codex (worker-1 Sol + Prüfer Astra) | ca. 25–45 % | 72 % frei bis Sa 22:44, dann Reset | groß |

Herleitung: Startwerte aus Abschnitt 3, beim Hackathon gemessene Aktivität der Rollen und dessen Gesamtverbrauch. Dort verbrauchte Konto 2 mit vier Rollen 304 Punkte im 5-h-Fenster in 21 aktiven Stunden, das waren etwa 42 % der Woche. Jetzt trägt Konto 2 zwei Rollen, eine davon (der Taskmanager) aber doppelt so teuer.

## 6. Umbesetzung für M3 (Oberfläche)

Für die Oberfläche braucht es die Design-Skills `impeccable` und `apple-design`. Sie liegen bisher nur im Skill-Ordner von **Konto 2**.
- **Empfehlung:** Die beiden Skills vor M3 zusätzlich für Konto 1 einrichten (in Ubuntu nach `~/.claude/skills/` kopieren, mit deiner Freigabe). Dann macht worker-2 (Konto 1 · Opus) die Oberfläche, und Konto 2 bleibt Zentrale.
- **Neu dazu:** tester = **Codex · GPT-6-Luna** (Bildschirmfotos, Browser-Abläufe).
- **Sonst unverändert.** Wird Konto 1 in M3 zu knapp: Taskmanager zurück auf Sonnet und worker-2 auf Konto 2 verlegen.

## 7. Codex-Denktiefe auf „high“ stellen (wichtig)

Codex nutzt ohne Einstellung die Modell-Vorgabe **„low“**. Gerade für Sol (Worker) und Astra (Prüfer) macht die höhere Denktiefe den Unterschied.
- **A (Empfehlung, sofort):** Eine Zeile in deiner Codex-Konfiguration `~/.codex/config.toml` (Ubuntu): `model_reasoning_effort = "high"`. Das gilt für alle Codex-Rollen. Es gilt aber auch, wenn du Codex selbst nutzt. Das erledigt `fat-man-vorbereiten.cmd` mit vorheriger Sicherung.
- **B (sauberer, später):** Fat Man bekommt eine Option für die Denktiefe je Rolle (kleine Änderung an `codex-rolle.sh`, Teamstart und Leitstand). Das ist ein eigener kleiner Bauplan.

## 8. Wenn es eng wird (Hebel in dieser Reihenfolge)

1. **Konto 2 über 70 % pro Woche:** Taskmanager beim nächsten Neustart auf Sonnet stellen (spart etwa die Hälfte seines Verbrauchs). Orchestrator und Taskmanager bei Meilensteinen mit Übergabe frisch starten: Ein kleiner Kontext macht jeden Schritt billiger.
2. **Konto 1 an der Grenze:** worker-2 pausiert von selbst, worker-1 übernimmt (P-011/P-012). Du musst nichts tun.
3. **Codex über 85 % im 5-h-Fenster:** Aufträge warten auf den Reset (Fenster rollen alle 5 h). Erst danach Antigravity als Reserve, nach Rückfrage (P-013).
4. **Notfall Konto 2:** Taskmanager auf **Haiku 5.5** (mehr Fehlerrisiko bei der Koordination).
5. **Mehr Tempo gewünscht** und Codex hat viel Luft: worker-1 auf **GPT-6.2-Astra** stellen.

## 9. Start – Schritt für Schritt

**Vorbereitung (einmalig): Doppelklick auf `fat-man-vorlagen\fat-man-vorbereiten.cmd`** (oder Claude erledigt es nach deinem Go). Das Skript:
1. setzt die Codex-Denktiefe auf „high“ (Abschnitt 7 A). Vorher sichert es `config.toml`, und es ändert nichts, wenn schon eine Denktiefe gesetzt ist.
2. aktualisiert den Plan im Projekt (inklusive dieser Datei) und erneuert den Startauftrag des Orchestrators.
3. trägt die Projektregeln P-001 bis P-013 in `~/projekte/lpis-bot/CLAUDE.md` ein und committet sie. Das muss vor dem Start passieren, weil die Worker die CLAUDE.md aus ihren eigenen Arbeitskopien lesen. P-000 setzt der Leitstand beim Start.
Ein zweiter Lauf schadet nicht. Getestet am 03.12. in einem Testordner.

**Start über den Leitstand (empfohlen, setzt auch P-000):**
0. Sicherstellen, dass kein anderes Fat-Man-Team offen ist (sonst Namenskonflikt wie beim Hackathon). Stand 03.12.: erfüllt.
1. Leitstand öffnen: Tray-Symbol → „Leitstand öffnen“ (oder `C:\dev\fat-man\werkzeuge\leitstand.cmd`) → `http://localhost:4747`. Stand 03.12. ~15 Uhr: Leitstand ist aus.
2. **„Neue Sitzung“** → Projekt **`lpis-bot`** wählen.
3. Vorlage **Standard** → Rollen anpassen: **Worker 2**, **Prüfer an**, **Tester aus**.
4. Anbieter und Modell je Rolle:
   - orchestrator: Claude Konto 2 · Opus
   - taskmanager: Claude Konto 2 · **Opus**
   - worker-1: Codex · GPT-6.2-Sol
   - worker-2: **Claude Konto 1 · Opus**
   - pruefer: **Codex · GPT-6.2-Astra**
5. Grenzen: **5-h-Fenster 90 %**, **Woche 85 %**.
6. Zusammenfassung prüfen → **Starten**. Der Orchestrator liest den Startauftrag und meldet sich mit dem Zielvertrag.

**Gleichwertig per Kommandozeile** (setzt **kein** P-000, dann P-000 vorher selbst in die CLAUDE.md schreiben):
```
C:\dev\fat-man\werkzeuge\team-start-wsl.cmd lpis-bot -Terminal herdr -Worker 2 -Pruefer -Konto konto2 -Konten "worker-1:codex,worker-2:konto1,pruefer:codex" -Modelle "orchestrator:opus,taskmanager:opus,worker-1:gpt-6.2-sol,worker-2:opus,pruefer:gpt-6.2-astra"
```
Achtung: Ohne `-Konto` startet der Teamstart alle übrigen Rollen auf **Konto 1**.

## 10. Fragen von Fat Man hier in der App sehen und beantworten

**Ja, das geht, mit einer Grenze.** Fat Man meldet Fragen heute im Leitstand („Wartet auf dich“), über das Tray-Symbol, über herdr-Hinweise und bei Stufe 2/3 per Telegram. Dazu schreibt es sie in `~/projekte/lpis-bot-control/entscheidungen-offen.md`.

Ein eigener **„Fat-Man-Helfer“-Chat** in dieser App (frischer, leerer Kontext) kann:
- den Leitstand und den Steuerordner im Hintergrund beobachten. Das kostet keine Tokens, solange nichts passiert, weil ein Hintergrund-Wächter den Chat erst bei einer neuen Frage weckt.
- die Frage hier anzeigen, in Alltagssprache erklären und eine Antwort vorschlagen.
- Dinge außerhalb der Sandbox erledigen, die das Team nicht darf: Installationen, Windows-Schritte wie die Erkundung, Kopieren, Push. Jeweils erst nach deinem ausdrücklichen Ja in diesem Chat. Dein eigener Chat zählt bei Fat Man als gültiger Freigabeweg.

**Die Grenze:** Freigaben an eine Rolle tippst du selbst, im Leitstand oder im Fenster der Rolle. Ein Chat, der in deinem Namen in die Rollenfenster schreibt, wäre nach Fat-Man-Regel 17 keine gültige Freigabe. Der sichere Freigabe-Kanal (AP6) ist in Fat Man noch nicht gebaut. Der Helfer sagt dir darum genau, was du wo eintippen musst.

**Kosten:** Der Helfer läuft auf Konto 1, dasselbe Konto wie worker-2. Ein frischer Chat ist pro Schritt viel billiger als dieser lange Chat, und der Wächter verbraucht nichts, solange es ruhig ist.

**Einrichten (fertig vorbereitet):** Einen neuen Chat in der App öffnen und den Starttext aus `fat-man-vorlagen\helfer-chat-start.md` schicken. Der Helfer startet dann den Wächter `fat-man-vorlagen/fat-man-waechter.sh`. Der meldet sich bei neuer offener Entscheidung, beantworteter Entscheidung, Funk-Meldung, hängender Rolle (blockiert, nicht erreichbar, Kontingent) und Pause. Er liest nur und schreibt nichts. Alle fünf Fälle sind am 03.12. getestet.

---

## Quellen

- Fat Man: `C:\dev\fat-man\docs\FAT-MAN-SYSTEM.md`, `tests/gemeinsam/startwerte.json`, `leitstand/shared/logik.ts` (Besetzungslogik), `leitstand/server/teamstart.ts` (P-000), Auswertung `~/projekte/hackathon-cursor-wien-control/auswertung/20261201-213340.md`, Ereignisprotokoll des Hackathons, Lernwissen `~/.local/state/fat-man/lernen/startvorschlag.json`, Codex-Modell-Cache.
- Modellvergleiche: [Bito – GPT-6.2 Sol/Astra vs. Claude Opus 5.5, Fable 5.2](https://bito.ai/blog/gpt-6-2-sol-astra-vs-claude-opus-fable-gpt-6-1-sol/) · [DataCamp – GPT-6.2 Sol vs. Claude Opus 5.5](https://www.datacamp.com/blog/gpt-6-2-sol-vs-claude-opus-5-5) · [arXiv – MergeReady-Bench (Repo-Studie)](https://arxiv.org/html/2612.02506) · [myclaw – GPT-6.2 Sol vs. Sonnet 5.5](https://myclaw.ai/blog/gpt-6-2-sol-vs-claude-sonnet-5-5) · [BenchLM – Opus 5.5 vs. GPT-6.2 Astra](https://benchlm.ai/compare/claude-opus-5-5-vs-gpt-6-2-astra) · [AI Coding Daily – GPT-6.2-Sol](https://aicodingdaily.com/model/gpt-6-2-sol)
- Kontingente: [Claude Pro – Nutzung](https://support.claude.com/en/articles/8324991-about-claude-s-pro-plan-usage) · [Claude Code Limits (Portkey)](https://portkey.ai/blog/claude-code-limits) · [Codex-Preise/Limits](https://developers.openai.com/codex/pricing) · [5-h-Limit für ChatGPT Plus (9to5Mac)](https://9to5mac.com/2026/08/25/openai-restores-5-hour-codex-and-work-limits-for-chatgpt-plus-users/) · [Antigravity Starter-Kontingent (Forum)](https://discuss.ai.google.dev/t/antigravity-cli-stuck-on-starter-quota/176544) · [Antigravity-Kontingent restriktiv (Forum)](https://discuss.ai.google.dev/t/antigravitys-usage-quota-is-very-restrictive/146716)
- Modellpreise Claude (relativer Verbrauch): Anthropic-Modellübersicht (Opus 5.5 4 $/20 $, Sonnet 5.5 2 $/10 $, Haiku 5.5 0,10 $/0,50 $, Fable 5.2 8 $/40 $ je Mio. Tokens).
