import { useCallback, useEffect, useMemo, useState } from "react";
import type { JobPhase, ValidationProblem } from "../../core/engine/job-machine.js";
import type {
  AppBridge, AppCommandError, AppEvent, AppSnapshot, JobDraft, JobView, PlanPoint,
} from "../../shared/app-bridge.js";
import { demoNow } from "../demo-bridge.js";
import { texts } from "../texte.js";
import { demoTimelines } from "./demo-zusatz.js";
import { entwurfTexte as t } from "./entwurf-texte.js";
import {
  attentionCode, formatCountdown, formatDateTime, formatOffset, formatRelative, formatTime, formatTimeSeconds,
  noticeText, phaseLook, spokenCountdown,
} from "./format.js";

export type Screen =
  | { readonly name: "overview" }
  | { readonly name: "edit"; readonly id: string | null }
  | { readonly name: "result"; readonly id: string };

type ThemeChoice = "system" | "light" | "dark";

const activePhases: readonly JobPhase[] = ["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "RECOVERING"];
const armedPhases: readonly JobPhase[] = ["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC"];
const terminalPhases: readonly JobPhase[] = ["REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED", "GAVE_UP", "UNCLEAR"];
const alarmPhases: readonly JobPhase[] = ["NEEDS_ATTENTION", "MISSED", "UNCLEAR"];

function apply(snapshot: AppSnapshot, event: AppEvent): AppSnapshot {
  switch (event.type) {
    case "job.changed": {
      const exists = snapshot.jobs.some((job) => job.id === event.job.id);
      return { ...snapshot, jobs: exists ? snapshot.jobs.map((job) => job.id === event.job.id ? event.job : job) : [...snapshot.jobs, event.job] };
    }
    case "job.removed":
      return { ...snapshot, jobs: snapshot.jobs.filter((job) => job.id !== event.id) };
    case "limits.changed":
      return { ...snapshot, limits: event.limits };
    case "session.changed":
      return { ...snapshot, session: event.session };
    case "plan.updated":
      return { ...snapshot, plan: event.plan };
    case "clock.changed":
      return { ...snapshot, clock: { ...event.clock, serverOffset: event.serverOffset } };
    case "notify":
    case "job.finished":
      return snapshot;
  }
}

/** Demo-Uhr: fest für Fotos, sonst ab dem Demo-Zeitpunkt laufend (10 Hz). */
function useDemoNow(frozen: boolean): number {
  const [now, setNow] = useState(demoNow);
  useEffect(() => {
    if (frozen) {
      return;
    }
    const start = performance.now();
    const timer = window.setInterval(() => setNow(demoNow + (performance.now() - start) / 1000), 100);
    return () => window.clearInterval(timer);
  }, [frozen]);
  return now;
}

function useTheme(initial: ThemeChoice): [ThemeChoice, (choice: ThemeChoice) => void] {
  const [choice, setChoice] = useState<ThemeChoice>(initial);
  useEffect(() => {
    if (choice === "system") {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = choice;
    }
  }, [choice]);
  return [choice, setChoice];
}

function StateBadge({ phase }: { readonly phase: JobPhase }) {
  const look = phaseLook[phase];
  return (
    <span className={`badge tone-${look.tone}`}>
      <span className="badge-symbol" aria-hidden="true">{look.symbol}</span>
      {t.phases[phase]}
    </span>
  );
}

function Brand() {
  return (
    <div className="brand">
      <svg className="brand-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="13.5" r="8" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M12 13.5V9M10 2.5h4M18.5 6.5l1.5-1.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <span className="brand-name">{t.brand}</span>
      <span className="draft-badge">{t.draftBadge}</span>
    </div>
  );
}

interface Actions {
  readonly run: (action: () => Promise<{ ok: boolean; error?: AppCommandError }>) => void;
  readonly bridge: AppBridge;
  readonly go: (screen: Screen) => void;
}

function StatusBar({ snapshot, actions, theme, setTheme }: {
  readonly snapshot: AppSnapshot; readonly actions: Actions; readonly theme: ThemeChoice; readonly setTheme: (choice: ThemeChoice) => void;
}) {
  const { session, clock } = snapshot;
  const loggedIn = session.phase === "LOGGED_IN";
  const sessionText = loggedIn && session.since !== null ? t.session.LOGGED_IN(formatTime(session.since)) : session.phase === "LOGGED_IN" ? t.session.UNKNOWN : t.session[session.phase];
  const hidden = clock.warnings.length - clock.visible.length;
  return (
    <header className="topbar">
      <Brand />
      <div className="status-row">
        <span className={`pill tone-${loggedIn ? "success" : "attention"}`}>
          <span aria-hidden="true">{loggedIn ? "✓" : "!"}</span> {sessionText}
        </span>
        {!loggedIn && (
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
        <label className="theme-switch">
          <span className="visually-hidden">{t.theme.label}</span>
          <select value={theme} onChange={(event) => setTheme(event.target.value as ThemeChoice)}>
            <option value="system">{t.theme.system}</option>
            <option value="light">{t.theme.light}</option>
            <option value="dark">{t.theme.dark}</option>
          </select>
        </label>
      </div>
      {clock.visible.length > 0 && (
        <ul className="clock-warnings">
          {clock.visible.map((warning) => <li key={warning}>{texts.clock.warnings[warning]}</li>)}
        </ul>
      )}
    </header>
  );
}

function Hero({ snapshot, now }: { readonly snapshot: AppSnapshot; readonly now: number }) {
  const upcoming = snapshot.jobs
    .filter((job) => armedPhases.includes(job.phase) && job.opensAt !== null && job.opensAt > now)
    .map((job) => job.opensAt as number);
  if (upcoming.length === 0) {
    return (
      <section className="hero" aria-labelledby="hero-title">
        <h2 id="hero-title" className="hero-label">{t.hero.label}</h2>
        <p className="hero-none">{t.hero.none}</p>
        <p className="muted">{t.hero.noneHint}</p>
      </section>
    );
  }
  const next = Math.min(...upcoming);
  const armed = upcoming.filter((value) => value === next).length;
  const used = snapshot.limits.openings.find((opening) => opening.opensAt === next)?.jobs ?? armed;
  const max = snapshot.limits.maxJobsPerOpening;
  const remaining = next - (now + (snapshot.clock.serverOffset ?? 0));
  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-main">
        <h2 id="hero-title" className="hero-label">{t.hero.label}</h2>
        <p className="countdown" aria-hidden="true">{formatCountdown(remaining)}</p>
        <p className="visually-hidden">{t.hero.countdownLabel(spokenCountdown(remaining))}</p>
        <p className="hero-armed">{t.hero.armed(armed)}</p>
      </div>
      <div className="hero-side">
        <p className="hero-time">{formatDateTime(next)} <span className="muted">({t.hero.viennaTime})</span></p>
        <div className="meter" role="img" aria-label={t.hero.limit(used, max)}>
          {Array.from({ length: max }, (_, index) => <span key={index} className={index < used ? "meter-on" : "meter-off"} />)}
        </div>
        <p className="muted">{t.hero.limit(used, max)}</p>
        {used >= max && <p className="limit-reached"><span aria-hidden="true">■ </span>{t.hero.limitReached}</p>}
        <p className="muted hero-hint"><span aria-hidden="true">⚠ </span>{t.hero.hint}</p>
      </div>
    </section>
  );
}

function JobCard({ job, actions, onAlarm }: { readonly job: JobView; readonly actions: Actions; readonly onAlarm: (id: string) => void }) {
  const look = phaseLook[job.phase];
  const invoke = actions.bridge.invoke.bind(actions.bridge);
  const notice = job.lastNotice ? noticeText(job.lastNotice.code) : job.attention ? noticeText(attentionCode(job.attention.reason)) : null;
  const canRunNow = job.phase === "MISSED" || (job.phase === "NEEDS_ATTENTION" && job.attention?.reason === "started-too-late");
  return (
    <article className={`card tone-edge-${look.tone}`} aria-labelledby={`job-${job.id}`}>
      <div className="card-head">
        <h3 id={`job-${job.id}`} className="card-title">{job.title}</h3>
        <StateBadge phase={job.phase} />
      </div>
      <p className="card-groups">
        {job.groups.length > 0 ? job.groups.join(" › ") : <span className="muted">{t.jobs.noGroups}</span>}
        <span className="muted"> · {t.jobs.waitlist[job.waitlist]}</span>
      </p>
      <p className="card-meta">
        {job.opensAt === null ? t.jobs.openingUnknown
          : <>{t.jobs.opening} {formatDateTime(job.opensAt)}{job.opensAtSource && <span className="muted"> · {t.jobs.openingSource[job.opensAtSource]}</span>}</>}
      </p>
      {job.immediate && <p className="card-meta">▶ {t.jobs.immediate}</p>}
      {job.outcome && (
        <div className="card-outcome">
          {job.outcome.lv && <span>{t.jobs.lv(job.outcome.lv)}</span>}
          {job.outcome.position && <strong className="position">{t.jobs.position(job.outcome.position.position, job.outcome.position.total)}</strong>}
        </div>
      )}
      {job.outcome?.alert && (
        <blockquote className="lpis-text"><span className="lpis-label">{t.jobs.lpisSays}</span> „{job.outcome.alert}“</blockquote>
      )}
      {notice && (
        <p className={`notice level-${job.lastNotice?.level ?? "alarm"}`} role={job.lastNotice?.level === "alarm" ? "alert" : undefined}>
          {notice}
        </p>
      )}
      {job.hints.map((hint) => <p key={hint} className="hint"><span aria-hidden="true">⚠ </span>{t.jobs.hints[hint]}</p>)}
      <div className="card-actions">
        {canRunNow && <button type="button" className="button primary" onClick={() => actions.run(() => invoke("job.runNow", { id: job.id }))}>{t.jobs.actions.runNow}</button>}
        {job.phase === "READY" && !job.hints.includes("opening-full") && (
          <button type="button" className="button primary" onClick={() => actions.run(() => invoke("job.arm", { id: job.id }))}>{t.jobs.actions.arm}</button>
        )}
        {job.phase === "NEEDS_ATTENTION" && job.attention?.reason === "login" && (
          <button type="button" className="button primary" onClick={() => actions.run(() => invoke("session.openLogin", {}))}>{t.session.openLogin}</button>
        )}
        {armedPhases.includes(job.phase) && <button type="button" className="button" onClick={() => actions.run(() => invoke("job.disarm", { id: job.id }))}>{t.jobs.actions.disarm}</button>}
        {(job.phase === "FIRING" || job.phase === "RECOVERING") && <button type="button" className="button danger" onClick={() => actions.run(() => invoke("job.stop", { id: job.id }))}>{t.jobs.actions.stop}</button>}
        {terminalPhases.includes(job.phase) && <button type="button" className="button" onClick={() => actions.go({ name: "result", id: job.id })}>{t.jobs.actions.result}</button>}
        {alarmPhases.includes(job.phase) && <button type="button" className="button quiet" onClick={() => onAlarm(job.id)}>{t.attention.show}</button>}
        {["DRAFT", "READY", "NEEDS_ATTENTION"].includes(job.phase) && <button type="button" className="button quiet" onClick={() => actions.go({ name: "edit", id: job.id })}>{t.jobs.actions.edit}</button>}
        {!activePhases.includes(job.phase) && <button type="button" className="button quiet" onClick={() => actions.run(() => invoke("job.delete", { id: job.id }))}>{t.jobs.actions.remove}</button>}
      </div>
    </article>
  );
}

function Overview({ snapshot, now, actions, onAlarm }: {
  readonly snapshot: AppSnapshot; readonly now: number; readonly actions: Actions; readonly onAlarm: (id: string) => void;
}) {
  const needy = snapshot.jobs.filter((job) => alarmPhases.includes(job.phase));
  return (
    <>
      {needy.length > 0 && (
        <section className="attention-strip" role="alert">
          <span><span aria-hidden="true">! </span>{t.attention.title(needy.length)}</span>
          <button type="button" className="button" onClick={() => onAlarm(needy[0].id)}>{t.attention.show}</button>
        </section>
      )}
      <Hero snapshot={snapshot} now={now} />
      <section aria-labelledby="jobs-title">
        <div className="section-head">
          <h2 id="jobs-title">{t.jobs.title}</h2>
          <button type="button" className="button primary" onClick={() => actions.go({ name: "edit", id: null })}>{t.nav.newJob}</button>
        </div>
        {snapshot.jobs.length === 0 ? (
          <div className="empty">
            <p>{t.jobs.empty}</p>
            <button type="button" className="button" onClick={() => actions.run(() => actions.bridge.invoke("plan.load", {}))}>{t.jobs.loadPlan}</button>
          </div>
        ) : (
          <div className="card-grid">
            {snapshot.jobs.map((job) => <JobCard key={job.id} job={job} actions={actions} onAlarm={onAlarm} />)}
          </div>
        )}
      </section>
    </>
  );
}

/** Wiener Ortszeit „JJJJ-MM-TTTHH:MM“ → Unix-Sekunden. */
function viennaToUnix(local: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!match) {
    return null;
  }
  const [, y, mo, d, h, mi, s] = match.map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi, s || 0) / 1000;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(guess * 1000));
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  const shown = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second")) / 1000;
  return guess - (shown - guess);
}

function Editor({ snapshot, id, actions }: { readonly snapshot: AppSnapshot; readonly id: string | null; readonly actions: Actions }) {
  const existing = id === null ? undefined : snapshot.jobs.find((job) => job.id === id);
  const plan = snapshot.plan?.planPoints ?? [];
  const [sppId, setSppId] = useState(existing?.sppId ?? plan[0]?.sppId ?? "");
  const point: PlanPoint | undefined = plan.find((entry) => entry.sppId === sppId);
  const [groups, setGroups] = useState<readonly string[]>(existing?.groups ?? point?.groups.map((group) => group.lv) ?? []);
  const [waitlist, setWaitlist] = useState<"firstChoice" | "none">(existing?.waitlist ?? "firstChoice");
  const [manual, setManual] = useState(existing?.opensAtSource === "manual");
  const [manualValue, setManualValue] = useState("");
  const [problems, setProblems] = useState<readonly ValidationProblem[]>([]);

  const opensAt = manual ? viennaToUnix(manualValue) : point?.opensAt ?? existing?.opensAt ?? null;
  const draft: JobDraft = { sppId, groups, waitlist, opensAt: manual ? opensAt : null };
  const move = (index: number, delta: number) => {
    const next = [...groups];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    setGroups(next);
  };
  const missing = point?.groups.filter((group) => !groups.includes(group.lv)) ?? [];

  const save = async (arm: boolean) => {
    const reply = id === null
      ? await actions.bridge.invoke("job.create", { draft })
      : await actions.bridge.invoke("job.update", { id, draft });
    if (!reply.ok) {
      setProblems(reply.error.code === "guard-failed" ? reply.error.problems : []);
      actions.run(async () => reply);
      return;
    }
    if (arm) {
      actions.run(() => actions.bridge.invoke("job.arm", { id: reply.value.id }));
    }
    actions.go({ name: "overview" });
  };

  const fieldError = (problem: ValidationProblem) => problems.includes(problem) && (
    <p className="field-error" role="alert"><span aria-hidden="true">✕ </span>{t.editor.problems[problem]}</p>
  );

  return (
    <section className="panel editor" aria-labelledby="editor-title">
      <h2 id="editor-title">{id === null ? t.editor.titleNew : t.editor.titleEdit}</h2>
      <div className="field">
        <label htmlFor="planpoint">{t.editor.planPoint}</label>
        <select id="planpoint" value={sppId} onChange={(event) => {
          const next = plan.find((entry) => entry.sppId === event.target.value);
          setSppId(event.target.value);
          setGroups(next?.groups.map((group) => group.lv) ?? []);
        }}>
          {plan.length === 0 && <option value="">{t.editor.choosePlanPoint}</option>}
          {existing && !point && <option value={existing.sppId}>{existing.title}</option>}
          {plan.map((entry) => <option key={entry.sppId} value={entry.sppId}>{entry.title}</option>)}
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
                  <button type="button" className="icon-button" aria-label={t.editor.up(lv)} disabled={index === 0} onClick={() => move(index, -1)}>↑</button>
                  <button type="button" className="icon-button" aria-label={t.editor.down(lv)} disabled={index === groups.length - 1} onClick={() => move(index, 1)}>↓</button>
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

function Result({ job, actions }: { readonly job: JobView | undefined; readonly actions: Actions }) {
  if (!job) {
    return <p className="panel">{t.errors["unknown-job"]}</p>;
  }
  const steps = demoTimelines[job.id] ?? [];
  const end = Math.max(...steps.map((step) => step.at), 1);
  const label = (step: (typeof steps)[number]) => step.kind === "click" ? t.demo.timeline.click(step.lv ?? "") : t.demo.timeline[step.kind];
  return (
    <section className="panel result" aria-labelledby="result-title">
      <p className="muted">{t.result.title}</p>
      <h2 id="result-title" className="result-head">
        <StateBadge phase={job.phase} /> <span>{job.title}</span>
      </h2>
      {job.outcome?.lv && <p>{t.jobs.lv(job.outcome.lv)}{job.outcome.position && <> · <strong className="position">{t.jobs.position(job.outcome.position.position, job.outcome.position.total)}</strong></>}</p>}
      {job.lastNotice && <p className={`notice level-${job.lastNotice.level}`}>{noticeText(job.lastNotice.code)}</p>}
      {job.outcome?.alert && <blockquote className="lpis-text"><span className="lpis-label">{t.jobs.lpisSays}</span> „{job.outcome.alert}“</blockquote>}
      {job.phase === "UNCLEAR" && <p className="notice level-alarm" role="alert"><strong>{t.result.unclearAction}</strong></p>}
      <h3>{t.result.timeline}</h3>
      {steps.length === 0 ? <p className="muted">{t.result.noTimeline}</p> : (
        <>
          <div className="timeline-track" aria-hidden="true">
            <span className="timeline-dot timeline-origin" style={{ left: "0%" }} />
            {steps.map((step) => <span key={step.kind} className="timeline-dot" style={{ left: `${(step.at / end) * 100}%` }} />)}
          </div>
          <ol className="timeline-list">
            <li><span className="timeline-time">0 ms</span> {t.result.opening}{job.opensAt !== null && <span className="muted"> · {formatTimeSeconds(job.opensAt)}</span>}</li>
            {steps.map((step) => <li key={step.kind}><span className="timeline-time">{formatRelative(step.at)}</span> {label(step)}</li>)}
          </ol>
          <p className="muted">{t.result.timelineNote}</p>
        </>
      )}
      <div className="editor-actions">
        <button type="button" className="button quiet" onClick={() => actions.go({ name: "overview" })}>{t.nav.back}</button>
        <button type="button" className="button primary" title={t.result.checkNote}>{t.result.check}</button>
      </div>
    </section>
  );
}

function Alarm({ job, actions, close }: { readonly job: JobView; readonly actions: Actions; readonly close: () => void }) {
  const notice = job.lastNotice ? noticeText(job.lastNotice.code) : job.attention ? noticeText(attentionCode(job.attention.reason)) : null;
  return (
    <div className="alarm-layer">
      <section className="alarm" role="alertdialog" aria-modal="true" aria-labelledby="alarm-title" aria-describedby="alarm-text">
        <p className="alarm-symbol" aria-hidden="true">!</p>
        <h2 id="alarm-title">{t.alarm.title}</h2>
        <p className="alarm-job">{job.title} · <StateBadge phase={job.phase} /></p>
        {notice && <p id="alarm-text" className="alarm-text">{notice}</p>}
        {job.outcome?.alert && <blockquote className="lpis-text"><span className="lpis-label">{t.jobs.lpisSays}</span> „{job.outcome.alert}“</blockquote>}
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
  readonly initialScreen: Screen;
  readonly initialAlarm: string | null;
  readonly frozen: boolean;
  readonly theme: ThemeChoice;
}

export function EntwurfApp({ bridge, initialScreen, initialAlarm, frozen, theme: initialTheme }: AppProps) {
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [alarm, setAlarm] = useState<string | null>(initialAlarm);
  const [message, setMessage] = useState<string | null>(null);
  const [theme, setTheme] = useTheme(initialTheme);
  const now = useDemoNow(frozen);

  useEffect(() => {
    let alive = true;
    const stop = bridge.subscribe((event) => {
      setSnapshot((current) => current && apply(current, event));
      if (event.type === "notify" && event.notice.level === "alarm") {
        setMessage(noticeText(event.notice.code));
      }
    });
    void bridge.invoke("app.snapshot", {}).then((reply) => {
      if (alive && reply.ok) {
        setSnapshot(reply.value);
      }
    });
    return () => {
      alive = false;
      stop();
    };
  }, [bridge]);

  const run = useCallback((action: () => Promise<{ ok: boolean; error?: AppCommandError }>) => {
    void action().then((reply) => setMessage(reply.ok || !reply.error ? null : t.errors[reply.error.code]));
  }, []);
  const go = useCallback((next: Screen) => {
    setScreen(next);
    window.scrollTo({ top: 0 });
  }, []);
  const actions = useMemo<Actions>(() => ({ run, bridge, go }), [run, bridge, go]);

  if (!snapshot) {
    return null;
  }
  const alarmJob = alarm === null ? undefined : snapshot.jobs.find((job) => job.id === alarm);
  // Der Alarm liegt neben dem `inert`-Bereich, damit nur er bedienbar bleibt.
  return (
    <>
    <div className="app" inert={alarmJob ? true : undefined}>
      <StatusBar snapshot={snapshot} actions={actions} theme={theme} setTheme={setTheme} />
      <main className="content">
        {screen.name !== "overview" && (
          <nav className="breadcrumb"><button type="button" className="link" onClick={() => go({ name: "overview" })}>← {t.nav.overview}</button></nav>
        )}
        <p className="message" role="status">{message}</p>
        {screen.name === "overview" && <Overview snapshot={snapshot} now={now} actions={actions} onAlarm={setAlarm} />}
        {screen.name === "edit" && <Editor key={screen.id ?? "new"} snapshot={snapshot} id={screen.id} actions={actions} />}
        {screen.name === "result" && <Result job={snapshot.jobs.find((job) => job.id === screen.id)} actions={actions} />}
      </main>
    </div>
    {alarmJob && <Alarm job={alarmJob} actions={actions} close={() => setAlarm(null)} />}
    </>
  );
}
