/* ── WhatsApp: numbers, the schedule, the report text, and sending ──

   Run: node test/whatsapp.mjs — no network, database or WhatsApp account.

   What they guard, and why:

     phone numbers     a wrong country code sends the desk's work to a stranger
     the schedule      India time on a UTC server; nothing sent for a time that
                       had already passed when the schedule was switched on
     who did what      a QA is credited for decisions made that day, a writer
                       for posts submitted that day, and nobody twice
     counts only       no headline reaches the text, the page or the workbook
     the files         QA and Writers sheets; the breakdown on QA's alone; each
                       file only when its switch is on
     message length    a long day splits without losing a line
     sending           one bad number does not stop the rest, and a second
                       attempt does not repeat what already arrived
     the saved login   unreadable without the key */

import { spawnSync } from "node:child_process";
import { cleanPhone, closeAction, leftBehind, parseNumbers } from "../lib/whatsapp.js";
import { seal, sessionKey, unseal } from "../lib/whatsapp-store.js";
import {
  breakdownBlocks, buildWorkMessages, deliver, dueSlot, isDate, isTime, nextSlot, packBlocks, startWorkReportSchedule, summariseWork,
} from "../lib/work-report.js";
import { buildWorkFiles, buildWorkPage, buildWorkWorkbook, workTables } from "../lib/work-report-files.js";
import { inflateRawSync } from "node:zlib";

let pass = 0, fail = 0;
const ck = (n, c, d = "") => {
  if (c) { pass++; console.log("  PASS " + n); } else { fail++; console.log("  FAIL " + n + " :: " + d); }
};

console.log("\nPhone numbers");
ck("10 digits gets +91", cleanPhone("98765 43210") === "919876543210");
ck("leading 0 is dropped", cleanPhone("09876543210") === "919876543210");
ck("+ keeps its own country", cleanPhone("+1 (415) 555-2671") === "14155552671");
ck("00 prefix", cleanPhone("00919876543210") === "919876543210");
ck("a foreign number without + is refused", cleanPhone("4155552671") === null);
ck("text is refused", cleanPhone("call me") === null);
{
  const r = parseNumbers("98765 43210\nAsha: +91 98765 43211, 9876543210; nonsense\nRavi Kumar 9876543212");
  ck("three numbers, duplicate dropped", r.numbers.length === 3, JSON.stringify(r));
  ck("names are read", r.numbers[1].name === "Asha" && r.numbers[2].name === "Ravi Kumar", JSON.stringify(r.numbers));
  ck("the bad one is reported", r.invalid.join() === "nonsense");
}

console.log("\nThe schedule");
{
  const s = { sending_on: true, enabled: true, send_time: "09:00", report_day: "yesterday", schedule_since: "2026-12-01T00:00:00Z" };
  ck("not due at 8:59 IST", dueSlot(s, new Date("2026-12-23T03:29:00Z")) === null);
  const due = dueSlot(s, new Date("2026-12-23T03:30:00Z"));
  ck("due at 9:00 IST for the day before", due?.slot === "2026-12-23 09:00" && due.reportDate === "2026-12-22", JSON.stringify(due));
  ck("today covers today", dueSlot({ ...s, report_day: "today" }, new Date("2026-12-23T04:00:00Z")).reportDate === "2026-12-23");
  ck("late server still owes it", dueSlot(s, new Date("2026-12-23T12:00:00Z"))?.slot === "2026-12-23 09:00");
  ck("switched on after the time waits a day", dueSlot({ ...s, schedule_since: "2026-12-23T05:00:00Z" }, new Date("2026-12-23T06:00:00Z")) === null);
  ck("schedule off", dueSlot({ ...s, enabled: false }, new Date("2026-12-23T04:00:00Z")) === null);
  ck("main switch off", dueSlot({ ...s, sending_on: false }, new Date("2026-12-23T04:00:00Z")) === null);
  ck("IST day after UTC evening", dueSlot({ ...s, send_time: "00:30" }, new Date("2026-12-22T19:05:00Z"))?.slot === "2026-12-23 00:30");
  ck("next is tomorrow once past", nextSlot(s, new Date("2026-12-23T04:00:00Z")) === "2026-12-24T03:30:00.000Z");
  ck("times and dates are checked", isTime("23:59") && !isTime("24:00") && isDate("2026-12-23") && !isDate("2026-02-30"));
}

const users = [
  { id: "w1", username: "asha", display_name: "Asha", role: "writer", active: true },
  { id: "w2", username: "bina", display_name: "Bina", role: "writer", active: true },
  { id: "w3", username: "gone", display_name: "Gone", role: "writer", active: false },
  { id: "q1", username: "ravi", display_name: "Ravi", role: "qa", active: true },
  { id: "a1", username: "boss", display_name: "Boss", role: "admin", active: true },
];
const row = (o) => ({
  headline: "Story", user_login_id: "w1", user_name: "Asha", approved: false, rejected: false, published: false,
  submitted_today: true, approved_today: false, rejected_today: false, published_today: false, ...o,
});
const rows = [
  row({ headline: "Rain *hits*  city", approved: true, published: true, approved_by: "q1", approved_by_name: "Ravi", published_by: "q1", approved_today: true, published_today: true }),
  row({ headline: "Second", rejected: true, rejected_by: "q1", rejected_today: true }),
  row({ headline: "Yesterday's post", submitted_today: false, approved: true, approved_by: "q1", approved_today: true }),
  row({ headline: "By QA", user_login_id: "q1", user_name: "Ravi" }),
  row({ headline: "Robot", user_login_id: "ai-content-writer", user_name: "AI Content Writer" }),
];
const work = summariseWork(rows, users);

console.log("\nWho did what");
ck("writer credited with today's posts only", work.writers.length === 1 && work.writers[0].submitted.length === 2, JSON.stringify(work.writers));
ck("QA has one line per post", work.qas.length === 1 && work.qas[0].decisions.length === 3);
ck("QA counts", work.qas[0].approvedCount === 2 && work.qas[0].rejectedCount === 1 && work.qas[0].publishedCount === 1);
ck("QA's own writing is theirs, once", work.qas[0].submitted.length === 1);
ck("idle: active, not admin", work.idle.map((u) => u.name).join() === "Bina", JSON.stringify(work.idle));
ck("AI posts counted apart", work.totals.submitted === 4 && work.totals.aiSubmitted === 1);

console.log("\nThe message");
const breakdown = {
  summary: { sent_count: 4, approved_count: 2, rejected_count: 1, pending_count: 1, published_count: 1 },
  categories: [{ name: "Sports", sent: 4, approved: 2, rejected: 1, pending: 1 }], sources: [{ name: "example.com", posts: 4 }],
};
{
  const [text] = buildWorkMessages({ date: "2026-12-23", work, breakdown });
  ck("names and breakdown are there", ["Asha", "Ravi", "ANALYTICS BREAKDOWN", "Sports", "example.com"].every((x) => text.includes(x)), text);
  ck("no headlines", !/Rain|Second|Yesterday's|By QA|Robot/.test(text), text);
  const [short] = buildWorkMessages({ date: "2026-12-23", work });
  ck("breakdown switched off is left out", !short.includes("BREAKDOWN") && short.includes("Asha"));
  ck("an empty day still reads", buildWorkMessages({ date: "2026-12-23", work: summariseWork([], []) })[0].includes("No writer or QA work"));
  ck("approval rate", breakdownBlocks(breakdown)[0].lines[1].includes("50%"));
  const lines = Array.from({ length: 300 }, (_, i) => `line-${i}-${"x".repeat(60)}`);
  const pages = packBlocks("*Head*", [{ title: "*A*", lines }, { title: "*B*", lines: ["end"] }]);
  ck("long days split under the limit", pages.length > 1 && pages.every((p) => p.length <= 3500), pages.map((p) => p.length).join());
  ck("no line is lost", lines.every((l) => pages.some((p) => p.includes(l))) && pages.at(-1).includes("end"));
}

console.log("\nThe files");
{
  const unzip = (b) => {
    const parts = {};
    for (let p = 0; b.readUInt32LE(p) === 0x04034b50;) {
      const size = b.readUInt32LE(p + 18), n = b.readUInt16LE(p + 26), at = p + 30 + n;
      parts[b.toString("utf8", p + 30, at)] = inflateRawSync(b.subarray(at, at + size)).toString("utf8");
      p = at + size;
    }
    return parts;
  };
  const tables = workTables(work);
  ck("writer row", JSON.stringify(tables.writers.rows) === JSON.stringify([["Asha", 2, 1, 0, 1, 0], ["Bina", 0, 0, 0, 0, 0]]), JSON.stringify(tables.writers.rows));
  ck("QA row", JSON.stringify(tables.qa.rows) === JSON.stringify([["Ravi", 3, 2, 1, 1, 1]]), JSON.stringify(tables.qa.rows));
  const withIt = unzip(buildWorkWorkbook({ date: "2026-12-23", work, breakdown }));
  const names = [...withIt["xl/workbook.xml"].matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
  ck("two sheets, QA and Writers", names.join() === "QA,Writers", names.join());
  const [qa, writers] = [withIt["xl/worksheets/sheet1.xml"], withIt["xl/worksheets/sheet2.xml"]];
  ck("people on their own sheet", qa.includes("Ravi") && !qa.includes("Asha") && writers.includes("Asha") && !writers.includes("Ravi"));
  ck("breakdown on the QA sheet only", qa.includes("By category") && qa.includes("<drawing") && !writers.includes("By category") && !writers.includes("<drawing"));
  ck("charts read the QA sheet", Object.entries(withIt).filter(([k]) => k.startsWith("xl/charts/")).every(([, x]) => x.includes("'QA'!")));
  const without = unzip(buildWorkWorkbook({ date: "2026-12-23", work }));
  ck("breakdown off: no status, no charts", !without["xl/worksheets/sheet1.xml"].includes("By category") && !Object.keys(without).some((k) => k.includes("chart")));
  const page = await buildWorkPage({ date: "2026-12-23", work, breakdown });
  ck("page has people, breakdown and its own images", ["Asha", "Ravi", "Sports", "data:image/png;base64,"].every((x) => page.includes(x)) && !/src="http/.test(page));
  ck("page without breakdown", !(await buildWorkPage({ date: "2026-12-23", work })).includes("By category"));
  ck("no headlines in either", !/Rain|Second|Yesterday&|By QA|Robot/.test(page + Object.values(withIt).join("")));
  ck("names are escaped", (await buildWorkPage({ date: "2026-12-23", work: summariseWork([row({ user_login_id: "x", user_name: "<b>X" })]) })).includes("&lt;b&gt;X"));
  const kinds = async (html, excel) => (await buildWorkFiles({ date: "2026-12-23", work, html, excel })).map((f) => f.name).join();
  ck("each file has its own switch", await kinds(true, false) === "PIX-work-report-2026-12-23.html" && await kinds(false, true) === "PIX-work-report-2026-12-23.xlsx" && await kinds(false, false) === "");
}

console.log("\nSending");
{
  const sent = [], log = [];
  const deps = {
    send: async (jid, text) => { if (jid === "bad") throw new Error("not on WhatsApp"); sent.push(`${jid}:${text}`); return "id"; },
    record: async (r) => { log.push(r); }, pause: async () => {},
  };
  const recipients = [{ jid: "a" }, { jid: "bad" }, { jid: "c" }];
  const r = await deliver({ messages: ["1", "2"], recipients, deps, date: "2026-12-23", already: new Set(["a#1"]) });
  ck("one bad number does not stop the rest", r.sentCount === 2 && r.failedCount === 1);
  ck("what already arrived is not repeated", sent.join() === "a:2,c:1,c:2", sent.join());
  ck("failures are logged with a reason", log.some((x) => x.jid === "bad" && !x.ok && x.error));
  log.length = 0;
  await deliver({ messages: ["1", { name: "r.xlsx", mimetype: "x", data: Buffer.from("PK") }], recipients: [{ jid: "a" }], deps, date: "2026-12-23" });
  ck("a file is logged by name", log[1].body === "📎 r.xlsx" && log[1].ok);

  const claims = new Set(), finished = [];
  const settings = { sending_on: true, enabled: true, send_time: "09:00", report_day: "yesterday", schedule_since: "2026-12-01T00:00:00Z" };
  let can = false, asked = 0;
  sent.length = 0;
  const schedule = startWorkReportSchedule({
    ...deps, canSend: () => can, getSettings: async () => settings, listRecipients: async () => [{ jid: "a" }],
    claimRun: async (slot) => !claims.has(slot) && claims.add(slot), finishRun: async (slot, x) => finished.push([slot, x]),
    sentInSlot: async () => new Set(), buildMessages: async (date) => [date],
    hasRun: async (slot) => claims.has(slot), connect: async () => { asked += 1; },
  }, { intervalMs: 1e6, log: { log() {}, warn() {} }, clock: () => new Date("2026-12-23T03:31:00Z") });
  await schedule.tick();
  ck("disconnected: not claimed, so still owed", claims.size === 0);
  ck("…and WhatsApp is asked for", asked === 1);
  can = true;
  await schedule.tick(); await schedule.tick();
  can = false;
  await schedule.tick();
  ck("once sent, it is not asked for again", asked === 1);
  schedule.stop();
  ck("sent exactly once", sent.join() === "a:2026-12-22" && finished.length === 1, sent.join());
}

console.log("\nThe connection and the saved login");
ck("restart after linking", closeAction(515, true) === "restart");
ck("logged out on the phone", closeAction(401, true) === "logout");
ck("taken over: stop", closeAction(440, true) === "stop");
ck("dropped line: retry", closeAction(428, true) === "retry" && closeAction(undefined, true) === "retry");
{
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  ck("a killed PIX on this machine is replaced", leftBehind(`pc|${dead}|x`, "pc"));
  ck("a running one is not", !leftBehind(`pc|${process.ppid}|x`, "pc"));
  ck("another machine's is never judged", !leftBehind(`other|${dead}|x`, "pc") && !leftBehind("old-style-id", "pc") && !leftBehind(null, "pc"));
}
ck("nobody scanned: expired", closeAction(408, false) === "expired");
{
  const key = sessionKey("", "postgresql://u:p%23w@host/db");
  const sealed = seal(key, "creds", "secret login");
  ck("round trip", unseal(key, "creds", sealed) === "secret login" && !sealed.includes("secret"));
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  ck("another key cannot open it", throws(() => unseal(sessionKey("other"), "creds", sealed)));
  ck("a value cannot be moved to another name", throws(() => unseal(key, "session:x", sealed)));
  ck("no key material is refused", throws(() => sessionKey("", "")));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
