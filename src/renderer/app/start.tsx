/**
 * Start der Oberfläche in der App (UI-4): `window.platzhirsch` aus dem Preload. Lädt sein CSS erst hier, damit die
 * Erkundung und der Startbildschirm ohne Host unverändert bleiben. Kann der Host den Startzustand nicht liefern
 * (vor UI-3-ANSCHLUSS gibt es keinen IPC-Handler, Riegel D-069), meldet `onUnavailable` das dem Aufrufer.
 */
import type { Root } from "react-dom/client";
import type { AppBridge } from "../../shared/app-bridge.js";
import "../app.css";
import { App } from "./app.js";

const pcClock = () => Date.now() / 1000;

export function startApp(root: Root, bridge: AppBridge, onUnavailable: () => void): void {
  document.documentElement.classList.add("platzhirsch-app");
  const unavailable = () => {
    document.documentElement.classList.remove("platzhirsch-app");
    onUnavailable();
  };
  // Zeitstrahl und Trockenlauf liefert der Host noch nicht (Vorschlag IPC-Erweiterung in der Rückgabe UI-4).
  root.render(<App bridge={bridge} clock={pcClock} timelines={null} dryRun={null} onUnavailable={unavailable} />);
}
