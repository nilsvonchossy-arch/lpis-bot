// Gegenprobe R5 (GP32 F2): Template-Literal als Spezifizierer → verboten.
import { explore } from "./exploration-electron.cjs";
const name = "engine-host";
export const main = [explore, import(`../host/${name}.js`)];
