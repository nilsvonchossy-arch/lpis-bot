import { createRoot } from "react-dom/client";
import type { AppBridge } from "../shared/app-bridge.js";
import type { ExplorationBridge } from "../shared/exploration.js";
import { Exploration } from "./exploration.js";
import { texts } from "./texte.js";
import "./theme.css";

document.title = texts.title;

const element = document.getElementById("root");
if (!element) {
  throw new Error("Missing renderer root");
}
const root = createRoot(element);
const scope = window as Window & { exploration?: ExplorationBridge; platzhirsch?: AppBridge };
const greeting = () => root.render(<h1>{texts.greeting}</h1>);

if (scope.exploration) {
  root.render(<Exploration bridge={scope.exploration} />);
} else if (scope.platzhirsch) {
  // UI-4: die Oberfläche; ohne angeschlossenen Host (D-069) bleibt der Startbildschirm.
  const bridge = scope.platzhirsch;
  import("./app/start.js").then(({ startApp }) => startApp(root, bridge, greeting), greeting);
} else {
  greeting();
}
