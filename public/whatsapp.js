/* ── WhatsApp Setting (admin) ──
   Loaded after app.js and uses its globals (state, escapeHtml, isAdminRole,
   handleSignedOut). The server refuses anyone but an admin on every
   /api/whatsapp route; hiding the page is only courtesy. */
(() => {
  const $ = (id) => document.getElementById(id);
  const view = $("whatsapp-view");
  if (!view) return;

  const esc = (value) => escapeHtml(String(value ?? ""));
  let data = null;
  let timer = null;
  let visible = false;
  let settingsDirty = false;
  let linkMode = "qr";
  let drawnConnection = "";
  let groups = null;
  let groupsBusy = false;
  let jobSeen = false;

  function say(text, tone = "") {
    $("wa-message").textContent = text || "";
    $("wa-message").className = `report-message${tone ? ` is-${tone}` : ""}`;
  }

  async function call(path = "", body) {
    try {
      const response = await fetch(`/api/whatsapp${path}`, {
        method: body ? "POST" : "GET",
        credentials: "same-origin",
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) handleSignedOut();
      return { ok: response.ok, payload, error: payload.error || "That did not work. Try again." };
    } catch {
      return { ok: false, payload: {}, error: "PIX could not be reached. Check your connection." };
    }
  }

  // One action at a time per button, with its result in the message line.
  async function act(button, path, body, done) {
    if (button) button.disabled = true;
    const result = await call(path, body);
    if (button) button.disabled = false;
    if (result.ok) { if (done) say(typeof done === "function" ? done(result.payload) : done, "success"); }
    else say(result.error, "error");
    await load();
    return result;
  }

  const clock = (at) => new Date(at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });
  const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

  /* ── Account ── */
  const STATUS = {
    idle: ["Not linked", "is-off"], connecting: ["Connecting…", ""], qr: ["Waiting for scan", ""], code: ["Waiting for code", ""],
    open: ["Connected", "is-ready"], stopped: ["Stopped", "is-off"], elsewhere: ["Connected on another server", ""],
  };

  function drawConnection() {
    const c = data.connection;
    const [label, tone] = c.status === "idle" && c.savedLogin ? ["Not connected", "is-off"] : STATUS[c.status] || STATUS.idle;
    $("wa-status").textContent = label;
    $("wa-status").className = `report-status ${tone}`;

    const signature = JSON.stringify([c, linkMode]);
    if (signature === drawnConnection) return;       // keeps the number being typed
    drawnConnection = signature;

    const note = c.notice ? `<p class="report-message is-error">${esc(c.notice)}</p>` : "";
    const cancel = `<button type="button" class="btn-ghost wa-inline-btn" data-wa="cancel">Cancel</button>`;
    const logout = `<button type="button" class="btn-ghost wa-inline-btn" data-wa="logout">Log out</button>`;
    let html;
    if (c.status === "open") {
      html = `<p class="wa-text">Linked to <strong>+${esc(c.me?.phone)}</strong>${c.me?.name ? ` (${esc(c.me.name)})` : ""}.</p>${logout}`;
    } else if (c.status === "elsewhere") {
      html = `<p class="wa-text">Another PIX server${c.otherServer ? ` (${esc(c.otherServer)})` : ""} is using WhatsApp right now. Load groups, send and log out there. If that server was just closed, this clears within a minute.</p>`;
    } else if (c.status === "qr") {
      html = `<div class="wa-qr"><img src="${esc(c.qrImage)}" alt="QR code to link WhatsApp" />
        <ol class="wa-steps"><li>Open WhatsApp on the phone</li><li>Go to Settings, then Linked devices</li><li>Tap Link a device</li><li>Point the phone at this code</li></ol></div>${cancel}`;
    } else if (c.status === "code") {
      const code = String(c.pairingCode || "");
      html = `<div class="wa-qr"><span class="wa-code">${esc(`${code.slice(0, 4)}-${code.slice(4)}`)}</span>
        <ol class="wa-steps"><li>Open WhatsApp on that phone</li><li>Go to Settings, then Linked devices</li><li>Tap Link a device, then Link with phone number instead</li><li>Type this code</li></ol></div>${cancel}`;
    } else if (c.status === "connecting") {
      html = `<p class="wa-text">Connecting to WhatsApp…</p>${c.savedLogin ? logout : cancel}`;
    } else if (c.savedLogin) {
      html = `<p class="wa-text">A number is linked, but this server is not connected to it.</p>
        <div class="wa-actions"><button type="button" class="btn-primary wa-inline-btn" data-wa="reconnect">Reconnect</button>${logout}</div>`;
    } else {
      html = `<div class="wa-actions" role="group" aria-label="How to log in">
          <button type="button" class="${linkMode === "qr" ? "btn-secondary" : "btn-ghost"} wa-inline-btn" data-wa-mode="qr" aria-pressed="${linkMode === "qr"}">Scan QR code</button>
          <button type="button" class="${linkMode === "phone" ? "btn-secondary" : "btn-ghost"} wa-inline-btn" data-wa-mode="phone" aria-pressed="${linkMode === "phone"}">Use phone number</button>
        </div>
        ${linkMode === "qr"
          ? `<button type="button" class="btn-primary wa-inline-btn" data-wa="link-qr">Show QR code</button>`
          : `<form class="wa-link" id="wa-phone-form"><label class="field"><span class="field-label">WhatsApp number</span>
              <input type="tel" id="wa-phone" placeholder="+91 98765 43210" autocomplete="off" required /></label>
              <button type="submit" class="btn-primary wa-inline-btn">Get code</button></form>`}`;
    }
    $("wa-connection").innerHTML = `<div class="wa-link">${note}${html}</div>`;
  }

  /* ── Schedule ── */
  function drawSettings() {
    const s = data.settings;
    if (!settingsDirty) {
      $("wa-sending-on").checked = s.sendingOn;
      $("wa-enabled").checked = s.enabled;
      $("wa-time").value = s.sendTime;
      $("wa-day").value = s.reportDay;
      $("wa-html").checked = s.includeHtml;
      $("wa-excel").checked = s.includeExcel;
      $("wa-breakdown").checked = s.includeBreakdown;
    }
    $("wa-save").textContent = settingsDirty ? "Save settings •" : "Save settings";
    let text = "The daily schedule is off.";
    if (!s.sendingOn) text = "WhatsApp sending is off. Nothing will go out.";
    else if (s.enabled && !data.connection.automatic) text = "The schedule is on, but this server does not run it. The live site sends the reports.";
    else if (s.enabled) text = `Next report: ${clock(s.nextAt)} IST.`;
    const run = data.lastRun;
    if (run) {
      text += run.finished_at
        ? ` Last: ${run.slot}, sent to ${run.sent_count}${run.failed_count ? `, ${run.failed_count} failed${run.error ? ` (${run.error})` : ""}` : ""}.`
        : ` The ${run.slot} report is being sent.`;
    }
    $("wa-next").textContent = text;
  }

  /* ── Recipients ── */
  function drawRecipients() {
    const list = data.recipients;
    const on = list.filter((r) => r.active).length;
    $("wa-count").textContent = `${on} of ${list.length} selected`;
    $("wa-recipients").innerHTML = list.length ? list.map((r) => {
      const title = r.name || (r.phone ? `+${r.phone}` : r.jid);
      const detail = r.kind === "group" ? "Group" : r.name ? `+${r.phone}` : "Number";
      return `<div class="report-row wa-row"><label class="wa-person"><input type="checkbox" data-wa-active="${r.id}" ${r.active ? "checked" : ""} />
        <span>${esc(title)} <small>${esc(detail)}</small></span></label>
        <button type="button" class="report-remove" data-wa-remove="${r.id}" aria-label="Remove ${esc(title)}">Remove</button></div>`;
    }).join("") : `<div class="report-empty">No numbers or groups yet. Add some above.</div>`;
  }

  function drawGroups() {
    const box = $("wa-groups");
    if (data.connection.status !== "open") {
      groups = null;
      box.innerHTML = `<p class="report-hint">Connect WhatsApp to see its groups.</p>`;
      return;
    }
    if (!groups) {
      box.innerHTML = `<button type="button" class="btn-secondary wa-inline-btn" data-wa="load-groups" ${groupsBusy ? "disabled" : ""}>${groupsBusy ? "Loading…" : "Show groups"}</button>`;
      return;
    }
    if (box.querySelector("[data-wa=add-groups]")) return;       // keeps the ticks being made
    const added = new Set(data.recipients.map((r) => r.jid));
    const open = groups.filter((g) => !added.has(g.id));
    box.innerHTML = open.length
      ? `<div class="report-list">${open.map((g) => `<label class="wa-pick"><input type="checkbox" value="${esc(g.id)}" /><span>${esc(g.name)}</span>
          <small>${g.size} members${g.adminsOnly ? ", admins only" : ""}</small></label>`).join("")}</div>
        <button type="button" class="btn-secondary wa-inline-btn" data-wa="add-groups">Add selected groups</button>`
      : `<p class="report-hint">${groups.length ? "Every group is already on the list." : "This number is not in any group."}</p>`;
  }

  /* ── Sending ── */
  function drawSending() {
    if (!$("wa-date").value) $("wa-date").value = data.today;
    $("wa-date").max = data.today;
    const job = data.job;
    $("wa-send-btn").disabled = Boolean(job?.running) || data.connection.status !== "open" || !data.settings.sendingOn;
    $("wa-send-btn").title = !data.settings.sendingOn ? "WhatsApp sending is switched off." : data.connection.status !== "open" ? "Connect WhatsApp first." : "";
    if (job?.running) { jobSeen = true; $("wa-job").textContent = `Sending: ${job.done} of ${job.total} done.`; }
    else if (job && jobSeen) {
      $("wa-job").textContent = job.error ? `Sending stopped: ${job.error}`
        : `Sent to ${job.done - job.failed} of ${job.total}.${job.failures.length ? ` ${job.failures.map((f) => `${f.name}: ${f.error}`).join(" ")}` : ""}`;
    }
    $("wa-recent").innerHTML = data.recent.length ? data.recent.map((m) => `<div class="report-row wa-row">
        <span>${esc(m.name || m.jid)} <small>${esc(m.report_date ? `${day(m.report_date)} report, part ${m.part}` : "")}${m.sent_by ? `, by ${esc(m.sent_by)}` : ""}</small>
        ${m.ok ? "" : `<br><span class="is-error">${esc(m.error)}</span>`}</span>
        <small>${m.ok ? "Sent" : "Failed"} ${esc(clock(m.created_at))}</small></div>`).join("")
      : `<div class="report-empty">Nothing has been sent yet.</div>`;
  }

  async function load() {
    clearTimeout(timer);
    if (!visible || !isAdminRole(state.user?.role)) return;
    const { ok, payload, error } = await call();
    if (!visible) return;
    if (ok) {
      data = payload;
      drawConnection(); drawSettings(); drawRecipients(); drawGroups(); drawSending();
    } else say(error, "error");
    const quick = data && (["connecting", "qr", "code"].includes(data.connection.status) || data.job?.running);
    clearTimeout(timer);
    timer = setTimeout(load, quick ? 2000 : 15000);
  }

  document.addEventListener("pix:view", (event) => {
    visible = event.detail === "whatsapp";
    if (visible) { say(""); load(); } else clearTimeout(timer);
  });

  view.addEventListener("click", async (event) => {
    const mode = event.target.closest("[data-wa-mode]");
    if (mode) { linkMode = mode.dataset.waMode; drawConnection(); return; }
    const remove = event.target.closest("[data-wa-remove]");
    if (remove) {
      const person = data.recipients.find((r) => r.id === Number(remove.dataset.waRemove));
      const name = person?.name || `+${person?.phone}`;
      if (window.confirm(`Remove ${name} from the list?`)) await act(remove, "/recipients/delete", { id: person.id }, `Removed ${name}.`);
      return;
    }
    const button = event.target.closest("[data-wa]");
    if (!button) return;
    const what = button.dataset.wa;
    if (what === "link-qr") { say(""); await act(button, "/link", { mode: "qr" }); }
    if (what === "reconnect") { say(""); await act(button, "/reconnect", {}); }
    if (what === "cancel") await act(button, "/cancel", {});
    if (what === "logout" && window.confirm("Log out of WhatsApp? Reports stop until a number is linked again.")) await act(button, "/logout", {});
    if (what === "load-groups") {
      groupsBusy = true; drawGroups();
      const { ok, payload, error } = await call("/groups");
      groupsBusy = false;
      if (ok) groups = payload.groups; else say(error, "error");
      drawGroups();
    }
    if (what === "add-groups") {
      const ids = [...$("wa-groups").querySelectorAll("input:checked")].map((box) => box.value);
      if (!ids.length) { say("Choose at least one group.", "error"); return; }
      button.disabled = true;
      const { ok, payload, error } = await call("/recipients/groups", { ids });
      if (ok) { say(`Added ${payload.added} ${payload.added === 1 ? "group" : "groups"}.`, "success"); $("wa-groups").innerHTML = ""; }
      else { say(error, "error"); button.disabled = false; }
      await load();
    }
  });

  view.addEventListener("change", async (event) => {
    const box = event.target.closest("[data-wa-active]");
    if (box) await act(box, "/recipients/active", { id: Number(box.dataset.waActive), active: box.checked });
  });

  $("wa-settings").addEventListener("input", () => { settingsDirty = true; if (data) drawSettings(); });
  $("wa-settings").addEventListener("submit", async (event) => {
    event.preventDefault();
    const sent = {
      sendingOn: $("wa-sending-on").checked, enabled: $("wa-enabled").checked, sendTime: $("wa-time").value, reportDay: $("wa-day").value,
      includeHtml: $("wa-html").checked, includeExcel: $("wa-excel").checked, includeBreakdown: $("wa-breakdown").checked,
    };
    $("wa-save").disabled = true;
    const { ok, error } = await call("/settings", sent);
    $("wa-save").disabled = false;
    if (ok) { settingsDirty = false; say("Settings saved.", "success"); } else say(error, "error");
    await load();
  });

  view.addEventListener("submit", async (event) => {
    if (event.target.id === "wa-phone-form") {
      event.preventDefault();
      say("");
      await act(event.target.querySelector("button"), "/link", { mode: "phone", phone: $("wa-phone").value });
    }
    if (event.target.id === "wa-add-numbers") {
      event.preventDefault();
      const { ok, payload } = await act(event.target.querySelector("button"), "/recipients", { numbers: $("wa-numbers").value }, (p) => [
        `Added ${p.added}.`,
        p.existing ? `${p.existing} already on the list.` : "",
        p.notOnWhatsApp.length ? `Not on WhatsApp: ${p.notOnWhatsApp.join(", ")}.` : "",
        p.invalid.length ? `Not valid: ${p.invalid.join(", ")}.` : "",
      ].filter(Boolean).join(" "));
      // What could not be added stays in the box to be corrected.
      if (ok) $("wa-numbers").value = [...payload.invalid, ...payload.notOnWhatsApp].join("\n");
    }
  });

  $("wa-preview-btn").addEventListener("click", async () => {
    const button = $("wa-preview-btn");
    button.disabled = true;
    const { ok, payload, error } = await call(`/preview?date=${encodeURIComponent($("wa-date").value)}`);
    button.disabled = false;
    if (!ok) { say(error, "error"); return; }
    // Escaped first, so the only markup is the bold added here.
    $("wa-preview").innerHTML = payload.messages.map((m) => `<div class="wa-bubble">${esc(m).replace(/\*([^*\n]+)\*/g, "<strong>$1</strong>")}</div>`).join("")
      + payload.files.map((f) => `<div class="wa-bubble">📎 <a download="${esc(f.name)}" href="data:${esc(f.mimetype)};base64,${f.base64}">${esc(f.name)}</a></div>`).join("");
    $("wa-preview").hidden = false;
  });

  $("wa-send-btn").addEventListener("click", async () => {
    const count = data.recipients.filter((r) => r.active).length;
    if (!count) { say("Select at least one number or group first.", "error"); return; }
    const date = $("wa-date").value || data.today;
    if (!window.confirm(`Send the ${day(date)} report on WhatsApp to ${count} ${count === 1 ? "recipient" : "recipients"} now?`)) return;
    jobSeen = true;
    await act($("wa-send-btn"), "/send-now", { date });
  });
})();
