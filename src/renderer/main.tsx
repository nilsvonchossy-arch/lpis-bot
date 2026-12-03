import { createRoot } from "react-dom/client";
import type { ExplorationBridge } from "../shared/exploration.js";
import { Exploration } from "./exploration.js";
import { texts } from "./texte.js";
import "./theme.css";

document.title = texts.title;

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing renderer root");
}

const bridge = (window as Window & { exploration?: ExplorationBridge }).exploration;
createRoot(root).render(bridge ? <Exploration bridge={bridge} /> : <h1>{texts.greeting}</h1>);
