import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import * as store from "./whatsapp-store.js";
import { FILE_MARK } from "./work-report.js";

/* ── The WhatsApp connection ─────────────────────────────────────────────────

   PIX links to a WhatsApp account the way WhatsApp Web does: an admin scans a
   QR code, or types an 8-character code into the phone. It is Baileys, an
   unofficial client — WhatsApp does not support it and can restrict a number
   that uses it, which the page says before anyone links.

   PIX only sends. It asks for no chat history and keeps nothing it receives.

   Only one server may be connected at a time (see the lease in
   whatsapp-store.js). `automatic` servers reconnect by themselves on boot and
   after a drop. The others — a local copy — connect only when an admin asks,
   and let go once nobody has the page open, so the live site can take over.
   takeOver() asks whichever server is connected to let go at once. */

const IDLE_RELEASE_MS = 5 * 60 * 1000;
const TICK_MS = 10_000;
const HANDOVER_MS = 35_000;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const fail = (message, status) => Object.assign(new Error(message), { status });

const quiet = {
  level: "silent",
  child() { return quiet; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
};

/**
 * What to do when the connection closes.
 *   "restart"  reconnect at once — normal straight after linking
 *   "retry"    reconnect with a growing delay; the login is fine
 *   "expired"  nobody scanned in time
 *   "logout"   the phone removed this device; the login is dead
 *   "stop"     reconnecting would not help, a person has to look
 */
export function closeAction(code, linked) {
  if (code === 515) return "restart";
  if (code === 401) return linked ? "logout" : "expired";
  if (code === 440 || code === 403 || code === 411) return "stop";
  return linked ? "retry" : "expired";
}

/* A phone number as WhatsApp wants it: digits with the country code. A bare
   10-digit Indian mobile gets 91. Returns null for anything else. */
export function cleanPhone(value) {
  const text = String(value || "").trim();
  if (!/^[+\d][\d\s().-]*$/.test(text)) return null;
  let digits = text.replace(/\D/g, "");
  if (!text.startsWith("+")) {
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (/^0[6-9]\d{9}$/.test(digits)) digits = `91${digits.slice(1)}`;
    else if (/^[6-9]\d{9}$/.test(digits)) digits = `91${digits}`;
    else if (digits.length <= 10) return null;
  }
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

/* Several numbers pasted at once: one per line, or separated by commas or
   semicolons. "Asha: 98765 43210" gives the number a name. */
export function parseNumbers(text) {
  const numbers = [], invalid = [], seen = new Set();
  for (const raw of String(text || "").split(/[\n,;]+/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const named = entry.match(/^(.*?[^\d\s+().:-].*?)\s*[:\-–]?\s*(\+?\d[\d\s().-]*)$/);
    const phone = cleanPhone(named ? named[2] : entry);
    if (!phone) { invalid.push(entry); continue; }
    if (seen.has(phone)) continue;
    seen.add(phone);
    numbers.push({ phone, name: named ? named[1].trim().slice(0, 80) : "" });
  }
  return { numbers, invalid };
}

/* Was this lease left by a PIX on this machine that no longer runs? A killed
   process cannot let go: `node --watch` on Windows kills the server at every
   file change, and the next one would be locked out by its own predecessor.
   A lease from another machine is never judged here; it has to run out. */
const runningHere = new Set();
export function leftBehind(owner, host = hostname()) {
  const [machine, pid, id] = String(owner || "").split("|");
  if (!id || machine !== host || runningHere.has(owner)) return false;
  // A restarted container gets the same process number again.
  if (Number(pid) === process.pid) return true;
  try { process.kill(Number(pid), 0); return false; } catch (err) { return err.code === "ESRCH"; }
}

export function createWhatsApp({ automatic = true, log = console, loadLibrary = () => import("baileys") } = {}) {
  const label = process.env.RAILWAY_ENVIRONMENT ? "the live site" : hostname();
  const owner = `${hostname()}|${process.pid}|${randomUUID()}`;
  runningHere.add(owner);
  let lib = null;
  let sock = null;
  let auth = null;
  let status = "idle";        // idle | connecting | qr | code | open | stopped
  let notice = "";
  let qr = "";
  let pairingCode = "";
  let me = null;
  let wanted = automatic;     // keep reconnecting?
  let holding = false;
  let renewedAt = 0;
  let attempts = 0;
  let retryTimer = null;
  let generation = 0;
  let lastLooked = Date.now();
  let busy = 0;               // sends in progress: never let go in the middle
  let ending = false;
  let groupCache = { at: 0, map: new Map() };
  const recent = new Map();   // message id → what was sent, for a phone that asks again

  const linked = () => Boolean(auth?.state.creds.account);

  async function closeSocket() {
    generation += 1;
    clearTimeout(retryTimer);
    const old = sock;
    sock = null;
    if (old) await Promise.resolve(old.end(undefined)).catch(() => {});
    await auth?.flush();
  }

  async function letGo() {
    await closeSocket();
    auth = null;
    if (holding) {
      holding = false;
      await store.dropLease(owner).catch(() => {});
    }
  }

  async function hold() {
    if (ending) return false;
    if (!(await store.takeLease(owner, label))) {
      const other = (await store.leaseHolder())?.owner;
      if (!leftBehind(other) || !(await store.takeLease(owner, label, other))) return false;
    }
    holding = true;
    renewedAt = Date.now();
    return true;
  }

  /* Every operation that opens or closes the connection runs in turn, so a
     double click or a timer cannot start a second socket beside the first. */
  let chain = Promise.resolve();
  const inTurn = (work) => {
    const next = chain.then(work, work);
    chain = next.catch(() => {});
    return next;
  };

  async function open({ phone = "" } = {}) {
    lib ||= await loadLibrary();
    await closeSocket();
    auth = await store.loadAuthState(lib);
    const mine = generation;
    const makeSocket = lib.makeWASocket || lib.default;
    status = "connecting";
    qr = ""; pairingCode = "";
    let askedForCode = false;

    const s = makeSocket({
      logger: quiet,
      auth: { creds: auth.state.creds, keys: lib.makeCacheableSignalKeyStore(auth.state.keys, quiet) },
      // The phone keeps getting its own notifications.
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      shouldIgnoreJid: (jid) => jid === "status@broadcast" || String(jid).endsWith("@newsletter"),
      getMessage: async (key) => {
        if (recent.has(key?.id)) return recent.get(key.id);
        const body = key?.fromMe ? await store.sentWaMessageBody(key.id).catch(() => null) : null;
        // A file's bytes are not kept, and its log line is not what was sent.
        return body && !body.startsWith(FILE_MARK) ? { conversation: body } : undefined;
      },
      cachedGroupMetadata: async (jid) => (Date.now() - groupCache.at < 10 * 60 * 1000 ? groupCache.map.get(jid) : undefined),
    });
    sock = s;
    const save = auth.saveCreds;
    s.ev.on("creds.update", () => {
      if (mine === generation) save().catch((err) => log.warn(`⚠ WhatsApp login could not be saved: ${err.message}`));
    });
    const forget = ({ id } = {}) => groupCache.map.delete(id);
    s.ev.on("group-participants.update", forget);
    s.ev.on("groups.update", (list) => list.forEach(forget));

    s.ev.on("connection.update", (update) => {
      if (mine !== generation) return;
      if (update.qr && !linked()) {
        if (!phone) { qr = update.qr; status = "qr"; notice = ""; }
        else if (!askedForCode) {
          // The first QR means WhatsApp is ready to be asked for a code.
          askedForCode = true;
          s.requestPairingCode(phone).then(
            (code) => { if (mine === generation) { pairingCode = code; status = "code"; notice = ""; } },
            (err) => inTurn(async () => {
              if (mine !== generation) return;
              await abandon(`WhatsApp refused that number: ${err.message}. Check it, or scan the QR code instead.`);
            })
          );
        }
      }
      if (update.connection === "open") {
        status = "open"; notice = ""; qr = ""; pairingCode = ""; attempts = 0; wanted = true;
        me = { id: s.user?.id, name: s.user?.name || "", phone: String(s.user?.id || "").split(/[:@]/)[0] };
        log.log("✓ WhatsApp connected");
      }
      if (update.connection === "close") {
        const code = update.lastDisconnect?.error?.output?.statusCode;
        inTurn(() => (mine === generation ? closed(code) : null)).catch((err) => log.warn(`⚠ WhatsApp: ${err.message}`));
      }
    });
  }

  // Linking did not finish: throw the half-made login away.
  async function abandon(message) {
    await closeSocket();
    await store.clearAuth();
    await letGo();
    status = "idle"; notice = message; qr = ""; pairingCode = ""; me = null;
  }

  async function closed(code) {
    const action = closeAction(code, linked());
    if (action === "restart") return open();
    if (action === "expired") return abandon("Linking ran out of time. Start again when your phone is ready.");
    if (action === "logout") return abandon("WhatsApp was logged out from the phone. Link it again to keep sending.");
    if (action === "stop") {
      wanted = false;
      await letGo();
      status = "stopped";
      notice = code === 440
        ? "Another program took over this WhatsApp login. Press Reconnect to take it back."
        : `WhatsApp refused the connection (code ${code}). Open WhatsApp on the phone to see if the number is restricted.`;
      log.warn(`⚠ WhatsApp stopped: ${notice}`);
      return undefined;
    }
    status = "connecting";
    const delay = Math.min(60_000, 2000 * 2 ** attempts++);
    const mine = generation;
    retryTimer = setTimeout(() => {
      inTurn(() => (mine === generation && holding ? open() : null)).catch((err) => { notice = err.message; });
    }, delay);
    retryTimer.unref?.();
    return undefined;
  }

  async function tick() {
    if (holding) {
      let lease = null;
      try {
        lease = await store.takeLease(owner, label);
        renewedAt = lease ? Date.now() : 0;
      } catch { /* the database blinked; judged on the age below */ }
      // Past this age another server may already have connected.
      if (Date.now() - renewedAt > (store.LEASE_SECONDS - 15) * 1000) {
        await inTurn(async () => { await letGo(); status = "idle"; });
        return;
      }
      // Asked for by another server. An automatic one stays `wanted`, so it
      // connects again as soon as the other has finished.
      if (lease?.wanted_elsewhere && !busy) {
        await inTurn(async () => {
          if (!automatic) wanted = false;
          if (linked()) { await letGo(); status = "idle"; notice = ""; }
          else await abandon("Linking was stopped because another PIX took over WhatsApp.");
        });
        return;
      }
      if (!automatic && !busy && Date.now() - lastLooked > IDLE_RELEASE_MS) {
        await inTurn(async () => { wanted = false; await letGo(); status = "idle"; notice = ""; });
      }
      return;
    }
    if (!wanted || ending) return;
    await inTurn(async () => {
      if (holding || !wanted || !(await store.hasSavedLogin()) || !(await hold())) return;
      await open();
    });
  }

  let timer = null;
  const safeTick = () => tick().catch((err) => {
    notice = err.message;
    // An unreadable login will not become readable by trying again.
    if (err.code === "WA_UNREADABLE") { wanted = false; status = "stopped"; return letGo(); }
    return undefined;
  });

  function needOpen() {
    if (status !== "open" || !sock) throw fail("WhatsApp is not connected on this server.", 409);
    return sock;
  }

  return {
    start() {
      timer = setInterval(safeTick, TICK_MS);
      timer.unref?.();
      const first = setTimeout(async () => {
        // Cut off while connected: carry on, even where nothing is automatic.
        if (!wanted && !holding) wanted = leftBehind(await store.lastLeaseOwner().catch(() => null));
        await safeTick();
      }, automatic ? 5000 : 1500);
      first.unref?.();
    },

    isOpen: () => status === "open" && Boolean(sock),

    async isElsewhere() { return !holding && Boolean(await store.leaseHolder()); },

    async view() {
      lastLooked = Date.now();
      const other = holding ? null : await store.leaseHolder();
      return {
        status: other && other.owner !== owner && !leftBehind(other.owner) ? "elsewhere" : status,
        otherServer: other?.owner_label || null,
        notice, qr, pairingCode, me, automatic,
        savedLogin: await store.hasSavedLogin(),
      };
    },

    /* Start linking a phone: by QR code, or by number when `phone` is given. */
    link({ phone = "" } = {}) {
      return inTurn(async () => {
        lastLooked = Date.now();
        if (status === "open") throw fail("WhatsApp is already linked. Log out first to link another number.", 409);
        if (!(await hold())) throw fail("WhatsApp is in use on another PIX server. Open WhatsApp Setting there.", 409);
        await closeSocket();
        await store.clearAuth();
        notice = "";
        try { await open({ phone }); } catch (err) { await letGo(); status = "idle"; throw err; }
      });
    },

    reconnect() {
      return inTurn(async () => {
        lastLooked = Date.now();
        if (status === "open") return;
        if (!(await store.hasSavedLogin())) throw fail("No WhatsApp number is linked yet.", 409);
        if (!(await hold())) throw fail("WhatsApp is in use on another PIX server.", 409);
        wanted = true; notice = ""; attempts = 0;
        try { await open(); } catch (err) { await letGo(); status = "stopped"; notice = err.message; throw err; }
      });
    },

    /* Move the connection here from the server that has it. */
    takeOver() {
      return inTurn(async () => {
        lastLooked = Date.now();
        if (holding) return;
        const until = Date.now() + HANDOVER_MS;
        if (!(await store.requestLease(owner))) throw fail("Another PIX is taking over WhatsApp right now. Try again in a minute.", 409);
        try {
          while (!(await hold())) {
            if (ending || Date.now() > until) {
              throw fail("The other PIX did not let go of WhatsApp. It may be sending a report, or running an older version. Try again, or close it.", 409);
            }
            await wait(1000);
          }
        } catch (err) { await store.dropRequest(owner).catch(() => {}); throw err; }
        notice = ""; attempts = 0;
        // Nothing linked yet: free to link a number here.
        if (!(await store.hasSavedLogin())) { await letGo(); status = "idle"; return; }
        wanted = true;
        try { await open(); } catch (err) { await letGo(); status = "stopped"; notice = err.message; throw err; }
      });
    },

    cancel() {
      return inTurn(async () => {
        if (status === "open" || linked()) return;
        await abandon("");
      });
    },

    logout() {
      return inTurn(async () => {
        if (!holding && !(await hold())) throw fail("WhatsApp is connected on another PIX server. Log out there.", 409);
        const current = status === "open" ? sock : null;
        generation += 1;      // our own logout must not be handled as a dropped line
        let told = false;
        if (current) {
          try { await current.logout(); told = true; await wait(500); } catch { /* reported below */ }
        }
        await abandon(told ? "Logged out." : "Logged out of PIX. If PIX is still listed under Linked devices on the phone, remove it there too.");
      });
    },

    async groups() {
      const all = await needOpen().groupFetchAllParticipating();
      groupCache = { at: Date.now(), map: new Map(Object.entries(all)) };
      return Object.values(all)
        // An announcement group only takes messages from its admins; the
        // community parent is a container, not a chat.
        .filter((g) => !g.isCommunity)
        .map((g) => ({ id: g.id, name: g.subject || "Unnamed group", size: g.size || g.participants?.length || 0, adminsOnly: Boolean(g.announce) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    /* phone → WhatsApp address, only for numbers that are on WhatsApp. */
    async lookup(phones) {
      const found = new Map();
      for (const phone of phones) {
        const [hit] = (await needOpen().onWhatsApp(phone)) || [];
        if (hit?.exists) found.set(phone, hit.jid || `${phone}@s.whatsapp.net`);
      }
      return found;
    },

    /* `message` is text, or a file: { name, mimetype, data }. */
    async send(jid, message) {
      const s = needOpen();
      busy += 1;
      try {
        const sent = await s.sendMessage(jid, message.data
          ? { document: message.data, mimetype: message.mimetype, fileName: message.name }
          : { text: message, linkPreview: null });
        // A phone that could not read it asks again; answer with the same one.
        if (sent?.key?.id && sent.message) {
          recent.set(sent.key.id, sent.message);
          if (recent.size > 300) recent.delete(recent.keys().next().value);
        }
        return sent?.key?.id || null;
      } finally { busy -= 1; }
    },

    async shutdown() {
      ending = true;
      clearInterval(timer);
      await inTurn(letGo);
    },
  };
}
