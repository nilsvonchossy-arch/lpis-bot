import type { PlanReader } from "../core/ports.js";
import { attachedTransport, jobWebPreferences, type JobWindowFactory } from "./electron-page-adapter.js";
import { planReader } from "./plan-reader.js";

/** D-362: bestätigte Wurzel vom SessionManager. Keine Login- oder Klick-Erlaubnis. */
export function createElectronPlanReader(root: string | null, create: JobWindowFactory): PlanReader {
  return planReader(root, "app", async (op) => {
    const window = create({ show: false, webPreferences: jobWebPreferences });
    const close = () => {
      if (!window.isDestroyed()) window.destroy();
    };
    op.defer(close);
    window.webContents.on("render-process-gone", () => op.abort("crashed"));
    const transport = await op.race(attachedTransport(window.webContents));
    // Nie zuerst den Debugger lösen: Das könnte eine angehaltene Weiterleitung freigeben.
    return { ...transport, close: async () => close() };
  });
}
