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
  readonly waiting: number | null;
  readonly position?: number;
  readonly form?: FormGrant;
  readonly actionLink?: boolean;
  readonly buttonLabel?: string;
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

const pageHead = '<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Fake-LPIS</title>';
const bodyStart = "</head><body>";
export const pageEnd = "</body></html>";
export const waitingPageStart = `${pageHead}${bodyStart}<style>body:has(table.b3k-data) #fake-queue { display: none; }</style><p id="fake-queue">Bitte warten …</p>`;

export function document(body: string, head = ""): string {
  return pageHead + head + bodyStart + body + pageEnd;
}

export function busyPage(refreshSec?: number): string {
  const refresh = refreshSec === undefined ? "" : `<meta http-equiv="refresh" content="${refreshSec}">`;
  return document("<p>Bitte warten …</p>", refresh);
}

export function coursesPath(sppId: string): string {
  return `DLVO?${new URLSearchParams({ SPP: sppId })}`;
}

export function studyPlanPage(planPoints: readonly PlanPoint[], fieldName: string): string {
  const rows = planPoints.map(({ sppId, type, name }) => `
    <tr><td style="padding-left: 0px"><a id="S${escapeHtml(sppId)}"></a>
    <span>${escapeHtml(type)}</span> <span>${escapeHtml(name)}</span>
    <a title="Lehrveranstaltungsanmeldung" href="${escapeHtml(coursesPath(sppId))}">LV-Anmeldung</a>
    <a href="GP?${escapeHtml(new URLSearchParams({ SPP: sppId }).toString())}">Prüfung</a>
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

const viennaSeconds = new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", second: "2-digit" });

/**
 * „ab …“ der Kursseite. LPIS zeigt volle Minuten. Liegt die Öffnung nicht auf einer vollen Minute
 * (`openingAlignment: "exact"`), zeigt der Fake Sekunden und gegebenenfalls Millisekunden statt der abgerundeten
 * Minute davor (PR-08b Z4). Der Parser lehnt einen solchen Wert laut ab (D-047), statt bis zu 59 s zu früh zu feuern.
 */
export function openingStamp(opensAtMs: number): string {
  const minute = viennaDateTime.format(opensAtMs).replace(/,\s*/, " ");
  const remainderMs = ((opensAtMs % 60_000) + 60_000) % 60_000;
  if (remainderMs === 0) {
    return minute;
  }
  const seconds = viennaSeconds.format(opensAtMs).padStart(2, "0");
  const millis = remainderMs % 1000 === 0 ? "" : `,${String(Math.floor(remainderMs % 1000)).padStart(3, "0")}`;
  return `${minute}:${seconds}${millis}`;
}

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
  if (row.actionLink && form.enabled && (form.action === "anmelden" || form.action === "eintragen")) {
    const target = new URLSearchParams({ SPP: sppId, LV: row.lv });
    return `<a href="DLVO?${escapeHtml(target.toString())}">${form.action}</a>`;
  }

  const dialog = dialogOnRegister && form.action === "anmelden"
    ? ' onsubmit="return confirm(\'Testanmeldung bestätigen?\')"'
    : "";
  const submitAttributes = `type="submit" name="action" value="${form.action}"${form.enabled ? "" : " disabled"}`;
  const submit = row.buttonLabel === undefined
    ? `<input ${submitAttributes}>`
    : `<button ${submitAttributes}>${escapeHtml(row.buttonLabel)}</button>`;
  return `<form name="${formPrefixes[form.action]}_${escapeHtml(row.lv)}" method="post" action="${escapeHtml(coursesPath(sppId))}"${dialog}>
    <input type="hidden" name="lv" value="${escapeHtml(row.lv)}">
    <input type="hidden" name="seed" value="${escapeHtml(form.seed)}">
    <input type="hidden" name="${escapeHtml(form.fieldName)}" value="${escapeHtml(form.fieldValue)}">
    ${submit}
  </form>`;
}

export function courseMarkup(
  planPoint: PlanPoint,
  rows: readonly CourseRow[],
  opensAtMs: number,
  alreadyOpened: boolean,
  dialogOnRegister: boolean,
  alert?: string,
  closesAtMs?: number,
): string {
  const timestamp = alreadyOpened
    ? closesAtMs === undefined ? "" : `bis ${viennaDateTime.format(closesAtMs).replace(/,\s*/, " ")}`
    : `ab ${openingStamp(opensAtMs)}`;
  const table = rows.map((row) => {
    const waiting = row.position !== undefined
      ? `<div title="aktuelle Wartelistenposition / Anzahl Wartelisteneinträge">${row.position} / ${row.waiting}</div>`
      : row.waiting === null ? "" : `<div title="Anzahl Warteliste">${row.waiting}</div>`;

    return `<tr>
      <td class="ver_id"><a href="#LV${escapeHtml(row.lv)}">${escapeHtml(row.lv)}</a><span>Testsemester</span></td>
      <td class="ver_title">${escapeHtml(planPoint.name)}<div>Lehrteam Demo</div></td>
      ${courseStatus(row.form)}
      <td class="capacity"><div class="capacity_entry">${row.free} / ${row.capacity}</div>${waiting}</td>
      <td class="action">${courseForm(row, planPoint.sppId, dialogOnRegister)}${timestamp ? `<div class="timestamp"><span>${timestamp}</span></div>` : ""}</td>
    </tr>`;
  }).join("");

  return `
    <h1>${escapeHtml(planPoint.name)}</h1>
    ${alert ? `<div class="b3k_alert_content">${escapeHtml(alert)}</div>` : ""}
    <table class="b3k-data"><tbody>${table}</tbody></table>`;
}
