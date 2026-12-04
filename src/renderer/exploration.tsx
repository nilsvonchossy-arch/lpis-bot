import { useEffect, useState } from "react";
import type { ExplorationBridge, ExplorationCommand, ExplorationState, Probe } from "../shared/exploration.js";
import { texts } from "./texte.js";

const copy = texts.exploration;
const probes: readonly Probe[] = ["restart", "silent", "idle"];
const minutes = new Intl.NumberFormat("de-AT", { style: "unit", unit: "minute", maximumFractionDigits: 2 });
const seconds = new Intl.NumberFormat("de-AT", { style: "unit", unit: "second", maximumFractionDigits: 2 });

export function Exploration({ bridge }: { readonly bridge: ExplorationBridge }) {
  const [state, setState] = useState<ExplorationState>();
  const [names, setNames] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [idleRemainingMs, setIdleRemainingMs] = useState<number | null>(null);

  useEffect(() => {
    void bridge.run({ action: "state" }).then(setState).catch(() => setFailed(true));
  }, [bridge]);

  useEffect(() => {
    const remaining = state?.idleRemainingMs ?? null;
    setIdleRemainingMs(remaining);
    if (remaining === null || remaining <= 0) return;
    const deadline = performance.now() + remaining;
    const timer = setInterval(() => {
      const left = Math.max(0, deadline - performance.now());
      setIdleRemainingMs(left);
      if (left === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [state]);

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
        <button type="button" disabled={busy || !state?.canProbeSilent} onClick={() => void run({ action: "silent" })}>
          {copy.silent}
        </button>
        <button type="button" disabled={busy || idleRemainingMs !== 0} onClick={() => void run({ action: "idle" })}>
          {copy.idle}
        </button>
        <button type="button" disabled={busy || !state?.hasReport} onClick={() => void run({ action: "export" })}>
          {copy.export}
        </button>
      </div>
      {idleRemainingMs !== null && idleRemainingMs > 0 && (
        <p>{copy.idleDue} {minutes.format(Math.ceil(idleRemainingMs / 60_000))}.</p>
      )}
      {state && (state.pages.length > 0 || Object.keys(state.probes).length > 0) && (
        <ul>
          {state.pages.map(({ page, result }, index) => (
            <li key={`${page}-${index}`}>{copy.pages[page]} · {copy.pageResults[result]}</li>
          ))}
          {probes.map((probe) => {
            const observation = state.probes[probe];
            return observation && (
              <li key={probe}>
                {copy[probe]} · {copy.probeResults[observation.result]} · +{minutes.format(observation.minutesSinceLogin)} · {seconds.format(observation.durationMs / 1000)}
                {observation.sessionPathChanged && ` · ${copy.sessionPathChanged}`}
              </li>
            );
          })}
        </ul>
      )}
      <p role="status">{busy ? copy.working : failed ? copy.results.error : state?.result && copy.results[state.result]}</p>
    </section>
  );
}
