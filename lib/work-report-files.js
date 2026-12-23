import {
  C, breakdownParts, buildReportData, esc, fmt, reportHeading, reportShell, row, sectionTitle, td, th, tileTable,
} from "./daily-report.js";
import { pieSlices, piePng } from "./report-charts.js";
import { S, Sheet, addBreakdown, packWorkbook } from "./report-workbook.js";

/* ── The files sent with the WhatsApp work report ────────────────────────────

     the Excel file   a QA sheet and a Writers sheet
     the HTML page    the same numbers, in the daily email's design

   Counts only: no headline appears in either. `breakdown` is the
   buildReportData() result, or null when its switch is off; it goes under the
   QA numbers, never on the Writers sheet. */

export const WORK_FILES = {
  html: { ext: "html", mimetype: "text/html" },
  excel: { ext: "xlsx", mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
};
const fileName = (date, kind) => `PIX-work-report-${date}.${WORK_FILES[kind].ext}`;

/* One row of numbers per person. Anyone active who did nothing gets zeros, so
   a gap shows. "approved" for a writer is approved and not yet published. */
export function workTables(work) {
  const state = (p, name) => p.submitted.filter((x) => x.state === name).length;
  const idle = (role) => work.idle.filter((u) => (u.role === "qa") === (role === "qa")).map((u) => [u.name, 0, 0, 0, 0, 0]);
  const table = (columns, rows) => ({
    columns, rows, total: ["Total", ...columns.slice(1).map((_, i) => rows.reduce((sum, r) => sum + r[i + 1], 0))],
  });
  return {
    qa: table(["QA", "Handled", "Approved", "Rejected", "Published", "Written"], [
      ...work.qas.map((p) => [p.name, p.decisions.length, p.approvedCount, p.rejectedCount, p.publishedCount, p.submitted.length]),
      ...idle("qa"),
    ]),
    writers: table(["Writer", "Submitted", "Published", "Approved", "Rejected", "Pending"], [
      ...work.writers.map((p) => [p.name, p.submitted.length, state(p, "published"), state(p, "approved"), state(p, "rejected"), state(p, "pending")]),
      ...idle("writer"),
    ]),
  };
}

const QA_NOTE = "Decisions made on this day, whenever the post was written. Handled counts each post once.";
const WRITER_NOTE = "Posts submitted on this day and where each stands now. Approved means approved but not yet published.";
const aiNote = (work) => (work.totals.aiSubmitted ? `The AI writer submitted ${work.totals.aiSubmitted} more.` : "");

export function buildWorkWorkbook({ date, work, breakdown = null, now = new Date() }) {
  const { periodLabel, generatedLabel } = buildReportData({ date, now });
  const tables = workTables(work);
  const day = periodLabel.replace(/^Posts from /, "");
  const start = (title, notes, table) => {
    const sheet = new Sheet();
    sheet.row([{ v: title, s: S.title }], 30);
    for (const v of [day, generatedLabel, ...notes]) if (v) sheet.row([{ v, s: S.note }]);
    sheet.row([]);
    sheet.row(table.columns.map((v) => ({ v, s: S.header })));
    const line = (cells, text, int) => sheet.row(cells.map((v, i) => ({ v, s: i ? int : text })));
    for (const r of table.rows) line(r, S.text, S.int);
    if (table.rows.length) line(table.total, S.totalText, S.totalInt);
    else sheet.row([{ v: "No one to list.", s: S.note }]);
    return sheet;
  };
  const cols = [32, 12, 11, 11, 11, 11, 17, 14, 3];
  const qa = start("QA work", [QA_NOTE], tables.qa);
  let drawn = {};
  if (breakdown) {
    qa.row([]);
    drawn = addBreakdown(qa, breakdown, "QA", { heading: "Status of the day's posts" });
  }
  return packWorkbook([
    { name: "QA", sheet: qa, cols, ...drawn },
    { name: "Writers", sheet: start("Writers' work", [WRITER_NOTE, aiNote(work)], tables.writers), cols },
  ]);
}

/* The pies are inside the page, so it needs nothing from the internet. The
   fixed viewport makes a phone fit the email's width to the screen. */
export async function buildWorkPage({ date, work, breakdown = null, now = new Date() }) {
  const { generatedLabel } = buildReportData({ date, now });
  const tables = workTables(work);
  const t = work.totals;
  const drawTable = ({ columns, rows, total }) => (rows.length ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.line};border-radius:8px;border-collapse:separate;">
      <tr>${columns.map((c, i) => th(esc(c), i ? "right" : "left")).join("")}</tr>
      ${[...rows, total].map((r) => `<tr>${r.map((v, i) => (i
        ? td(fmt(v), { bold: i === 1 || r === total, colour: v ? C.ink : C.faint })
        : td(esc(v), { align: "left", bold: r === total }))).join("")}</tr>`).join("")}
    </table>` : `<div style="font-size:12px;color:${C.muted};">No one to list.</div>`);

  let extra = "";
  if (breakdown) {
    const slices = pieSlices(breakdown.categories);
    const image = async (list) => (list.length ? `data:image/png;base64,${(await piePng(list)).toString("base64")}` : null);
    // Every number on a pie is also in the key beside it.
    const pieUrls = await Promise.all([image(slices.sent), image(slices.approved)])
      .then(([sent, approved]) => ({ sent, approved }), () => null);
    const { tiles, sections } = breakdownParts(breakdown, { pieUrls, slices });
    extra = `${row(sectionTitle("Status of the day's posts", "The Analytics breakdown for this day."), "18px 24px 0")}
${row(tileTable(tiles), "0 19px 4px")}
${sections}`;
  }
  return reportShell(`${reportHeading("PIX work report", date, generatedLabel)}
${row(tileTable([
    ["Submitted", fmt(t.submitted), C.accent], ["QA approved", fmt(t.approved), C.approved], ["QA rejected", fmt(t.rejected), C.rejected],
    ["Published", fmt(t.published), C.accent],
  ]), "8px 19px 4px")}
${row(`${sectionTitle("QA", QA_NOTE)}${drawTable(tables.qa)}`)}
${row(`${sectionTitle("Writers", [WRITER_NOTE, aiNote(work)].filter(Boolean).join(" "))}${drawTable(tables.writers)}`)}
${extra}
${row(`<div style="font-size:11px;color:${C.faint};border-top:1px solid ${C.line};padding-top:14px;">Statuses are as of when this report was made.</div>`, "18px 24px 24px")}`,
  `<head><meta charset="utf-8"><meta name="viewport" content="width=680"><title>PIX work report ${esc(date)}</title></head>`);
}

/* The files the settings ask for, ready to send. */
export async function buildWorkFiles({ html, excel, ...report }) {
  const files = [];
  const add = (kind, data) => files.push({ kind, name: fileName(report.date, kind), mimetype: WORK_FILES[kind].mimetype, data });
  if (html) add("html", Buffer.from(await buildWorkPage(report), "utf8"));
  if (excel) add("excel", buildWorkWorkbook(report));
  return files;
}
