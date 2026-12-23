import { readQuery } from "./db.js";

/* ── The WhatsApp work report ────────────────────────────────────────────────

   What each writer and each QA did on one India calendar day, as a WhatsApp
   message of counts, optionally followed by the Analytics Breakdown for that
   day. No headlines. The files sent with it are in work-report-files.js.

     a writer's work   the posts they submitted that day (drafts are not work
                       handed over), and where each one stands now
     a QA's work       the approvals, rejections and publishes made that day,
                       whenever the post itself was written

   These are the rules Analytics uses. The database, the clock and WhatsApp are
   passed in, so everything but fetchWork() can be tested without them. */

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const AI_WRITER_ID = "ai-content-writer";
export const MAX_MESSAGE_CHARS = 3500;
export const FILE_MARK = "📎 ";      // starts a sent file's line in the message log

export function istDate(now = new Date()) {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}
function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}
export function isDate(value) {
  const text = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const at = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text;
}
export function isTime(value) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || "")); }

/* ── The schedule ── */

const slotInstant = (date, time) => new Date(Date.parse(`${date}T${time}:00Z`) - IST_OFFSET_MS);

/* The send that is owed at `now`, or null. Owed from the chosen time until
   midnight, so a server that was down at that minute still sends when it is
   back — but never for a time that had passed before the schedule was set. */
export function dueSlot(settings, now = new Date()) {
  if (!settings?.sending_on || !settings.enabled || !isTime(settings.send_time)) return null;
  const today = istDate(now);
  const at = slotInstant(today, settings.send_time);
  if (now < at || at <= new Date(settings.schedule_since)) return null;
  return {
    slot: `${today} ${settings.send_time}`,
    reportDate: settings.report_day === "today" ? today : addDays(today, -1),
  };
}

export function nextSlot(settings, now = new Date()) {
  if (!settings?.sending_on || !settings.enabled || !isTime(settings.send_time)) return null;
  const today = istDate(now);
  const at = slotInstant(today, settings.send_time);
  return (at > now ? at : slotInstant(addDays(today, 1), settings.send_time)).toISOString();
}

/* ── The work ── */

export async function fetchWork(date, read = readQuery) {
  const lo = "($1::date::timestamp at time zone 'Asia/Kolkata')";
  const hi = "(($1::date + 1)::timestamp at time zone 'Asia/Kolkata')";
  const on = (col) => `(${col} >= ${lo} and ${col} < ${hi})`;
  const { rows } = await read(
    `select user_login_id, user_name, approved, rejected, published_at is not null as published,
            approved_by, approved_by_name, rejected_by, rejected_by_name, published_by,
            (${on("created_at")} and (is_draft = false or approved or rejected)) as submitted_today,
            coalesce(${on("approved_at")}, false) as approved_today,
            coalesce(${on("rejected_at")}, false) as rejected_today,
            coalesce(${on("published_at")}, false) as published_today
       from pix_posts
      where ${on("created_at")} or ${on("approved_at")} or ${on("rejected_at")} or ${on("published_at")}
      order by created_at`,
    [date]
  );
  return rows;
}

export function summariseWork(rows, users = []) {
  const accounts = new Map(users.map((u) => [String(u.id), u]));
  const people = new Map();
  const person = (id, name) => {
    const key = String(id || name || "unknown");
    if (!people.has(key)) {
      const account = accounts.get(key);
      people.set(key, {
        id: key, name: account?.display_name || account?.username || name || "Unknown", role: account?.role || null,
        submitted: [], decisions: new Map(), approvedCount: 0, rejectedCount: 0, publishedCount: 0,
      });
    }
    const p = people.get(key);
    if (p.name === "Unknown" && name) p.name = name;
    return p;
  };
  const totals = { submitted: 0, approved: 0, rejected: 0, published: 0, aiSubmitted: 0 };

  rows.forEach((row, index) => {
    if (row.submitted_today) {
      totals.submitted += 1;
      if (row.user_login_id === AI_WRITER_ID) totals.aiSubmitted += 1;
      else {
        person(row.user_login_id, row.user_name).submitted.push({
          state: row.published ? "published" : row.approved ? "approved" : row.rejected ? "rejected" : "pending",
        });
      }
    }
    // One entry per post for a QA, however many things they did to it.
    const decide = (id, name, what) => {
      if (!id) return;
      const p = person(id, name);
      p[`${what}Count`] += 1;
      if (!p.decisions.has(index)) p.decisions.set(index, []);
      p.decisions.get(index).push(what);
    };
    if (row.approved_today) { totals.approved += 1; decide(row.approved_by, row.approved_by_name, "approved"); }
    if (row.rejected_today) { totals.rejected += 1; decide(row.rejected_by, row.rejected_by_name, "rejected"); }
    if (row.published_today) {
      totals.published += 1;
      decide(row.published_by, row.published_by === row.approved_by ? row.approved_by_name : null, "published");
    }
  });

  const all = [...people.values()].map((p) => ({ ...p, decisions: [...p.decisions.values()] }));
  const isQa = (p) => p.decisions.length > 0 || p.role === "qa" || p.role === "admin";
  const byName = (a, b) => a.name.localeCompare(b.name);
  return {
    totals,
    writers: all.filter((p) => !isQa(p)).sort((a, b) => b.submitted.length - a.submitted.length || byName(a, b)),
    qas: all.filter(isQa).sort((a, b) => b.decisions.length - a.decisions.length || byName(a, b)),
    // Admins run the desk; a day without posts from them is not a gap.
    idle: users.filter((u) => u.active && u.role !== "admin" && !people.has(String(u.id)))
      .map((u) => ({ name: u.display_name || u.username, role: u.role })).sort(byName),
  };
}

/* ── The messages ── */

// * _ ~ ` format text in WhatsApp; a name holding one would bold the rest.
const plain = (value, max = 110) => {
  const text = String(value ?? "").replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const MARK = { approved: "✅", rejected: "❌", published: "🚀", pending: "⏳" };

function longDate(date) {
  return new Intl.DateTimeFormat("en-IN", {
    weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}

function writerBlock(p) {
  const n = (state) => p.submitted.filter((s) => s.state === state).length;
  const parts = [["published", n("published")], ["approved", n("approved")], ["rejected", n("rejected")], ["pending", n("pending")]]
    .filter(([, value]) => value).map(([state, value]) => `${MARK[state]} ${value} ${state}`);
  return { title: `*${plain(p.name, 60)}* — ${count(p.submitted.length, "post")} submitted`, lines: [parts.join("  ")] };
}

function qaBlock(p) {
  const parts = [["approved", p.approvedCount], ["rejected", p.rejectedCount], ["published", p.publishedCount]]
    .filter(([, value]) => value).map(([what, value]) => `${MARK[what]} ${value} ${what}`);
  if (p.submitted.length) parts.push(`✍️ ${p.submitted.length} written`);
  return { title: `*${plain(p.name, 60)}* — ${count(p.decisions.length, "post")} handled`, lines: [parts.join("  ")] };
}

/* The Breakdown page's figures, from buildReportData() in daily-report.js. */
export function breakdownBlocks(data) {
  const s = data.summary || {};
  const n = (value) => Number(value) || 0;
  const sent = n(s.sent_count);
  const pct = (part, whole) => (whole ? `${Math.round((part * 100) / whole)}%` : "0%");
  const blocks = [{
    title: "📊 *ANALYTICS BREAKDOWN*",
    lines: [
      `Sent to QA: *${sent}*`,
      `Approved: *${n(s.approved_count)}* (${pct(n(s.approved_count), sent)})`,
      `Rejected: *${n(s.rejected_count)}*`,
      `Pending: *${n(s.pending_count)}*`,
      `Published: *${n(s.published_count)}*`,
    ],
  }];
  if (data.categories.length) {
    blocks.push({
      title: "*By category* (sent · approved · rejected · pending)",
      lines: data.categories.map((c) => `${plain(c.name, 40)}: *${c.sent}* · ${c.approved} · ${c.rejected} · ${c.pending}`),
    });
  }
  if (data.sources.length) {
    blocks.push({ title: "*Top sources*", lines: data.sources.slice(0, 10).map((x) => `${plain(x.name, 60)}: ${x.posts}`) });
  }
  return blocks;
}

/* Blocks into as few messages as will hold them. A block moves whole to the
   next message; one too long for a message of its own is cut between lines,
   and the rest carries its title. */
export function packBlocks(header, blocks, max = MAX_MESSAGE_CHARS) {
  const room = max - header.length - 12;
  const pages = [];
  let page = "";
  const flush = () => { if (page) pages.push(page); page = ""; };
  for (const block of blocks) {
    const lines = block.lines.filter(Boolean);
    const whole = [block.title, ...lines].join("\n");
    if (page && page.length + whole.length + 2 > room) flush();
    if (whole.length <= room) { page = page ? `${page}\n\n${whole}` : whole; continue; }
    let piece = block.title;
    for (const line of lines) {
      if (piece.length + line.length + 1 > room) { page = piece; flush(); piece = `${block.title} (continued)`; }
      piece += `\n${line}`;
    }
    page = piece;
  }
  flush();
  if (!pages.length) pages.push("");
  return pages.map((body, i) => `${header}${pages.length > 1 ? ` (${i + 1}/${pages.length})` : ""}\n\n${body}`.trim());
}

export function buildWorkMessages({ date, work, breakdown = null }) {
  const t = work.totals;
  const blocks = [{
    title: `Submitted: *${t.submitted}*${t.aiSubmitted ? ` (${t.aiSubmitted} by the AI writer)` : ""}`,
    lines: [`QA approved: *${t.approved}*`, `QA rejected: *${t.rejected}*`, `Published: *${t.published}*`],
  }];
  const section = (heading, people, toBlock) => {
    people.map(toBlock).forEach((block, i) => {
      blocks.push(i ? block : { ...block, title: `${heading}\n\n${block.title}` });
    });
  };
  section("✍️ *WRITERS*", work.writers, writerBlock);
  section("🔎 *QA*", work.qas, qaBlock);
  if (!work.writers.length && !work.qas.length) blocks.push({ title: "No writer or QA work was recorded on this day.", lines: [] });
  if (work.idle.length) blocks.push({ title: "*No work recorded*", lines: [work.idle.map((u) => plain(u.name, 60)).join(", ")] });
  if (breakdown) blocks.push(...breakdownBlocks(breakdown));
  return packBlocks(`*PIX work report* — ${longDate(date)}`, blocks);
}

/* ── Sending ── */

/**
 * Send the messages to every recipient, one after another with a short gap.
 * One bad number does not stop the rest, but a recipient whose first part
 * fails is not sent the later parts.
 *
 * `already` holds "jid#part" for what an earlier attempt at the same slot
 * delivered. A message is text, or a file: { name, mimetype, data }.
 * deps: send(jid, message) → id, record(row), pause().
 */
export async function deliver({ messages, recipients, deps, date, slot = null, sentBy = null, already = new Set(), onProgress = () => {} }) {
  let sentCount = 0;
  const failures = [];
  for (const person of recipients) {
    const name = person.name || person.phone || person.jid;
    let error = null;
    for (let i = 0; i < messages.length && !error; i += 1) {
      if (already.has(`${person.jid}#${i + 1}`)) continue;
      const row = { jid: person.jid, name, body: messages[i].name ? `${FILE_MARK}${messages[i].name}` : messages[i], slot, part: i + 1, reportDate: date, sentBy };
      let messageId = null;
      try { messageId = await deps.send(person.jid, messages[i]); } catch (err) { error = err.message || String(err); }
      // It has gone, or not; a failure to write that down must not change it.
      await deps.record({ ...row, ok: !error, error, messageId }).catch(() => {});
      await deps.pause();
    }
    if (error) failures.push({ name, error }); else sentCount += 1;
    onProgress({ done: sentCount + failures.length, failed: failures.length });
  }
  return { sentCount, failedCount: failures.length, failures };
}

/**
 * Checks twice a minute for a send that is owed. The claim in the database,
 * not memory, decides whether a slot has gone out.
 *
 * deps: canSend(), getSettings(), listRecipients(), claimRun(slot, date),
 *       finishRun(slot, result), sentInSlot(slot),
 *       buildMessages(date, settings), send, record, pause,
 *       hasRun(slot), connect()
 */
export function startWorkReportSchedule(deps, { intervalMs = 30_000, log = console, clock = () => new Date() } = {}) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    let claimed = null;
    try {
      const settings = await deps.getSettings();
      const due = dueSlot(settings, clock());
      if (!due) return;
      if (!deps.canSend()) {
        // Someone is using WhatsApp on another server; ask for it back.
        if (!(await deps.hasRun(due.slot))) await deps.connect();
        return;
      }
      const recipients = await deps.listRecipients();
      if (!recipients.length || !(await deps.claimRun(due.slot, due.reportDate))) return;
      claimed = due.slot;
      const messages = await deps.buildMessages(due.reportDate, settings);
      const result = await deliver({
        messages, recipients, deps, date: due.reportDate, slot: due.slot, sentBy: "Schedule",
        already: await deps.sentInSlot(due.slot),
      });
      const error = result.failures.slice(0, 5).map((f) => `${f.name}: ${f.error}`).join("; ") || null;
      await deps.finishRun(due.slot, { ...result, error });
      log.log(`✓ WhatsApp work report for ${due.reportDate}: ${result.sentCount} sent, ${result.failedCount} failed`);
    } catch (err) {
      log.warn(`⚠ WhatsApp work report failed: ${err.message}`);
      // Counted as a failure so the slot is tried again.
      if (claimed) await deps.finishRun(claimed, { sentCount: 0, failedCount: 1, error: err.message }).catch(() => {});
    } finally { busy = false; }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
