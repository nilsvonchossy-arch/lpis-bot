# UI-3-ANSCHLUSS-N1 · Rückfrage „synthetische Signatur“ (GP32 F5, D-191)

Nur Demo-Daten (P-003). Erzeugt im Sandbox-Chromium gegen die gebaute Oberfläche mit nachgebildetem Preload (wie `tests/e2e/ui-app.spec.ts`, Fall „GP32 F5“).

| Datei | Zustand |
|---|---|
| `dialog-synthetische-signatur-hell-1280x800.png` | Erstes Scharfschalten im Live-Modus, Rückfrage offen, helles Thema |
| `dialog-synthetische-signatur-dunkel-1280x800.png` | dasselbe, dunkles Thema |

Rückfrage statt Alarm: Warnfarbe und ⚠ mit Text (nie nur Farbe), Fokus auf „Abbrechen“ (sicherer Standard), Rest der App nicht bedienbar. Nach „Verstanden, scharf schalten“ schickt die Oberfläche `job.arm` mit `confirmSynthetic: true`; der Host plant erst dann und zeigt danach dauerhaft den Kartenhinweis. Einmal je Sitzung.
