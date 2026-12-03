import type { PlanPoint } from "./scenario.js";

export type FormAction = "anmelden" | "eintragen" | "abmelden" | "austragen";

export interface FormGrant {
  readonly seed: string;
  readonly fieldName: string;
  readonly fieldValue: string;
  readonly action: FormAction;
  readonly enabled: boolean;
}

export interface CourseRow {
  readonly lv: string;
  readonly free: number;
  readonly capacity: number;
  readonly waitlist: boolean;
  readonly form?: FormGrant;
}

const formPrefixes: Record<FormAction, string> = {
  anmelden: "LVA",
  eintragen: "WLADD",
  abmelden: "LVDEL",
  austragen: "WLDEL",
};

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function document(body: string): string {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Fake-LPIS</title></head><body>${body}</body></html>`;
}

export function coursesPath(sppId: string): string {
  return `DLVO?${new URLSearchParams({ SPP: sppId })}`;
}

export function studyPlanPage(planPoints: readonly PlanPoint[], fieldName: string): string {
  const rows = planPoints.map(({ sppId, type, name }) => `
    <tr><td style="padding-left: 0px"><a id="S${escapeHtml(sppId)}"></a>
    <span>${escapeHtml(type)}</span> <span>${escapeHtml(name)}</span>
    <a title="Lehrveranstaltungsanmeldung" href="${escapeHtml(coursesPath(sppId))}">LV-Anmeldung</a>
    </td><td><span>0</span> / <span>3</span></td><td></td><td></td></tr>`).join("");
  return document(`
    <form name="ea_stupl" id="ea_stupl">
      <select name="${escapeHtml(fieldName)}">
        <option title="Synthetisches Studium">Teststudium</option>
        <option title="Synthetischer Abschnitt">Teststudium / Grundlagen</option>
      </select>
    </form>
    <table class="b3k-data"><tbody>${rows}</tbody></table>`);
}

const viennaDateTime = new Intl.DateTimeFormat("de-AT", {
  timeZone: "Europe/Vienna",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function courseStatus(form: FormGrant | undefined): string {
  if (form?.action === "abmelden") {
    return '<td class="box active"><div>Angemeldet</div></td>';
  }
  if (form?.action === "austragen") {
    return '<td class="box active"><div>Wartelisteneintrag</div></td>';
  }
  if (form?.enabled) {
    return '<td class="box"><div class="box possible">Anmeldung</div></td>';
  }
  return '<td class="box"><div>Anmeldung nicht möglich</div></td>';
}

function courseForm(row: CourseRow, sppId: string, dialogOnRegister: boolean): string {
  const { form } = row;
  if (!form) {
    return "";
  }

  const dialog = dialogOnRegister && form.action === "anmelden"
    ? ' onsubmit="return confirm(\'Testanmeldung bestätigen?\')"'
    : "";
  return `<form name="${formPrefixes[form.action]}_${escapeHtml(row.lv)}" method="post" action="${escapeHtml(coursesPath(sppId))}"${dialog}>
    <input type="hidden" name="lv" value="${escapeHtml(row.lv)}">
    <input type="hidden" name="seed" value="${escapeHtml(form.seed)}">
    <input type="hidden" name="${escapeHtml(form.fieldName)}" value="${escapeHtml(form.fieldValue)}">
    <input type="submit" name="action" value="${form.action}"${form.enabled ? "" : " disabled"}>
  </form>`;
}

export function coursePage(
  planPoint: PlanPoint,
  rows: readonly CourseRow[],
  opensAtMs: number,
  open: boolean,
  dialogOnRegister: boolean,
  alert?: string,
): string {
  const opening = viennaDateTime.format(opensAtMs).replace(/,\s*/, " ");
  const table = rows.map((row) => {
    const waiting = row.form?.action === "austragen"
      ? '<div title="aktuelle Wartelistenposition / Anzahl Wartelisteneinträge">1 / 1</div>'
      : row.waitlist ? '<div title="Anzahl Warteliste">0</div>' : "";

    return `<tr>
      <td class="ver_id"><a href="#LV${escapeHtml(row.lv)}">${escapeHtml(row.lv)}</a><span>Testsemester</span></td>
      <td class="ver_title">${escapeHtml(planPoint.name)}<div>Lehrteam Demo</div></td>
      ${courseStatus(row.form)}
      <td class="capacity"><div class="capacity_entry">${row.free} / ${row.capacity}</div>${waiting}</td>
      <td class="action">${courseForm(row, planPoint.sppId, dialogOnRegister)}${open ? "" : `<div class="timestamp"><span>ab ${opening}</span></div>`}</td>
    </tr>`;
  }).join("");

  return document(`
    <h1>${escapeHtml(planPoint.name)}</h1>
    ${alert ? `<div class="b3k_alert_content">${escapeHtml(alert)}</div>` : ""}
    <table class="b3k-data"><tbody>${table}</tbody></table>`);
}
