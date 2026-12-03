import { useEffect, useState } from "react";
import type { ExplorationBridge, ExplorationCommand, ExplorationState, Probe } from "../shared/exploration.js";
import { texts } from "./texte.js";

const copy = texts.exploration;
const probes: readonly Probe[] = ["restart", "silent", "idle"];
const viennaTime = new Intl.DateTimeFormat("de-AT", {
  timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export function Exploration({ bridge }: { readonly bridge: ExplorationBridge }) {
  const [state, setState] = useState<ExplorationState>();
  const [names, setNames] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void bridge.run({ action: "state" }).then(setState).catch(() => setFailed(true));
  }, [bridge]);

  async function run(command: ExplorationCommand): Promise<void> {
    setBusy(true);
    setFailed(false);
    try {
      setState(await bridge.run(command));
      if (command.action === "login") {
        setNames("");
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="exploration">
      <h1>{copy.title}</h1>
      <p>{copy.description}</p>
      <label htmlFor="exploration-names">{copy.names}</label>
      <textarea id="exploration-names" rows={3} value={names} onChange={(event) => setNames(event.target.value)} />
      <div className="exploration-actions">
        <button type="button" disabled={busy} onClick={() => void run({ action: "login", names: names.split("\n") })}>
          {copy.login}
        </button>
        <button type="button" disabled={busy || !state?.canProbeRestart} onClick={() => void run({ action: "restart" })}>
          {copy.restart}
        </button>
        <button type="button" disabled={busy || !state?.hasReport} onClick={() => void run({ action: "silent" })}>
          {copy.silent}
        </button>
        <button type="button" disabled={busy || state?.idleSince == null} onClick={() => void run({ action: "idle" })}>
          {copy.idle}
        </button>
        <button type="button" disabled={busy || !state?.hasReport} onClick={() => void run({ action: "export" })}>
          {copy.export}
        </button>
      </div>
      {state && state.idleSince !== null && (
        <p>{copy.idleDue} {viennaTime.format(state.idleSince + state.idleWaitMs)}.</p>
      )}
      {state && (state.pages.length > 0 || Object.keys(state.probes).length > 0) && (
        <ul>
          {state.pages.map(({ page, result }, index) => (
            <li key={`${page}-${index}`}>{copy.pages[page]} · {copy.pageResults[result]}</li>
          ))}
          {probes.map((probe) => {
            const result = state.probes[probe];
            return result && <li key={probe}>{copy[probe]} · {copy.probeResults[result]}</li>;
          })}
        </ul>
      )}
      <p role="status">{busy ? copy.working : failed ? copy.results.error : state?.result && copy.results[state.result]}</p>
    </section>
  );
}
