import { join } from "node:path";
import { reachable } from "./import-graph.js";

/**
 * D-204: Ist der Engine-Host (`src/host/**`) vom Electron-Einstieg `src/main/main.cts` aus über den Importgraphen
 * erreichbar (gleicher Walker wie der Sperrtest, kein Textvergleich), muss die Marke `hostWired` true sein, und
 * umgekehrt. Liefert die Abweichungen (leer = stimmig).
 */
export function wiringProblems(root: string, hostWired: boolean, main = "src/main/main.cts"): string[] {
  const graph = reachable(root, [join(root, main)]);
  const problems = graph.unresolved.map((entry) => `unauflösbar: ${entry}`);
  const host = graph.reached.filter((module) => module.startsWith("src/host/"));
  if (host.length > 0 && !hostWired) {
    problems.push(`main.cts erreicht den Host (${graph.chainOf(host[0] ?? "").join(" → ")}), aber hostWired = false`);
  }
  if (host.length === 0 && hostWired) {
    problems.push("hostWired = true, aber main.cts erreicht kein Modul unter src/host/");
  }
  return problems;
}
