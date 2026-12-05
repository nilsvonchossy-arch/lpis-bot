# LB-UI-INT · Übersicht nach der Textangleichung

Zwei Fotos (Demo-Daten, P-003): `01-uebersicht_1280x800_hell.png` und `01-uebersicht_1280x800_dunkel.png`.
Erzeugt mit `node src/renderer/app/entwurf-fotos.mjs` auf dem Stand von LB-UI-INT.

Sichtbare Änderungen gegenüber `docs/entwurf/ui-4/01-uebersicht_*` (alle Texte jetzt nur in `src/renderer/texte.ts`):
- Wartelistenposition auf der Karte: „Warteliste Platz 3 von 14“ (vorher „Platz 3 von 14“), gleicher Text wie die Auftragsliste des Kerns.
- Hinweis „Grenze erreicht“ auf der Karte: Wortlaut aus `jobList.openingFull` (Zahl aus der Konfiguration).
- Hinweis „zu knapp“: Wortlaut aus `jobList.tooClose`.
- „Kein Platz“ bleibt rot mit ✕ (E-033), die Warteliste hat einen eigenen Ton (PR-44 M1).
