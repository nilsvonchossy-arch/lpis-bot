import type { Page } from "@playwright/test";
import { expect, test } from "vitest";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { RequestGate } from "../../src/core/engine/request-gate.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";

function pageWithSubmit(crashAfterClick = false) {
  const submit = el("button", { type: "submit" }, [text("anmelden")]);
  const document = root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [el("form", { name: "LVA_9001" }, [submit])]),
  ])]));
  const url = "http://127.0.0.1/kdcs/i/s/DLVO?SPP=1";
  let onCrash: (() => void) | undefined;
  let rejectNavigation: ((error: Error) => void) | undefined;
  const page = {
    on(event: string, handler: () => void) {
      if (event === "crash") onCrash = handler;
    },
    goto: async () => null,
    url: () => url,
    waitForNavigation: () => crashAfterClick ? new Promise((_resolve, reject) => { rejectNavigation = reject; }) : Promise.resolve(null),
    async evaluate(script: string): Promise<unknown> {
      const result: unknown = Function("document", `return (${script});`)(document);
      if (crashAfterClick && submit.clicks > 0) {
        const error = new Error("Page crashed");
        onCrash?.();
        rejectNavigation?.(error);
        throw error;
      }
      return result;
    },
  } as unknown as Page;
  return { page, submit, url };
}

test.each(["live", "fake"] as const)("E-013: synthetische LVA-Signatur im Modus %s", async (mode) => {
  const { page, submit, url } = pageWithSubmit();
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

test("PR-04: Absturz nach Auslösen des Klicks im Adapter → Lauf bricht mit unklarem Ausgang ab", async () => {
  const { page, submit, url } = pageWithSubmit(true);
  const clock = new JumpClock(1000);
  const gate = new RequestGate(new PlaywrightPageAdapter(page, undefined, "fake"), clock);
  const report = await runFireLoop({ url, groups: ["9001"], fireAt: 1000, waitlist: "none" }, gate, clock);
  expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
  expect(gate.stats).toMatchObject({ loads: 1, submits: 1, inWindow: 2 });
  expect(submit.clicks).toBe(1);
});
