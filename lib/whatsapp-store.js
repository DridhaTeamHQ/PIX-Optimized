import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { envConnectionString, query, readQuery } from "./db.js";

/* ── WhatsApp: everything it keeps in the database ───────────────────────────

   pix_whatsapp_auth        the linked-device login. Whoever holds these rows
                            can read and send as that number, so every value
                            is encrypted with a key that is NOT in the database.
   pix_whatsapp_lease       one row: which server is connected right now. The
                            local server and the live one share this database,
                            and WhatsApp throws both off when two of them use
                            the same login at once.
   pix_whatsapp_recipients  the numbers and groups that get the work report.
   pix_whatsapp_settings    one row: the daily schedule.
   pix_whatsapp_runs        one row per scheduled send — the claim that stops a
                            slot going out twice.
   pix_whatsapp_messages    what was sent to whom, and what failed.

   Row level security is on with no policies, so Supabase's public API can read
   none of it; the server connects as the owner and is unaffected. */

const SCHEMA_SQL = `
create table if not exists pix_whatsapp_auth (
  key         text primary key,
  value       text not null,
  updated_at  timestamptz not null default now()
);
create table if not exists pix_whatsapp_lease (
  id           integer primary key check (id = 1),
  owner        text,
  owner_label  text,
  lease_until  timestamptz
);
insert into pix_whatsapp_lease (id) values (1) on conflict do nothing;
alter table pix_whatsapp_lease add column if not exists request_owner text;
alter table pix_whatsapp_lease add column if not exists request_until timestamptz;
create table if not exists pix_whatsapp_recipients (
  id          bigserial primary key,
  jid         text not null unique,
  kind        text not null check (kind in ('number', 'group')),
  name        text,
  phone       text,
  active      boolean not null default true,
  added_by    text,
  created_at  timestamptz not null default now()
);
create table if not exists pix_whatsapp_settings (
  id                 integer primary key check (id = 1),
  sending_on         boolean not null default true,
  enabled            boolean not null default false,
  send_time          text not null default '09:00',
  report_day         text not null default 'yesterday',
  include_breakdown  boolean not null default true,
  schedule_since     timestamptz not null default now(),
  updated_by         text
);
alter table pix_whatsapp_settings add column if not exists include_html boolean not null default true;
alter table pix_whatsapp_settings add column if not exists include_excel boolean not null default true;
insert into pix_whatsapp_settings (id) values (1) on conflict do nothing;
create table if not exists pix_whatsapp_runs (
  slot          text primary key,
  report_date   date not null,
  claimed_at    timestamptz not null default now(),
  attempts      integer not null default 1,
  finished_at   timestamptz,
  sent_count    integer not null default 0,
  failed_count  integer not null default 0,
  error         text
);
create table if not exists pix_whatsapp_messages (
  id           bigserial primary key,
  created_at   timestamptz not null default now(),
  message_id   text,
  jid          text not null,
  name         text,
  body         text not null,
  slot         text,
  part         integer not null default 1,
  report_date  date,
  ok           boolean not null,
  error        text,
  sent_by      text
);
create index if not exists pix_whatsapp_messages_created_idx on pix_whatsapp_messages (created_at desc);
create index if not exists pix_whatsapp_messages_msgid_idx on pix_whatsapp_messages (message_id);
create index if not exists pix_whatsapp_messages_slot_idx on pix_whatsapp_messages (slot);
alter table pix_whatsapp_auth enable row level security;
alter table pix_whatsapp_lease enable row level security;
alter table pix_whatsapp_recipients enable row level security;
alter table pix_whatsapp_settings enable row level security;
alter table pix_whatsapp_runs enable row level security;
alter table pix_whatsapp_messages enable row level security;
`;

let schemaReady = null;
function ensureWhatsAppSchema() {
  if (!schemaReady) {
    schemaReady = query(SCHEMA_SQL).then(() => true, (err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}
async function run(text, params = []) { await ensureWhatsAppSchema(); return query(text, params); }
async function read(text, params = []) { await ensureWhatsAppSchema(); return readQuery(text, params); }

/* ── Encryption ──
   WHATSAPP_SESSION_SECRET when it is set, otherwise the database password:
   every server that shares the database already has it, and a leaked backup of
   the tables does not contain it. Changing whichever is used means linking
   WhatsApp again. */
export function sessionKey(secret, databaseUrl = "") {
  let material = String(secret || "");
  if (!material) {
    try { material = decodeURIComponent(new URL(databaseUrl).password); } catch { /* handled below */ }
  }
  if (!material) throw new Error("Set WHATSAPP_SESSION_SECRET so the WhatsApp login can be stored safely.");
  return createHash("sha256").update(`pix-whatsapp-session:${material}`).digest();
}

export function seal(key, name, plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function unseal(key, name, sealed) {
  const raw = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

// server.mjs reads .env itself, so neither value is certain to be in process.env.
let secret = "";
let databaseUrl = "";
export function configureWhatsAppStore({ sessionSecret = "", url = "" } = {}) {
  secret = sessionSecret;
  databaseUrl = String(url || "");
}

/* The login, in the shape Baileys expects. `set` writes a whole batch in one
   statement, so a crash cannot leave half of it behind. */
export async function loadAuthState({ BufferJSON, initAuthCreds, proto }) {
  const key = sessionKey(secret, databaseUrl || envConnectionString());
  const open = (name, value) => JSON.parse(unseal(key, name, value), BufferJSON.reviver);
  const close = (name, value) => seal(key, name, JSON.stringify(value, BufferJSON.replacer));

  const { rows } = await read("select value from pix_whatsapp_auth where key = 'creds'");
  let creds;
  try {
    creds = rows[0] ? open("creds", rows[0].value) : initAuthCreds();
  } catch {
    throw Object.assign(new Error(
      "The saved WhatsApp login cannot be opened on this server. Set the same WHATSAPP_SESSION_SECRET on every server, or log out and link again."
    ), { code: "WA_UNREADABLE" });
  }

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};
      const names = ids.map((id) => `${type}:${id}`);
      const found = await read("select key, value from pix_whatsapp_auth where key = any($1::text[])", [names]);
      const out = {};
      for (const row of found.rows) {
        let value = open(row.key, row.value);
        if (type === "app-state-sync-key") value = proto.Message.AppStateSyncKeyData.fromObject(value);
        out[row.key.slice(type.length + 1)] = value;
      }
      return out;
    },
    async set(data) {
      const names = [], values = [], gone = [];
      for (const [type, records] of Object.entries(data)) {
        for (const [id, value] of Object.entries(records || {})) {
          const name = `${type}:${id}`;
          if (value) { names.push(name); values.push(close(name, value)); } else gone.push(name);
        }
      }
      if (!names.length && !gone.length) return;
      await run(
        `with gone as (delete from pix_whatsapp_auth where key = any($3::text[]))
         insert into pix_whatsapp_auth (key, value)
         select k, v from unnest($1::text[], $2::text[]) as t(k, v)
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [names, values, gone]
      );
    },
    async clear() { await run("delete from pix_whatsapp_auth where key <> 'creds'"); },
    async *listIds(type) {
      const found = await read("select key from pix_whatsapp_auth where starts_with(key, $1)", [`${type}:`]);
      for (const row of found.rows) yield row.key.slice(type.length + 1);
    },
  };

  // One at a time and in order: an older save must never land on a newer one.
  let saving = Promise.resolve();
  const saveCreds = () => {
    const value = close("creds", creds);
    saving = saving.catch(() => {}).then(() => run(
      `insert into pix_whatsapp_auth (key, value) values ('creds', $1)
       on conflict (key) do update set value = excluded.value, updated_at = now()`, [value]
    ));
    return saving;
  };
  return { state: { creds, keys }, saveCreds, flush: () => saving.catch(() => {}) };
}

export async function hasSavedLogin() {
  const { rows } = await read("select 1 from pix_whatsapp_auth where key = 'creds'");
  return rows.length > 0;
}
export async function clearAuth() { await run("delete from pix_whatsapp_auth"); }

/* ── The lease ── */
export const LEASE_SECONDS = 60;

/* Returns null, or { wanted_elsewhere }: another server has asked for it.
   `replaces` is an owner known to be dead, whose lease need not run out. */
export async function takeLease(owner, label, replaces = null) {
  const { rows } = await run(
    `update pix_whatsapp_lease
        set owner = $1, owner_label = $2, lease_until = now() + make_interval(secs => $3),
            request_owner = case when request_owner = $1 then null else request_owner end
      where id = 1
        and (owner = $1
             or ((owner is null or lease_until is null or lease_until < now() or owner = $4)
                 and (request_owner is null or request_owner = $1 or request_until < now())))
      returning coalesce(request_owner is not null and request_until > now(), false) as wanted_elsewhere`,
    [owner, label, LEASE_SECONDS, replaces]
  );
  return rows[0] || null;
}
/* Ask the holder to let go. It sees this at its next renewal, and until the
   request runs out nobody but `owner` can take the free lease. */
export const REQUEST_SECONDS = 45;
export async function requestLease(owner) {
  const { rows } = await run(
    `update pix_whatsapp_lease set request_owner = $1, request_until = now() + make_interval(secs => $2)
      where id = 1 and (request_owner is null or request_owner = $1 or request_until < now()) returning id`,
    [owner, REQUEST_SECONDS]
  );
  return rows.length > 0;
}
export async function dropRequest(owner) {
  await run("update pix_whatsapp_lease set request_owner = null, request_until = null where id = 1 and request_owner = $1", [owner]);
}
export async function dropLease(owner) {
  await run("update pix_whatsapp_lease set owner = null, owner_label = null, lease_until = null where id = 1 and owner = $1", [owner]);
}
export async function leaseHolder() {
  const { rows } = await read("select owner, owner_label from pix_whatsapp_lease where id = 1 and lease_until > now()");
  return rows[0] || null;
}

/* The owner named on the lease in the last ten minutes, run out or not. One
   that let go properly leaves no name. */
export async function lastLeaseOwner() {
  const { rows } = await read("select owner from pix_whatsapp_lease where id = 1 and lease_until > now() - interval '10 minutes'");
  return rows[0]?.owner || null;
}

/* ── Recipients ── */
export async function listWaRecipients({ activeOnly = false } = {}) {
  const { rows } = await read(
    `select id, jid, kind, name, phone, active, added_by, created_at
       from pix_whatsapp_recipients ${activeOnly ? "where active" : ""}
      order by kind desc, created_at, id`
  );
  return rows;
}
export async function addWaRecipients(people, by = null) {
  if (!people.length) return [];
  const { rows } = await run(
    `insert into pix_whatsapp_recipients (jid, kind, name, phone, added_by)
     select j, k, n, p, $5 from unnest($1::text[], $2::text[], $3::text[], $4::text[]) as t(j, k, n, p)
     on conflict (jid) do nothing
     returning *`,
    [people.map((p) => p.jid), people.map((p) => p.kind), people.map((p) => p.name || null), people.map((p) => p.phone || null), by]
  );
  return rows;
}
export async function setWaRecipientActive(id, active) {
  const { rows } = await run("update pix_whatsapp_recipients set active = $2 where id = $1 returning *", [id, Boolean(active)]);
  return rows[0] || null;
}
export async function deleteWaRecipient(id) {
  const { rows } = await run("delete from pix_whatsapp_recipients where id = $1 returning *", [id]);
  return rows[0] || null;
}

/* ── Settings ── */
export async function getWaSettings() {
  const { rows } = await read("select * from pix_whatsapp_settings where id = 1");
  return rows[0];
}
/* sending_on is the main switch: off, nothing goes out, by schedule or by hand,
   and the number stays linked. enabled is the daily schedule alone.

   schedule_since moves only when the schedule itself changes. A slot earlier
   than it is not owed: switching the schedule on at 3 PM must not fire the
   9:00 AM report on the spot. */
export async function saveWaSettings({ sendingOn, enabled, sendTime, reportDay, includeBreakdown, includeHtml, includeExcel }, by = null) {
  const { rows } = await run(
    `update pix_whatsapp_settings
        set schedule_since = case when enabled is distinct from $1 or send_time is distinct from $2
                                    or report_day is distinct from $3
                                    or sending_on is distinct from $6 then now() else schedule_since end,
            enabled = $1, send_time = $2, report_day = $3, include_breakdown = $4, updated_by = $5,
            sending_on = $6, include_html = $7, include_excel = $8
      where id = 1 returning *`,
    [enabled, sendTime, reportDay, includeBreakdown, by, sendingOn, includeHtml, includeExcel]
  );
  return rows[0];
}

/* ── Scheduled runs ──
   Claimed again only if the server died part-way (unfinished for ten minutes)
   or somebody's message failed, up to three attempts. sentInSlot() is what
   keeps a second attempt from repeating messages that did arrive. */
export async function claimWaRun(slot, reportDate) {
  const { rows } = await run(
    `insert into pix_whatsapp_runs (slot, report_date) values ($1, $2)
     on conflict (slot) do update
        set claimed_at = now(), attempts = pix_whatsapp_runs.attempts + 1, finished_at = null
      where pix_whatsapp_runs.attempts < 3
        and pix_whatsapp_runs.claimed_at < now() - interval '10 minutes'
        and (pix_whatsapp_runs.finished_at is null or pix_whatsapp_runs.failed_count > 0)
     returning *`,
    [slot, reportDate]
  );
  return rows[0] || null;
}
export async function finishWaRun(slot, { sentCount = 0, failedCount = 0, error = null }) {
  await run(
    "update pix_whatsapp_runs set finished_at = now(), sent_count = $2, failed_count = $3, error = $4 where slot = $1",
    [slot, sentCount, failedCount, error]
  );
}
export async function sentInSlot(slot) {
  const { rows } = await run("select jid, part from pix_whatsapp_messages where slot = $1 and ok", [slot]);
  return new Set(rows.map((r) => `${r.jid}#${r.part}`));
}
export async function hasWaRun(slot) {
  const { rows } = await read("select 1 from pix_whatsapp_runs where slot = $1", [slot]);
  return rows.length > 0;
}
export async function lastWaRun() {
  const { rows } = await read(
    `select slot, report_date::text as report_date, attempts, finished_at, sent_count, failed_count, error
       from pix_whatsapp_runs order by claimed_at desc limit 1`
  );
  return rows[0] || null;
}

/* ── The message log ── */
export async function logWaMessage(m) {
  await run(
    `insert into pix_whatsapp_messages (message_id, jid, name, body, slot, part, report_date, ok, error, sent_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [m.messageId || null, m.jid, m.name || null, m.body, m.slot || null, m.part || 1, m.reportDate || null, m.ok, m.error || null, m.sentBy || null]
  );
}
export async function recentWaMessages(limit = 15) {
  const { rows } = await read(
    `select id, created_at, jid, name, slot, part, report_date::text as report_date, ok, error, sent_by
       from pix_whatsapp_messages order by created_at desc, id desc limit $1`, [limit]
  );
  return rows;
}
/* A phone that could not decrypt a message asks for it again, possibly after a
   restart has emptied the in-memory cache. */
export async function sentWaMessageBody(messageId) {
  const { rows } = await read("select body from pix_whatsapp_messages where message_id = $1 and ok limit 1", [messageId]);
  return rows[0]?.body || null;
}
export async function purgeWaMessages(days = 60) {
  await run("delete from pix_whatsapp_messages where created_at < now() - make_interval(days => $1)", [days]);
}
