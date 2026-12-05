/**
 * Einstieg des Klickdummys (UI-1). Parameter in der Adresse (für Fotos und Sichtabnahme):
 * `screen` = overview | new | edit | result | alarm, `job` = Auftragskennung, `theme` = system | light | dark,
 * `frozen=1` hält die Demo-Uhr an, `scenario=leer` zeigt den ersten Start, `stress=1` den break-ui-Modus.
 */
import { createRoot } from "react-dom/client";
import "../app.css";
import { createEntwurfBridge } from "./demo-zusatz.js";
import { EntwurfApp, type Screen } from "./entwurf-app.js";

const params = new URLSearchParams(window.location.search);
const job = params.get("job");
const name = params.get("screen");
const screen: Screen = name === "new" ? { name: "edit", id: null }
  : name === "edit" && job ? { name: "edit", id: job }
  : name === "result" && job ? { name: "result", id: job }
  : { name: "overview" };
const themeParam = params.get("theme");
const theme = themeParam === "light" || themeParam === "dark" ? themeParam : "system";
const bridge = createEntwurfBridge({ scenario: params.get("scenario") === "leer" ? "leer" : "alle-zustaende", stress: params.has("stress") });

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing renderer root");
}
createRoot(root).render(
  <EntwurfApp bridge={bridge} initialScreen={screen} initialAlarm={name === "alarm" ? job ?? "demo-unclear" : null}
    frozen={params.has("frozen")} theme={theme} />,
);
