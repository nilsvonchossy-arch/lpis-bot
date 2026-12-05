// Gegenprobe R5 (GP32 F1/F2): die erlaubte Ladestelle gilt genau einmal; eine zweite Kopie ist verboten.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startHost } from "../host/engine-host.js";
import { explore } from "./exploration-electron.cjs";
const testHooksEntry = ["..", "..", "dist-test", "testhaken", "test-hooks-electron.js"] as const;
export const main = [startHost, explore];
export const erste = () => import(pathToFileURL(join(__dirname, ...testHooksEntry)).href);
export const zweite = () => import(pathToFileURL(join(__dirname, ...testHooksEntry)).href);
