import { createRoot } from "react-dom/client";
import { texts } from "./texte.js";
import "./theme.css";

document.title = texts.title;

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing renderer root");
}

createRoot(root).render(<h1>{texts.greeting}</h1>);
