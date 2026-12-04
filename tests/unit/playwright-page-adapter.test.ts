import type { Page } from "@playwright/test";
import { expect, test } from "vitest";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";

test.each(["live", "fake"] as const)("E-013: synthetische LVA-Signatur im Modus %s", async (mode) => {
  const submit = el("button", { type: "submit" }, [text("anmelden")]);
  const document = root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [el("form", { name: "LVA_9001" }, [submit])]),
  ])]));
  const url = "http://127.0.0.1/kdcs/i/s/DLVO?SPP=1";
  const page = {
    on() {},
    goto: async () => null,
    url: () => url,
    waitForNavigation: async () => null,
    evaluate: async (script: string): Promise<unknown> => Function("document", `return (${script});`)(document),
  } as unknown as Page;
  const adapter = new PlaywrightPageAdapter(page, undefined, mode === "fake" ? "fake" : undefined);
  const scanned = await adapter.loadAndScan(url);
  if (!scanned.ok || scanned.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
  expect(scanned.value.rowsByLv["9001"]?.button?.verdict).toBe("allowed");
  const result = await adapter.clickAndWait({ snapshotId: scanned.value.snapshotId, lv: "9001", action: "register" });
  if (mode === "live") {
    expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "synthetic-signature" } });
    expect(submit.clicks).toBe(0);
  } else {
    expect(result.ok).toBe(true);
    expect(submit.clicks).toBe(1);
  }
});
