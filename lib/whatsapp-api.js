import QRCode from "qrcode";
import { randomInt } from "node:crypto";
import * as store from "./whatsapp-store.js";
import { cleanPhone, createWhatsApp, parseNumbers } from "./whatsapp.js";
import {
  buildWorkMessages, deliver, fetchWork, isDate, isTime, istDate, nextSlot, startWorkReportSchedule, summariseWork,
} from "./work-report.js";
import { buildWorkFiles } from "./work-report-files.js";

/* ── WhatsApp Setting: the routes behind the page ────────────────────────────
   Admin only; server.mjs checks that before calling handle(). */

const MAX_RECIPIENTS = 100;
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/**
 * deps: listUsers(), getBreakdown(date) → buildReportData() result
 * automatic: false on a server that must not send by schedule or connect by
 * itself (DAILY_REPORT_DISABLED — a local copy on the live database).
 */
export function createWhatsAppApi({ listUsers, getBreakdown, automatic = true, log = console, loadLibrary }) {
  const wa = createWhatsApp({ automatic, log, loadLibrary });
  let job = null;      // the last "Send now", for the page to follow

  /* The text first, then the files whose switches are on. */
  async function buildMessages(date, settings) {
    const [rows, users, breakdown] = await Promise.all([
      fetchWork(date), listUsers(), settings.include_breakdown ? getBreakdown(date) : null,
    ]);
    const report = { date, work: summariseWork(rows, users), breakdown };
    return [
      ...buildWorkMessages(report),
      ...await buildWorkFiles({ ...report, html: settings.include_html, excel: settings.include_excel }),
    ];
  }

  const sending = {
    /* Someone added while WhatsApp was disconnected has not been checked yet,
       and a message to a number without WhatsApp would seem to have gone. */
    async send(jid, message) {
      if (jid.endsWith("@s.whatsapp.net")) {
        const phone = jid.split("@")[0];
        const found = await wa.lookup([phone]);
        if (!found.size) throw new Error("This number is not on WhatsApp.");
        return wa.send(found.get(phone), message);
      }
      return wa.send(jid, message);
    },
    record: store.logWaMessage,
    pause: () => new Promise((resolve) => { setTimeout(resolve, randomInt(1500, 3000)); }),
  };

  function start() {
    wa.start();
    if (automatic) {
      startWorkReportSchedule({
        ...sending, buildMessages,
        canSend: () => wa.isOpen() && !job?.running,
        getSettings: store.getWaSettings,
        listRecipients: () => store.listWaRecipients({ activeOnly: true }),
        hasRun: store.hasWaRun, connect: async () => { if (!job?.running && await wa.isElsewhere()) await wa.takeOver(); },
        claimRun: store.claimWaRun, finishRun: store.finishWaRun, sentInSlot: store.sentInSlot,
      }, { log });
    }
    store.purgeWaMessages().catch(() => {});
  }

  const settingsJson = (s) => ({
    sendingOn: s.sending_on, enabled: s.enabled, sendTime: s.send_time, reportDay: s.report_day,
    includeBreakdown: s.include_breakdown, includeHtml: s.include_html, includeExcel: s.include_excel, nextAt: nextSlot(s),
  });
  const recipientJson = (r) => ({ id: Number(r.id), kind: r.kind, name: r.name, phone: r.phone, jid: r.jid, active: r.active });

  async function overview() {
    const [connection, settings, recipients, lastRun, recent] = await Promise.all([
      wa.view(), store.getWaSettings(), store.listWaRecipients(), store.lastWaRun(), store.recentWaMessages(),
    ]);
    const { qr, ...rest } = connection;
    return {
      connection: { ...rest, qrImage: qr ? await QRCode.toDataURL(qr, { margin: 2, width: 320 }) : "" },
      settings: settingsJson(settings),
      recipients: recipients.map(recipientJson),
      lastRun, recent, job, today: istDate(),
    };
  }

  async function addNumbers(body, by) {
    const { numbers, invalid } = parseNumbers(body?.numbers);
    if (!numbers.length) throw bad(invalid.length ? `Not a valid number: ${invalid[0]}` : "Enter at least one number.");
    const current = await store.listWaRecipients();
    if (current.length + numbers.length > MAX_RECIPIENTS) throw bad(`The list can hold ${MAX_RECIPIENTS} numbers and groups.`);
    const notOnWhatsApp = [];
    let people = numbers;
    if (wa.isOpen()) {
      const found = await wa.lookup(numbers.map((n) => n.phone));
      people = numbers.filter((n) => found.has(n.phone) || (notOnWhatsApp.push(`+${n.phone}`), false));
    }
    const added = await store.addWaRecipients(
      people.map((n) => ({ jid: `${n.phone}@s.whatsapp.net`, kind: "number", phone: n.phone, name: n.name })), by
    );
    return { added: added.length, existing: people.length - added.length, invalid, notOnWhatsApp };
  }

  async function addGroups(body, by) {
    const wantedIds = new Set((Array.isArray(body?.ids) ? body.ids : []).map(String));
    // Names and ids come from WhatsApp, never from the browser.
    const groups = (await wa.groups()).filter((g) => wantedIds.has(g.id));
    if (!groups.length) throw bad("Choose at least one group.");
    const current = await store.listWaRecipients();
    if (current.length + groups.length > MAX_RECIPIENTS) throw bad(`The list can hold ${MAX_RECIPIENTS} numbers and groups.`);
    const added = await store.addWaRecipients(groups.map((g) => ({ jid: g.id, kind: "group", name: g.name })), by);
    return { added: added.length, existing: groups.length - added.length };
  }

  async function saveSettings(body, by) {
    if (!isTime(body?.sendTime)) throw bad("Choose a time to send.");
    if (!["today", "yesterday"].includes(body?.reportDay)) throw bad("Choose which day the report covers.");
    return settingsJson(await store.saveWaSettings({
      sendingOn: body.sendingOn === true, enabled: body.enabled === true, sendTime: body.sendTime, reportDay: body.reportDay,
      includeBreakdown: body.includeBreakdown === true, includeHtml: body.includeHtml === true, includeExcel: body.includeExcel === true,
    }, by));
  }

  async function sendNow(body, by) {
    const date = isDate(body?.date) ? body.date : istDate();
    if (job?.running) throw bad("A report is already being sent.", 409);
    if (!wa.isOpen()) throw bad("Connect WhatsApp first.", 409);
    const claim = { running: true, date, done: 0, failed: 0, total: 0, failures: [], error: null };
    job = claim;
    try {
      const settings = await store.getWaSettings();
      if (!settings.sending_on) throw bad("WhatsApp sending is switched off.", 409);
      const recipients = await store.listWaRecipients({ activeOnly: true });
      if (!recipients.length) throw bad("Select at least one number or group first.");
      claim.total = recipients.length;
      const messages = await buildMessages(date, settings);
      // Paced sending can take minutes; answer now and let the page follow.
      deliver({ messages, recipients, deps: sending, date, sentBy: by, onProgress: (p) => Object.assign(claim, p) })
        .then((result) => {
          claim.failures = result.failures.slice(0, 10);
          log.log(`✓ ${by} sent the ${date} WhatsApp work report: ${result.sentCount} sent, ${result.failedCount} failed`);
        })
        .catch((err) => { claim.error = err.message; })
        .finally(() => { claim.running = false; });
      return { date, total: claim.total };
    } catch (err) { job = null; throw err; }
  }

  const id = (body) => {
    const value = Number(body?.id);
    if (!Number.isSafeInteger(value) || value <= 0) throw bad("Which one?");
    return value;
  };

  const routes = {
    "GET ": () => overview(),
    "GET /groups": async () => ({ groups: await wa.groups() }),
    "GET /preview": async ({ params }) => {
      const date = isDate(params.get("date")) ? params.get("date") : istDate();
      const all = await buildMessages(date, await store.getWaSettings());
      return {
        date,
        messages: all.filter((m) => !m.data),
        files: all.filter((m) => m.data).map((m) => ({ name: m.name, mimetype: m.mimetype, base64: m.data.toString("base64") })),
      };
    },
    "POST /link": async ({ body }) => {
      let phone = "";
      if (body?.mode === "phone") {
        phone = cleanPhone(body.phone);
        if (!phone) throw bad("Enter the full WhatsApp number with its country code.");
      }
      await wa.link({ phone });
      return { ok: true };
    },
    "POST /reconnect": async () => { await wa.reconnect(); return { ok: true }; },
    "POST /take-over": async () => { await wa.takeOver(); return { ok: true }; },
    "POST /cancel": async () => { await wa.cancel(); return { ok: true }; },
    "POST /logout": async () => { await wa.logout(); return { ok: true }; },
    "POST /recipients": ({ body, by }) => addNumbers(body, by),
    "POST /recipients/groups": ({ body, by }) => addGroups(body, by),
    "POST /recipients/active": async ({ body }) => {
      const row = await store.setWaRecipientActive(id(body), body?.active === true);
      if (!row) throw bad("That is no longer on the list.", 404);
      return { recipient: recipientJson(row) };
    },
    "POST /recipients/delete": async ({ body }) => {
      if (!(await store.deleteWaRecipient(id(body)))) throw bad("That is no longer on the list.", 404);
      return { ok: true };
    },
    "POST /settings": async ({ body, by }) => ({ settings: await saveSettings(body, by) }),
    "POST /send-now": ({ body, by }) => sendNow(body, by),
  };

  return {
    start,
    shutdown: () => wa.shutdown(),
    /* Returns { status, body }. */
    async handle({ method, path, params, body, by }) {
      const route = routes[`${method} ${path.replace(/^\/api\/whatsapp/, "")}`];
      if (!route) return { status: 404, body: { error: "Unknown WhatsApp route." } };
      try {
        return { status: 200, body: await route({ params, body, by }) };
      } catch (err) {
        if (!err.status) log.warn(`⚠ WhatsApp ${path} failed: ${err.message}`);
        return { status: err.status || 500, body: { error: err.message || "Could not complete that." } };
      }
    },
  };
}
