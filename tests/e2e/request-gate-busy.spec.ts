import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, expect, test } from "./riegel.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { openGate } from "../gemeinsam/gate.js";
import { OPEN } from "../gemeinsam/frist.js";

/**
 * D-061 (e): Eine Warteseite mit meta refresh lädt sich im Browser selbst neu. Das Gate zeichnet diese Navigationen
 * auf, blockiert sie nicht und löst während BUSY keine eigenen aus. Lokaler Handserver mit node:http auf Loopback
 * (der Fake-LPIS hat keine meta-refresh-Option und bleibt unverändert, D-016).
 */
test("Warteseite mit meta refresh: 1 eigenes Laden, Selbst-Navigationen gezählt, Server sieht nur diese", async () => {
  const busyMs = 3500;
  let started = 0;
  const gets: number[] = [];
  const server = createServer((request, response) => {
    gets.push(Date.now());
    started ||= Date.now();
    const busy = Date.now() - started < busyMs;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(busy
      ? '<!doctype html><html><head><meta http-equiv="refresh" content="1"></head><body><p>Bitte warten …</p></body></html>'
      : '<!doctype html><html><body><table class="b3k-data"><tr><td class="ver_id">9001</td><td class="action">' +
        '<form name="LVA_9001" method="post" action="DLVO?SPP=1"><input type="submit" value="anmelden"></form></td></tr></table></body></html>');
    void request;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
    const events: string[] = [];
    const gate = openGate(new PlaywrightPageAdapter(page, undefined, "fake"), clock, { logger: { log: (event) => events.push(event) } });
    const result = await gate.load({ url: `http://127.0.0.1:${port}/kdcs/i/s/DLVO?SPP=1`, epoch: 0 }, "fire", OPEN);
    console.log(JSON.stringify({ stats: gate.stats, gets: gets.length, kind: result.ok ? result.value.kind : result.error }));
    expect(result.ok && result.value.kind).toBe("GROUPS");
    expect(gate.stats.loads).toBe(1);
    expect(gate.stats.inWindow).toBe(1);
    expect(gate.stats.selfNavigations).toBeGreaterThanOrEqual(2);
    // Alles, was der Server sah, ist das eine eigene Laden plus die vom Browser selbst ausgelösten Navigationen.
    expect(gets.length).toBe(1 + gate.stats.selfNavigations);
    expect(events).toContain("gate.self-navigation");
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
