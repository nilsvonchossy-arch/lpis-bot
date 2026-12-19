/**
 * Oberfläche von Platzhirsch (UI-4, T4-Bau nach Sichtabnahme E-033 aus dem Klickdummy UI-1).
 * Spricht nur über `AppBridge`: in der App `window.platzhirsch` (Preload), im Klickdummy `demo-bridge`.
 * Screens: Übersicht, Neuer Auftrag/Bearbeiten (AC-05), Ergebnis (AC-07, AC-09), Verlauf mit Live-Protokoll (AC-15),
 * Einstellungen mit Trockenlauf und Messexport (AC-13). Zustand nie nur über Farbe: Symbol + Wort + Ton.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JobPhase, ValidationProblem } from "../../core/engine/job-machine.js";
import type { AppBridge, AppCommandError, AppSnapshot, JobDraft, JobView, PlanPoint, PowerCode } from "../../shared/app-bridge.js";
import { texts } from "../texte.js";
import type { TimelineStep } from "./demo-zusatz.js";
import {
  formatCountdown, formatDateTime, formatOffset, formatRelative, formatTime, formatTimeSeconds, noticeText, phaseLook, spokenCountdown,
} from "./format.js";
import {
  alarmPhases, alarmTarget, appendProtocol, applyEvent, applyPower, attentionCode, cardView, gaveUpView, historyJobs, leadText, moveItem, nextOpening, parseLead,
  terminalPhases, usedPlanPoints, viennaToUnix, type CardAction, type ProtocolEntry,
} from "./logik.js";
import { dryRunDefaults, type DryRunPort, type DryRunSummary } from "./trockenlauf.js";
import { createSoundPlayer, type SoundPlayer } from "./ton.js";

/** Texte der Oberfläche (P-004: eine Quelle, `texte.ts`). */
const t = texts.app;

export type Screen =
  | { readonly name: "overview" }
  | { readonly name: "edit"; readonly id: string | null }
  | { readonly name: "result"; readonly id: string }
  | { readonly name: "history" }
  | { readonly name: "settings" };

export type ThemeChoice = "system" | "light" | "dark";

const themeKey = "platzhirsch.theme";

function storedTheme(): ThemeChoice | null {
  try {
    const value = window.localStorage.getItem(themeKey);
    return value === "system" || value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

/** Hell/dunkel folgt dem System, umschaltbar, die Wahl wird gemerkt (Design-Grundlage §3). */
function useTheme(initial: ThemeChoice | null): [ThemeChoice, (choice: ThemeChoice) => void] {
  const [choice, setChoice] = useState<ThemeChoice>(() => initial ?? storedTheme() ?? "system");
  useEffect(() => {
    if (choice === "system") {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = choice;
    }
  }, [choice]);
  const update = useCallback((next: ThemeChoice) => {
    setChoice(next);
    try {
      window.localStorage.setItem(themeKey, next);
    } catch {
      // Ohne Speicher gilt die Wahl nur bis zum Neustart.
    }
  }, []);
  return [choice, update];
}

/** Uhr der Oberfläche (Unix-Sekunden, PC-Zeit); `frozen` hält sie für Fotos an. */
function useNow(clock: () => number, frozen: boolean): number {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    if (frozen) return;
    const timer = window.setInterval(() => setNow(clock()), 100);
    return () => window.clearInterval(timer);
  }, [clock, frozen]);
  return now;
}

/** PR-44 M2: GAVE_UP ohne Platzantwort heißt „Nicht angemeldet“ (eigenes Symbol, nie „Kein Platz“). */
function StateBadge({ job }: { readonly job: JobView }) {
  const look = phaseLook[job.phase];
  const notRegistered = gaveUpView(job)?.place === false;
  return (
    <span className={`badge tone-${look.tone}`} data-phase={job.phase} data-not-registered={notRegistered || undefined}>
      <span className="badge-symbol" aria-hidden="true">{notRegistered ? "⊘" : look.symbol}</span>
      {notRegistered ? t.notRegistered.label : t.phases[job.phase]}
    </span>
  );
}

/** Grund zu „Nicht angemeldet“ (PR-44 M2), sonst nichts. */
function NotRegisteredReason({ job }: { readonly job: JobView }) {
  const view = gaveUpView(job);
  if (view === null || view.place) return null;
  return <p className="notice tone-text-danger" data-end-reason={view.reason}>{t.notRegistered.reasons[view.reason]}</p>;
}

function Brand({ draft }: { readonly draft: boolean }) {
  return (
    <div className="brand">
      <svg className="brand-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="13.5" r="8" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M12 13.5V9M10 2.5h4M18.5 6.5l1.5-1.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <span className="brand-name">{t.brand}</span>
      {draft && <span className="draft-badge">{t.draftBadge}</span>}
    </div>
  );
}

type Reply = { ok: boolean; error?: AppCommandError };

interface Actions {
  readonly run: (action: () => Promise<Reply>) => void;
  /** Scharf schalten; im Live-Modus ohne erkundete Signatur zuerst die Rückfrage (D-191, GP32 F5). */
  readonly arm: (id: string) => void;
  readonly bridge: AppBridge;
  readonly go: (screen: Screen) => void;
  readonly loadPlan: () => void;
  readonly planLoading: boolean;
}

function StatusBar({ snapshot, actions, draft }: { readonly snapshot: AppSnapshot; readonly actions: Actions; readonly draft: boolean }) {
  const { session, clock } = snapshot;
  const loggedIn = session.phase === "LOGGED_IN";
  const sessionText = loggedIn ? (session.since !== null ? t.session.LOGGED_IN(formatTime(session.since)) : t.session.UNKNOWN) : t.session[session.phase];
  const hidden = clock.warnings.length - clock.visible.length;
  return (
    <header className="topbar">
      <Brand draft={draft} />
      <div className="status-row">
        <span className={`pill tone-${loggedIn ? "success" : "attention"}`}>
          <span aria-hidden="true">{loggedIn ? "✓" : "!"}</span> {sessionText}
        </span>
        {(!loggedIn || session.renewal === "interactive-required") && (
          <button type="button" className="button" onClick={() => actions.run(() => actions.bridge.invoke("session.openLogin", {}))}>
            {t.session.openLogin}
          </button>
        )}
        <span className={`pill tone-${clock.alarm ? "danger" : clock.serverOffset === null ? "neutral" : "success"}`}
          title={hidden > 0 ? t.clock.hiddenWarnings(hidden) : undefined}>
          <span aria-hidden="true">{clock.alarm ? "!" : clock.serverOffset === null ? "?" : "✓"}</span>{" "}
          {clock.alarm ? t.clock.alarm : clock.serverOffset === null || clock.measuredAt === null ? t.clock.unknown
            : t.clock.synced(formatOffset(clock.serverOffset), formatTime(clock.measuredAt))}
        </span>
      </div>
      {clock.visible.length > 0 && (
        <ul className="clock-warnings">
          {clock.visible.map((warning) => <li key={warning}>{texts.clock.warnings[warning]}</li>)}
        </ul>
      )}
    </header>
  );
}

function Navigation({ screen, go, needy }: { readonly screen: Screen; readonly go: (screen: Screen) => void; readonly needy: number }) {
  const current = screen.name === "edit" || screen.name === "result" ? "overview" : screen.name;
  const tab = (name: "overview" | "history" | "settings", label: string) => (
    <button type="button" className="tab" aria-current={current === name ? "page" : undefined} onClick={() => go({ name })}>
      {label}
      {name === "overview" && needy > 0 && <span className="tab-count" aria-label={t.attention.title(needy)}>{needy}</span>}
    </button>
  );
  return (
    <nav className="tabs" aria-label={t.nav.label}>
      {tab("overview", t.nav.overview)}
      {tab("history", t.nav.history)}
      {tab("settings", t.nav.settings)}
    </nav>
  );
}

function Hero({ snapshot, now }: { readonly snapshot: AppSnapshot; readonly now: number }) {
  const next = nextOpening(snapshot, now);
  if (!next) {
    return (
      <section className="hero" aria-labelledby="hero-title">
        <h2 id="hero-title" className="hero-label">{t.hero.label}</h2>
        <p className="hero-none">{t.hero.none}</p>
        <p className="muted">{t.hero.noneHint}</p>
      </section>
    );
  }
  const remaining = next.opensAt - (now + (snapshot.clock.serverOffset ?? 0));
  const full = next.used >= next.max;
  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-main">
        <h2 id="hero-title" className="hero-label">{t.hero.label}</h2>
        <p className="countdown" aria-hidden="true">{formatCountdown(remaining)}</p>
        <p className="visually-hidden">{t.hero.countdownLabel(spokenCountdown(remaining))}</p>
        <p className="hero-armed">{t.hero.armed(next.armed)}</p>
      </div>
      <div className="hero-side">
        <p className="hero-time">{formatDateTime(next.opensAt)} <span className="muted">({t.hero.viennaTime})</span></p>
        <div className="meter" role="img" aria-label={t.hero.limit(next.used, next.max)}>
          {Array.from({ length: next.max }, (_, index) => <span key={index} className={index < next.used ? "meter-on" : "meter-off"} />)}
        </div>
        <p className="muted">{t.hero.limit(next.used, next.max)}</p>
        {full && <p className="limit-reached"><span aria-hidden="true">■ </span>{t.hero.limitReached}</p>}
        <p className="muted hero-hint"><span aria-hidden="true">⚠ </span>{t.hero.hint}</p>
      </div>
    </section>
  );
}

function LpisText({ alert }: { readonly alert: string }) {
  return <blockquote className="lpis-text"><span className="lpis-label">{t.jobs.lpisSays}</span> „{alert}“</blockquote>;
}

const actionLabels: Readonly<Record<CardAction, string>> = {
  runNow: t.jobs.actions.runNow, arm: t.jobs.actions.arm, openLogin: t.session.openLogin, disarm: t.jobs.actions.disarm,
  stop: t.jobs.actions.stop, result: t.jobs.actions.result, details: t.attention.details, edit: t.jobs.actions.edit,
  remove: t.jobs.actions.remove,
};

function JobCard({ job, actions, onAlarm }: { readonly job: JobView; readonly actions: Actions; readonly onAlarm: (id: string) => void }) {
  const look = phaseLook[job.phase];
  const view = cardView(job);
  // Löschen in zwei Schritten: erst fragen, dann ausführen (keine Daten ohne Rückfrage weg).
  const [confirmRemove, setConfirmRemove] = useState(false);
  const invoke = actions.bridge.invoke.bind(actions.bridge);
  const perform: Readonly<Record<CardAction, () => void>> = {
    runNow: () => actions.run(() => invoke("job.runNow", { id: job.id })),
    arm: () => actions.arm(job.id),
    openLogin: () => actions.run(() => invoke("session.openLogin", {})),
    disarm: () => actions.run(() => invoke("job.disarm", { id: job.id })),
    stop: () => actions.run(() => invoke("job.stop", { id: job.id })),
    result: () => actions.go({ name: "result", id: job.id }),
    details: () => onAlarm(job.id),
    edit: () => actions.go({ name: "edit", id: job.id }),
    // GP24 G2: Fragt der Hauptprozess selbst nach (echte App), fragt die Oberfläche nicht zusätzlich.
    remove: () => (actions.bridge.hostConfirmsDelete ? actions.run(() => invoke("job.delete", { id: job.id })) : setConfirmRemove(true)),
  };
  const kind = (action: CardAction) => action === view.primary ? "primary" : action === "stop" ? "danger"
    : action === "details" || action === "edit" || action === "remove" ? "quiet" : "";
  return (
    <article className={`card tone-edge-${look.tone}`} aria-labelledby={`job-${job.id}`}>
      <div className="card-head">
        <h3 id={`job-${job.id}`} className="card-title">{job.title}</h3>
        <StateBadge job={job} />
      </div>
      <p className="card-groups">
        {job.groups.length > 0 ? job.groups.join(" › ") : <span className="muted">{t.jobs.noGroups}</span>}
        <span className="muted"> · {t.jobs.waitlist[job.waitlist]}</span>
      </p>
      <p className="card-meta">
        {job.opensAt === null ? t.jobs.openingUnknown
          : <>{t.jobs.opening} {formatDateTime(job.opensAt)}{job.opensAtSource && <span className="muted"> · {t.jobs.openingSource[job.opensAtSource]}</span>}</>}
      </p>
      {job.immediate && <p className="card-meta"><span aria-hidden="true">▶ </span>{t.jobs.immediate}</p>}
      {job.outcome && (job.outcome.lv || job.outcome.position) && (
        <div className="card-outcome">
          {job.outcome.lv && <span>{t.jobs.lv(job.outcome.lv)}</span>}
          {job.outcome.position && <strong className="position">{t.jobs.position(job.outcome.position.position, job.outcome.position.total)}</strong>}
        </div>
      )}
      {job.outcome?.alert && <LpisText alert={job.outcome.alert} />}
      <NotRegisteredReason job={job} />
      {view.notice && (
        <p className={`notice tone-text-${view.notice.tone}`} role={view.notice.alarm ? "alert" : undefined}>
          {noticeText(view.notice.code)}
        </p>
      )}
      {view.hints.map((hint) => <p key={hint} className="hint"><span aria-hidden="true">⚠ </span>{t.jobs.hints[hint]}</p>)}
      {confirmRemove ? (
        <div className="card-actions confirm" role="group" aria-label={t.jobs.removeConfirm.label}>
          <span>{t.jobs.removeConfirm.question}</span>
          <button type="button" className="button danger" onClick={() => actions.run(() => invoke("job.delete", { id: job.id }))}>{t.jobs.removeConfirm.yes}</button>
          <button type="button" className="button" autoFocus onClick={() => setConfirmRemove(false)}>{t.jobs.removeConfirm.no}</button>
        </div>
      ) : (
        <div className="card-actions">
          {view.actions.some((action) => kind(action) !== "quiet") && (
            <div className="card-actions-main">
              {view.actions.filter((action) => kind(action) !== "quiet").map((action) => (
                <button key={action} type="button" className={`button ${kind(action)}`} onClick={perform[action]}>{actionLabels[action]}</button>
              ))}
            </div>
          )}
          <div className="card-actions-more">
            {view.actions.filter((action) => kind(action) === "quiet").map((action) => (
              <button key={action} type="button" className="button quiet" onClick={perform[action]}>{actionLabels[action]}</button>
            ))}
          </div>
        </div>
      )}
    </article>
  );
}

function PlanStatus({ snapshot, actions }: { readonly snapshot: AppSnapshot; readonly actions: Actions }) {
  const plan = snapshot.plan;
  return (
    <p className="plan-status muted" aria-live="polite">
      {actions.planLoading ? t.plan.loading : plan ? t.plan.loaded(plan.planPoints.length, formatTime(plan.fetchedAt)) : t.plan.none}
    </p>
  );
}

function Overview({ snapshot, now, actions, onAlarm }: {
  readonly snapshot: AppSnapshot; readonly now: number; readonly actions: Actions; readonly onAlarm: (id: string) => void;
}) {
  const needy = snapshot.jobs.filter((job) => alarmPhases.includes(job.phase));
  const first = needy[0];
  return (
    <>
      {first && (
        <section className="attention-strip" role="alert">
          <span><span aria-hidden="true">! </span>{t.attention.title(needy.length)}</span>
          <button type="button" className="button" onClick={() => onAlarm(first.id)}>{t.attention.show}</button>
        </section>
      )}
      <Hero snapshot={snapshot} now={now} />
      <section aria-labelledby="jobs-title">
        <div className="section-head">
          <div>
            <h2 id="jobs-title" data-screen-heading tabIndex={-1}>{t.jobs.title}</h2>
            <PlanStatus snapshot={snapshot} actions={actions} />
          </div>
          <div className="section-actions">
            <button type="button" className="button" disabled={actions.planLoading} onClick={actions.loadPlan}>
              {snapshot.plan ? t.plan.reload : t.plan.load}
            </button>
            <button type="button" className="button primary" onClick={() => actions.go({ name: "edit", id: null })}>{t.nav.newJob}</button>
          </div>
        </div>
        {snapshot.jobs.length === 0 ? (
          <div className="empty"><p>{t.jobs.empty}</p></div>
        ) : (
          <div className="card-grid">
            {snapshot.jobs.map((job) => <JobCard key={job.id} job={job} actions={actions} onAlarm={onAlarm} />)}
          </div>
        )}
      </section>
    </>
  );
}

function PlanNeeded({ actions }: { readonly actions: Actions }) {
  return (
    <section className="panel" aria-labelledby="plan-needed">
      <h2 id="plan-needed" data-screen-heading tabIndex={-1}>{t.plan.neededTitle}</h2>
      <p className="muted">{t.plan.neededText}</p>
      <div className="editor-actions">
        <button type="button" className="button quiet" onClick={() => actions.go({ name: "overview" })}>{t.editor.cancel}</button>
        <button type="button" className="button primary" disabled={actions.planLoading} onClick={actions.loadPlan}>
          {actions.planLoading ? t.plan.loading : t.plan.load}
        </button>
      </div>
    </section>
  );
}

function Editor({ snapshot, id, actions }: { readonly snapshot: AppSnapshot; readonly id: string | null; readonly actions: Actions }) {
  const existing = id === null ? undefined : snapshot.jobs.find((job) => job.id === id);
  const plan = snapshot.plan?.planPoints ?? [];
  const used = usedPlanPoints(snapshot.jobs, id);
  const [sppId, setSppId] = useState(existing?.sppId ?? plan.find((entry) => !used.has(entry.sppId))?.sppId ?? "");
  const point: PlanPoint | undefined = plan.find((entry) => entry.sppId === sppId);
  const [groups, setGroups] = useState<readonly string[]>(existing?.groups ?? point?.groups.map((group) => group.lv) ?? []);
  const [waitlist, setWaitlist] = useState<"firstChoice" | "none">(existing?.waitlist ?? "firstChoice");
  const [manual, setManual] = useState(existing?.opensAtSource === "manual");
  const [manualValue, setManualValue] = useState("");
  const [problems, setProblems] = useState<readonly ValidationProblem[]>([]);
  const [leadValue, setLeadValue] = useState(leadText(existing?.arrivalOffset));
  const [leadShown, setLeadShown] = useState(false);

  const opensAt = manual ? viennaToUnix(manualValue) : point?.opensAt ?? existing?.opensAt ?? null;
  const lead = parseLead(leadValue);
  const draft: JobDraft = {
    sppId, groups, waitlist, opensAt: manual ? opensAt : null,
    ...(lead.ok && lead.arrivalOffset !== null ? { arrivalOffset: lead.arrivalOffset } : {}),
  };
  const missing = point?.groups.filter((group) => !groups.includes(group.lv)) ?? [];

  const save = async (arm: boolean) => {
    if (!lead.ok) {
      setLeadShown(true);
      return;
    }
    const reply = id === null
      ? await actions.bridge.invoke("job.create", { draft })
      : await actions.bridge.invoke("job.update", { id, draft });
    if (!reply.ok) {
      setProblems(reply.error.code === "guard-failed" ? reply.error.problems : []);
      actions.run(async () => reply);
      return;
    }
    if (arm) {
      actions.arm(reply.value.id);
    }
    actions.go({ name: "overview" });
  };

  const fieldError = (problem: ValidationProblem) => problems.includes(problem) && (
    <p className="field-error" role="alert"><span aria-hidden="true">✕ </span>{t.editor.problems[problem]}</p>
  );

  return (
    <section className="panel editor" aria-labelledby="editor-title">
      <h2 id="editor-title" data-screen-heading tabIndex={-1}>{id === null ? t.editor.titleNew : t.editor.titleEdit}</h2>
      <div className="field">
        <label htmlFor="planpoint">{t.editor.planPoint}</label>
        <select id="planpoint" value={sppId} onChange={(event) => {
          const next = plan.find((entry) => entry.sppId === event.target.value);
          setSppId(event.target.value);
          setGroups(next?.groups.map((group) => group.lv) ?? []);
        }}>
          {plan.length === 0 && <option value="">{t.editor.choosePlanPoint}</option>}
          {existing && !point && <option value={existing.sppId}>{existing.title}</option>}
          {plan.map((entry) => (
            <option key={entry.sppId} value={entry.sppId} disabled={used.has(entry.sppId)}>
              {used.has(entry.sppId) ? `${entry.title} (${t.plan.hasJob})` : entry.title}
            </option>
          ))}
        </select>
        {fieldError("plan-point-missing")}
        {fieldError("plan-point-conflict")}
      </div>

      <fieldset className="field">
        <legend>{t.editor.order}</legend>
        <p className="muted">{t.editor.orderHint}</p>
        <ol className="group-list">
          {groups.map((lv, index) => {
            const info = point?.groups.find((group) => group.lv === lv);
            return (
              <li key={lv} className="group-row">
                <span className="group-rank">{index + 1}.</span>
                <span className="group-lv">{lv}</span>
                <span className="muted group-free">{t.editor.free(info?.free ?? null, info?.capacity ?? null)}</span>
                <span className="group-buttons">
                  <button type="button" className="icon-button" aria-label={t.editor.up(lv)} disabled={index === 0} onClick={() => setGroups(moveItem(groups, index, -1))}>↑</button>
                  <button type="button" className="icon-button" aria-label={t.editor.down(lv)} disabled={index === groups.length - 1} onClick={() => setGroups(moveItem(groups, index, 1))}>↓</button>
                  <button type="button" className="icon-button" aria-label={t.editor.removeGroup(lv)} onClick={() => setGroups(groups.filter((entry) => entry !== lv))}>✕</button>
                </span>
              </li>
            );
          })}
        </ol>
        {missing.length > 0 && (
          <div className="add-groups">
            <span className="muted">{t.editor.addGroup}:</span>
            {missing.map((group) => (
              <button key={group.lv} type="button" className="button quiet" onClick={() => setGroups([...groups, group.lv])}>+ {group.lv}</button>
            ))}
          </div>
        )}
        {fieldError("no-groups")}
      </fieldset>

      <fieldset className="field">
        <legend>{t.editor.waitlist}</legend>
        <label className="choice"><input type="radio" name="waitlist" checked={waitlist === "firstChoice"} onChange={() => setWaitlist("firstChoice")} /> {t.editor.waitlistFirst}</label>
        <label className="choice"><input type="radio" name="waitlist" checked={waitlist === "none"} onChange={() => setWaitlist("none")} /> {t.editor.waitlistNone}</label>
      </fieldset>

      <fieldset className="field">
        <legend>{t.editor.opening}</legend>
        <label className="choice">
          <input type="radio" name="opening" checked={!manual} onChange={() => setManual(false)} />{" "}
          {point?.opensAt ? t.editor.openingFromPage(formatDateTime(point.opensAt)) : t.editor.openingMissing}
        </label>
        <label className="choice">
          <input type="radio" name="opening" checked={manual} onChange={() => setManual(true)} /> {t.editor.openingManual}
        </label>
        {manual && <input type="datetime-local" step="1" aria-label={t.editor.openingManual} value={manualValue} onChange={(event) => setManualValue(event.target.value)} />}
        {fieldError("no-opening")}
      </fieldset>

      <details className="field advanced" open={leadValue !== "" || undefined}>
        <summary>{t.editor.advanced}</summary>
        <label htmlFor="lead">{t.editor.lead}</label>
        <input id="lead" type="text" inputMode="decimal" autoComplete="off" value={leadValue} placeholder={t.editor.leadPlaceholder} aria-describedby="lead-hint"
          aria-invalid={!lead.ok && leadShown} onChange={(event) => setLeadValue(event.target.value)} onBlur={() => setLeadShown(true)} />
        <p id="lead-hint" className="muted">{t.editor.leadHint}</p>
        {!lead.ok && leadShown && (
          <p className="field-error" role="alert"><span aria-hidden="true">✕ </span>{t.editor.leadProblems[lead.issue]}</p>
        )}
      </details>

      <div className="summary" aria-live="polite">
        <h3>{t.editor.summaryTitle}</h3>
        <p>{groups.length === 0 || !point ? t.editor.summaryNone : t.editor.summary(opensAt === null ? null : formatTimeSeconds(opensAt), groups, waitlist)}</p>
      </div>

      <div className="editor-actions">
        <button type="button" className="button quiet" onClick={() => actions.go({ name: "overview" })}>{t.editor.cancel}</button>
        <button type="button" className="button" onClick={() => void save(false)}>{t.editor.save}</button>
        <button type="button" className="button primary" onClick={() => void save(true)}>{t.editor.saveAndArm}</button>
      </div>
    </section>
  );
}

function Timeline({ job, steps }: { readonly job: JobView; readonly steps: readonly TimelineStep[] }) {
  const end = Math.max(...steps.map((step) => step.at), 1);
  const label = (step: TimelineStep) => step.kind === "click" ? t.demo.timeline.click(step.lv ?? "") : t.demo.timeline[step.kind];
  return (
    <>
      <div className="timeline-track" aria-hidden="true">
        <span className="timeline-dot timeline-origin" />
        {steps.map((step) => <span key={step.kind} className="timeline-dot" style={{ left: `${(step.at / end) * 100}%` }} />)}
      </div>
      <ol className="timeline-list">
        <li><span className="timeline-time">{t.result.originTime}</span> {t.result.opening}{job.opensAt !== null && <span className="muted"> · {formatTimeSeconds(job.opensAt)}</span>}</li>
        {steps.map((step) => <li key={step.kind}><span className="timeline-time">{formatRelative(step.at)}</span> {label(step)}</li>)}
      </ol>
      <p className="muted">{t.result.timelineNote}</p>
    </>
  );
}

function Result({ job, actions, timelines }: {
  readonly job: JobView | undefined; readonly actions: Actions; readonly timelines: Readonly<Record<string, readonly TimelineStep[]>> | null;
}) {
  if (!job) {
    return <p className="panel" data-screen-heading tabIndex={-1}>{t.errors["unknown-job"]}</p>;
  }
  const finished = terminalPhases.includes(job.phase);
  const steps = timelines?.[job.id] ?? null;
  return (
    <section className="panel result" aria-labelledby="result-title">
      <p className="muted">{t.result.title}</p>
      <h2 id="result-title" className="result-head" data-screen-heading tabIndex={-1}>
        <StateBadge job={job} /> <span>{job.title}</span>
      </h2>
      {!finished && <p className="muted">{t.result.notFinished}</p>}
      {job.outcome?.lv && <p>{t.jobs.lv(job.outcome.lv)}{job.outcome.position && <> · <strong className="position">{t.jobs.position(job.outcome.position.position, job.outcome.position.total)}</strong></>}</p>}
      {(() => {
        // Bei „unklar“ sagt der Kasten unten dasselbe mit der Handlung; eine Aussage genügt (E-033).
        const notice = job.phase === "UNCLEAR" ? null : cardView(job).notice;
        return notice && <p className={`notice tone-text-${notice.tone}`}>{noticeText(notice.code)}</p>;
      })()}
      <NotRegisteredReason job={job} />
      {job.outcome?.alert && <LpisText alert={job.outcome.alert} />}
      {job.phase === "UNCLEAR" && (
        <div className="notice-box" role="alert">
          <p><strong>{t.result.unclearAction}</strong></p>
          <p className="muted">{t.result.checkNote}</p>
        </div>
      )}
      <h3>{t.result.timeline}</h3>
      {steps === null ? <p className="muted">{t.result.timelineMissing}</p>
        : steps.length === 0 ? <p className="muted">{t.result.noTimeline}</p>
          : <Timeline job={job} steps={steps} />}
      <div className="editor-actions">
        <button type="button" className="button" onClick={() => actions.go({ name: "overview" })}>{t.nav.back}</button>
      </div>
    </section>
  );
}

function History({ snapshot, protocol, actions }: {
  readonly snapshot: AppSnapshot; readonly protocol: readonly ProtocolEntry[]; readonly actions: Actions;
}) {
  const done = historyJobs(snapshot.jobs);
  const title = (id: string | null) => (id === null ? undefined : snapshot.jobs.find((job) => job.id === id)?.title) ?? t.history.general;
  return (
    <>
      <section className="panel" aria-labelledby="history-title">
        <h2 id="history-title" data-screen-heading tabIndex={-1}>{t.history.results}</h2>
        {done.length === 0 ? <p className="muted">{t.history.noResults}</p> : (
          <ul className="history-list">
            {done.map((job) => (
              <li key={job.id} className="history-row">
                <StateBadge job={job} />
                <span className="history-body">
                  <span className="history-title">{job.title}</span>
                  <span className="muted history-meta">
                    {job.opensAt !== null && formatDateTime(job.opensAt)}
                    {job.outcome?.position && <> · {t.jobs.position(job.outcome.position.position, job.outcome.position.total)}</>}
                  </span>
                </span>
                <button type="button" className="button quiet" onClick={() => actions.go({ name: "result", id: job.id })}>{t.jobs.actions.result}</button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="panel" aria-labelledby="protocol-title">
        <h2 id="protocol-title">{t.history.protocol}</h2>
        <p className="muted">{t.history.protocolHint}</p>
        {protocol.length === 0 ? <p className="muted">{t.history.noProtocol}</p> : (
          <ol className="protocol" aria-live="polite">
            {protocol.map((entry, index) => (
              <li key={`${entry.at}-${index}`} className={`protocol-row level-${entry.level}`}>
                <span className="timeline-time">{formatTimeSeconds(entry.at)}</span>
                <span className="protocol-body">
                  <span className="protocol-head">
                    <span className={`protocol-level tone-text-${entry.level === "alarm" ? "danger" : "neutral"}`}>
                      {entry.level === "alarm" && <span aria-hidden="true">! </span>}{t.history.levels[entry.level]}
                    </span>
                    <span className="muted"> · </span>
                    <span className="protocol-job">{title(entry.jobId)}</span>
                  </span>
                  <span className="protocol-text">{noticeText(entry.code)}</span>
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </>
  );
}

type DryRunState =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly run: number; readonly runs: number }
  | { readonly kind: "done"; readonly summary: DryRunSummary; readonly file: string }
  | { readonly kind: "failed" }
  | { readonly kind: "busy" };

const ms = (value: number) => `${value.toFixed(1).replace(".", ",")} ms`;

function DryRun({ port, demo }: { readonly port: DryRunPort | null; readonly demo: boolean }) {
  const [state, setState] = useState<DryRunState>({ kind: "idle" });
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const start = async () => {
    if (!port) return;
    setState({ kind: "running", run: 0, runs: dryRunDefaults.runs });
    const reply = await port.start(dryRunDefaults, (event) => {
      if (!alive.current) return;
      if (event.type === "progress") setState({ kind: "running", run: event.run, runs: event.runs });
      else if (event.type === "finished") setState({ kind: "done", summary: event.summary, file: event.file });
      else setState({ kind: "failed" });
    });
    if (!reply.ok && alive.current) setState(reply.error.code === "busy" ? { kind: "busy" } : { kind: "failed" });
  };
  const running = state.kind === "running";
  return (
    <section className="panel" aria-labelledby="dryrun-title">
      <h2 id="dryrun-title">{t.settings.dryRun.title}</h2>
      <p>{t.settings.dryRun.text}</p>
      <div className="editor-actions">
        <button type="button" className="button primary" disabled={!port || running} aria-describedby={port ? undefined : "dryrun-unavailable"}
          onClick={() => void start()}>
          {t.settings.dryRun.start}
        </button>
      </div>
      {!port && <p id="dryrun-unavailable" className="muted">{t.settings.dryRun.unavailable}</p>}
      <div aria-live="polite">
        {running && (
          <>
            <p>{t.settings.dryRun.running(state.run, state.runs)}</p>
            <progress className="progress" max={state.runs} value={state.run} aria-label={t.settings.dryRun.running(state.run, state.runs)} />
          </>
        )}
        {state.kind === "done" && (
          <div className={`notice-box ${state.summary.passed ? "tone-box-success" : "tone-box-danger"}`}>
            <p><strong><span aria-hidden="true">{state.summary.passed ? "✓ " : "✕ "}</span>
              {state.summary.passed ? t.settings.dryRun.passed(state.summary.withinLimit, state.summary.runs)
                : t.settings.dryRun.missed(state.summary.withinLimit, state.summary.runs)}</strong></p>
            <p className="tabular">{t.settings.dryRun.numbers(ms(state.summary.medianMs), ms(state.summary.maxMs))}</p>
            <p>{t.settings.dryRun.saved(state.file)}</p>
            {demo && <p className="muted">{t.settings.dryRun.demoNote}</p>}
          </div>
        )}
        {state.kind === "failed" && <p className="notice tone-text-danger" role="alert">{t.settings.dryRun.failed}</p>}
        {state.kind === "busy" && <p className="notice tone-text-neutral">{t.settings.dryRun.busy}</p>}
      </div>
    </section>
  );
}

/** Testalarm (AC-16 Unterkriterium): Der Host spielt Benachrichtigung, Fenster nach vorn und Ton einmal ab. */
function TestAlarm({ bridge }: { readonly bridge: AppBridge }) {
  const [state, setState] = useState<"idle" | "sent" | "failed">("idle");
  const start = () => {
    bridge.invoke("alarm.test", {}).then((reply) => setState(reply.ok ? "sent" : "failed"), () => setState("failed"));
  };
  return (
    <section className="panel" aria-labelledby="test-alarm-title">
      <h2 id="test-alarm-title">{t.settings.testAlarm.title}</h2>
      <p>{t.settings.testAlarm.text}</p>
      <div className="editor-actions">
        <button type="button" className="button" onClick={start}>{t.settings.testAlarm.start}</button>
      </div>
      {/* Der Statusbereich steht immer im DOM (Bildschirmleser), ist aber ohne Inhalt leer und ohne Abstand. */}
      <div role="status">
        {state === "sent" && <p className="muted">{t.settings.testAlarm.sent}</p>}
        {state === "failed" && <p className="tone-text-danger"><span aria-hidden="true">! </span>{t.settings.testAlarm.failed}</p>}
      </div>
    </section>
  );
}

/** LB-OBS1 (D-284): Ordner mit den Protokolldateien öffnen (S-03); der Host öffnet ihn mit `shell.openPath`. */
function LogFolder({ bridge }: { readonly bridge: AppBridge }) {
  const [failed, setFailed] = useState(false);
  const open = () => {
    bridge.invoke("app.openLogFolder", {}).then((reply) => setFailed(!reply.ok), () => setFailed(true));
  };
  return (
    <section className="panel" aria-labelledby="log-folder-title">
      <h2 id="log-folder-title">{t.settings.logFolder.title}</h2>
      <p>{t.settings.logFolder.text}</p>
      <div className="editor-actions">
        <button type="button" className="button" onClick={open}>{t.settings.logFolder.open}</button>
      </div>
      <div role="status">
        {failed && <p className="tone-text-danger"><span aria-hidden="true">! </span>{t.settings.logFolder.failed}</p>}
      </div>
    </section>
  );
}

/** Strom- und Netzhinweise (AC-14) über allen Screens; Symbol und Text, nie nur Farbe. */
function PowerNotices({ codes }: { readonly codes: readonly PowerCode[] }) {
  if (codes.length === 0) return null;
  return (
    <ul className="power-notices" aria-label={t.powerLabel} role="status">
      {codes.map((code) => (
        <li key={code} className={`power-notice ${code === "network-back" ? "power-ok" : "power-warning"}`}>
          <span aria-hidden="true">{code === "network-back" ? "✓ " : "⚠ "}</span>{t.power[code]}
        </li>
      ))}
    </ul>
  );
}

function Settings({ theme, setTheme, dryRun, demo, bridge }: {
  readonly theme: ThemeChoice; readonly setTheme: (choice: ThemeChoice) => void; readonly dryRun: DryRunPort | null; readonly demo: boolean;
  readonly bridge: AppBridge;
}) {
  return (
    <>
      <section className="panel" aria-labelledby="settings-title">
        <h2 id="settings-title" data-screen-heading tabIndex={-1}>{t.settings.title}</h2>
        <fieldset className="field">
          <legend>{t.settings.appearance}</legend>
          <p className="muted">{t.settings.appearanceHint}</p>
          <div className="segmented">
            {(["system", "light", "dark"] as const).map((choice) => (
              <label key={choice} className="choice">
                <input type="radio" name="theme" checked={theme === choice} onChange={() => setTheme(choice)} /> {t.theme[choice]}
              </label>
            ))}
          </div>
        </fieldset>
      </section>
      <TestAlarm bridge={bridge} />
      <LogFolder bridge={bridge} />
      <DryRun port={dryRun} demo={demo} />
    </>
  );
}

function Alarm({ job, actions, close }: { readonly job: JobView; readonly actions: Actions; readonly close: () => void }) {
  const code = job.lastNotice?.code ?? (job.attention ? attentionCode(job.attention.reason) : null);
  return (
    <div className="alarm-layer">
      <section className="alarm" role="alertdialog" aria-modal="true" aria-labelledby="alarm-title" aria-describedby="alarm-text">
        <p className="alarm-symbol" aria-hidden="true">!</p>
        <h2 id="alarm-title">{t.alarm.title}</h2>
        <p className="alarm-job">{job.title} · <StateBadge job={job} /></p>
        {code && <p id="alarm-text" className="alarm-text">{noticeText(code)}</p>}
        {job.outcome?.alert && <LpisText alert={job.outcome.alert} />}
        <div className="editor-actions">
          {job.attention?.reason === "login" && <button type="button" className="button primary" onClick={() => { actions.run(() => actions.bridge.invoke("session.openLogin", {})); close(); }}>{t.session.openLogin}</button>}
          {terminalPhases.includes(job.phase) && <button type="button" className="button primary" onClick={() => { close(); actions.go({ name: "result", id: job.id }); }}>{t.jobs.actions.result}</button>}
          {job.phase === "MISSED" && <button type="button" className="button primary" onClick={() => { actions.run(() => actions.bridge.invoke("job.runNow", { id: job.id })); close(); }}>{t.jobs.actions.runNow}</button>}
          <button type="button" className="button" autoFocus onClick={close}>{t.alarm.acknowledge}</button>
        </div>
      </section>
    </div>
  );
}

export interface AppProps {
  readonly bridge: AppBridge;
  /** Uhr der Oberfläche in Unix-Sekunden (PC-Zeit); der Countdown rechnet mit `clock.serverOffset`. */
  readonly clock: () => number;
  readonly initialScreen?: Screen;
  readonly initialAlarm?: string | null;
  readonly frozen?: boolean;
  /** Vorgabe aus der Adresse (Fotos); sonst gilt die gemerkte Wahl. */
  readonly theme?: ThemeChoice | null;
  /** Klickdummy: Kennzeichen „Demo-Daten“. */
  readonly draft?: boolean;
  /** Zeitstrahlen je Auftrag; `null`, solange der Host keine liefert. */
  readonly timelines?: Readonly<Record<string, readonly TimelineStep[]>> | null;
  /** Trockenlauf mit Messexport; `null`, solange der Host ihn nicht anbietet. */
  readonly dryRun?: DryRunPort | null;
  /** Wird gerufen, wenn der Startzustand nicht geladen werden kann (z. B. Host nicht angeschlossen). */
  readonly onUnavailable?: () => void;
  /** Ton der Alarm-Politik (Standard: WebAudio); Tests geben eine Nachbildung. */
  readonly sound?: SoundPlayer;
}

export function App({
  bridge, clock, initialScreen = { name: "overview" }, initialAlarm = null, frozen = false, theme: initialTheme = null,
  draft = false, timelines = null, dryRun = null, onUnavailable, sound,
}: AppProps) {
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [alarm, setAlarm] = useState<string | null>(initialAlarm);
  const [message, setMessage] = useState<string | null>(null);
  const [protocol, setProtocol] = useState<readonly ProtocolEntry[]>([]);
  const [planLoading, setPlanLoading] = useState(false);
  const [power, setPower] = useState<readonly PowerCode[]>([]);
  const player = useMemo(() => sound ?? createSoundPlayer(), [sound]);
  const [theme, setTheme] = useTheme(initialTheme);
  const now = useNow(clock, frozen);
  const firstScreen = useRef(true);
  const snapshotRef = useRef<AppSnapshot | null>(null);
  snapshotRef.current = snapshot;

  useEffect(() => {
    let alive = true;
    const stop = bridge.subscribe((event) => {
      if (event.type === "alarm.sound") {
        if (event.sound === null) player.stop();
        else player.play(event.sound);
        return;
      }
      if (event.type === "power.changed") {
        setPower((current) => applyPower(current, event));
        return;
      }
      setProtocol((current) => appendProtocol(current, event, clock()));
      const current = snapshotRef.current;
      const target = current && alarmTarget(current, event);
      if (target) setAlarm(target);
      setSnapshot((latest) => latest && applyEvent(latest, event));
    });
    bridge.invoke("app.snapshot", {}).then((reply) => {
      if (!alive) return;
      if (reply.ok) setSnapshot(reply.value);
      else onUnavailable?.();
    }, () => {
      if (alive) onUnavailable?.();
    });
    return () => {
      alive = false;
      stop();
      player.stop();
    };
  }, [bridge, clock, onUnavailable, player]);

  // „Verbindung wieder da“ ist ein einmaliger Hinweis und verschwindet nach kurzer Zeit.
  useEffect(() => {
    if (!power.includes("network-back")) return;
    const timer = window.setTimeout(() => setPower((current) => applyPower(current, { type: "power.changed", kind: "clear", code: "network-back" })), 10_000);
    return () => window.clearTimeout(timer);
  }, [power]);

  // Nach einem Screenwechsel den Fokus auf die Überschrift legen (Tastatur und Bildschirmleser).
  useEffect(() => {
    if (firstScreen.current) {
      firstScreen.current = false;
      return;
    }
    document.querySelector<HTMLElement>("[data-screen-heading]")?.focus();
  }, [screen]);

  const run = useCallback((action: () => Promise<Reply>) => {
    action().then(
      (reply) => setMessage(reply.ok || !reply.error ? null : t.errors[reply.error.code]),
      () => setMessage(t.errors.unavailable),
    );
  }, []);
  // D-250 F5: nur ID und gezeigte Fassung. Eine nötige Bestätigung holt der Hauptprozess selbst (nativer Dialog).
  const arm = useCallback((id: string) => {
    const revision = snapshotRef.current?.jobs.find((job) => job.id === id)?.revision;
    run(() => bridge.invoke("job.arm", revision === undefined ? { id } : { id, revision }));
  }, [bridge, run]);
  const go = useCallback((next: Screen) => {
    setScreen(next);
    window.scrollTo({ top: 0 });
  }, []);
  const loadPlan = useCallback(() => {
    setPlanLoading(true);
    bridge.invoke("plan.load", {}).then((reply) => {
      setPlanLoading(false);
      if (reply.ok) {
        setSnapshot((current) => current && { ...current, plan: reply.value });
        setMessage(null);
      } else {
        setMessage(t.errors[reply.error.code]);
      }
    }, () => {
      setPlanLoading(false);
      setMessage(t.errors.unavailable);
    });
  }, [bridge]);
  const actions = useMemo<Actions>(() => ({ run, arm, bridge, go, loadPlan, planLoading }), [run, arm, bridge, go, loadPlan, planLoading]);

  if (!snapshot) {
    return null;
  }
  const alarmJob = alarm === null ? undefined : snapshot.jobs.find((job) => job.id === alarm);
  const needy = snapshot.jobs.filter((job) => alarmPhases.includes(job.phase)).length;
  // Der Alarm liegt neben dem `inert`-Bereich, damit nur er bedienbar bleibt.
  return (
    <>
      <div className="app" inert={alarmJob ? true : undefined}>
        <StatusBar snapshot={snapshot} actions={actions} draft={draft} />
        <Navigation screen={screen} go={go} needy={needy} />
        <PowerNotices codes={power} />
        <main className="content">
          <p className="message" role="status">{message}</p>
          {screen.name === "overview" && <Overview snapshot={snapshot} now={now} actions={actions} onAlarm={setAlarm} />}
          {screen.name === "edit" && (snapshot.plan === null && screen.id === null
            // Ohne Studienplan gibt es keine Planpunkte; der Editor startet erst danach mit dessen Werten.
            ? <PlanNeeded actions={actions} />
            : <Editor key={screen.id ?? "new"} snapshot={snapshot} id={screen.id} actions={actions} />)}
          {screen.name === "result" && <Result job={snapshot.jobs.find((job) => job.id === screen.id)} actions={actions} timelines={timelines} />}
          {screen.name === "history" && <History snapshot={snapshot} protocol={protocol} actions={actions} />}
          {screen.name === "settings" && <Settings theme={theme} setTheme={setTheme} dryRun={dryRun} demo={draft} bridge={bridge} />}
        </main>
      </div>
      {alarmJob && <Alarm job={alarmJob} actions={actions} close={() => {
        // Jede Handlung im Alarm bestätigt ihn (AC-16): Der Host stoppt den Wiederholungston, wenn keiner mehr offen ist.
        void bridge.invoke("alarm.acknowledge", { jobId: alarmJob.id }).catch(() => undefined);
        setAlarm(null);
      }} />}
    </>
  );
}
