/**
 * Einstieg des Klickdummys (UI-1/UI-4) im Browser mit demo-bridge. Parameter in der Adresse (Fotos, Sichtabnahme):
 * `screen` = overview | new | edit | result | alarm | history | settings, `job` = Auftragskennung,
 * `theme` = system | light | dark, `frozen=1` hält die Demo-Uhr an, `scenario=leer` zeigt den ersten Start,
 * `stress=1` den break-ui-Modus, `noplan=1` startet ohne geladenen Studienplan.
 */
import { createRoot } from "react-dom/client";
import "../app.css";
import { demoNow } from "../demo-bridge.js";
import { App, type Screen } from "./app.js";
import { createEntwurfBridge, demoTimelines } from "./demo-zusatz.js";
import { createDemoDryRun } from "./trockenlauf.js";

const params = new URLSearchParams(window.location.search);
const job = params.get("job");
const name = params.get("screen");
const screen: Screen = name === "new" ? { name: "edit", id: null }
  : name === "edit" && job ? { name: "edit", id: job }
  : name === "result" && job ? { name: "result", id: job }
  : name === "history" ? { name: "history" }
  : name === "settings" ? { name: "settings" }
  : { name: "overview" };
const themeParam = params.get("theme");
const theme = themeParam === "light" || themeParam === "dark" || themeParam === "system" ? themeParam : null;
const bridge = createEntwurfBridge({
  scenario: params.get("scenario") === "leer" ? "leer" : "alle-zustaende", stress: params.has("stress"), noPlan: params.has("noplan"),
});
const start = performance.now();
const clock = params.has("frozen") ? () => demoNow : () => demoNow + (performance.now() - start) / 1000;

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing renderer root");
}
createRoot(root).render(
  <App bridge={bridge} clock={clock} initialScreen={screen} initialAlarm={name === "alarm" ? job ?? "demo-unclear" : null}
    frozen={params.has("frozen")} theme={theme} draft timelines={demoTimelines} dryRun={createDemoDryRun()} />,
);
