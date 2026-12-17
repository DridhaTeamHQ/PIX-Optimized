/* ── AI Content Writer panel (Review page, QA only) ──
   Loaded after app.js and uses its globals (state, canReviewRole,
   loadReviewQueue, openSavedPost, setView, escapeHtml). The server enforces
   the role on every /api/ai-writer route; hiding the panel is only courtesy. */
(() => {
  const AI_WRITER_ID = "ai-content-writer";
  const $ = (id) => document.getElementById(id);
  const panel = $("ai-writer-panel");
  if (!panel) return;

  const els = {
    name: $("ai-writer-name"), summary: $("ai-writer-summary"), status: $("ai-writer-status"),
    run: $("ai-writer-run"), max: $("ai-writer-max"), train: $("ai-writer-train"),
    form: $("ai-writer-add"), url: $("ai-writer-url"), label: $("ai-writer-label"), stateHint: $("ai-writer-state"),
    category: $("ai-writer-category"), sources: $("ai-writer-sources"), style: $("ai-writer-style"), runs: $("ai-writer-runs"),
    interval: $("ai-writer-interval"), custom: $("ai-writer-custom"), customWrap: $("ai-writer-custom-wrap"),
    ack: $("ai-writer-ack"), states: $("ai-writer-states"), dirty: $("ai-writer-dirty"), next: $("ai-writer-next"), more: $("ai-writer-more"),
    stop: $("ai-writer-stop"),
  };
  const PRESETS = new Set(["0", "30", "60", "120", "240", "360", "720", "1440"]);
  const RUN_LABEL = "⚡ AI Writer";

  function everyLabel(min) {
    if (!min) return "manual only";
    if (min % 1440 === 0) return min === 1440 ? "once a day" : `every ${min / 1440} days`;
    if (min % 60 === 0) return min === 60 ? "every 1 hour" : `every ${min / 60} hours`;
    return `every ${min} min`;
  }
  let writerName = "AI Content Writer";
  let pollTimer = null;
  let lastRunId = null;

  const esc = (v) => (typeof escapeHtml === "function" ? escapeHtml(v) : String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`));
  const isReviewer = () => typeof canReviewRole === "function" && canReviewRole(state?.user?.role);
  const when = (at) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—");

  function setStatus(msg, kind) {
    els.status.textContent = msg || "";
    els.status.className = "status-text" + (kind ? ` ${kind}` : "");
  }

  async function api(path, options = {}) {
    const res = await fetch(`/api/ai-writer/${path}`, {
      credentials: "same-origin",
      headers: options.body ? { "Content-Type": "application/json" } : undefined,
      ...options,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  }

  function render(s) {
    writerName = s.name || writerName;
    els.name.textContent = writerName;
    const l = s.last24h || {};
    const cfg = s.settings || {};
    els.summary.textContent = s.running
      ? "Visiting the sources and writing now…"
      : `${l.written || 0} written in 24h · ${l.approved || 0} approved · ${s.sources.length} source${s.sources.length === 1 ? "" : "s"} · ${everyLabel(cfg.interval_min)}`;
    els.run.disabled = s.running;
    els.run.textContent = s.running ? "⏳ Writing…" : RUN_LABEL;
    els.stop.hidden = !s.running;
    els.stop.disabled = Boolean(s.stopping);
    els.stop.textContent = s.stopping ? "Stopping…" : "■ Stop";
    // A run started elsewhere (schedule, another reviewer) gets followed too.
    if (s.running) startPolling();

    // The box shows what is saved — unless QA has changes not yet acknowledged.
    if (!settingsDirty) {
      const v = String(cfg.interval_min ?? 60);
      const isPreset = PRESETS.has(v);
      els.interval.value = isPreset ? v : "custom";
      els.customWrap.hidden = isPreset;
      els.custom.value = isPreset ? "" : v;
      els.max.value = cfg.max_per_run || 5;
      renderStates(s.sources || [], cfg.states || []);
    }
    els.next.textContent = s.running ? ""
      : !cfg.interval_min ? "Automatic visits are off — press ⚡ AI Writer to fetch articles."
      : s.nextRunAt ? `Next automatic visit around ${new Date(s.nextRunAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
        + (cfg.updatedBy ? ` · frequency set by ${cfg.updatedBy}` : "")
      : "First automatic visit within a few minutes.";
    if (countBadge) {
      countBadge.textContent = String(l.awaiting || 0);
      countBadge.hidden = !l.awaiting;
      countBadge.title = `${l.awaiting || 0} AI articles awaiting review`;
    }

    els.sources.innerHTML = s.sources.length
      ? s.sources.map((src) => `
        <li>
          <span class="ai-src-main"><strong>${esc(src.label || src.url)}</strong>
            <a href="${esc(src.url)}" target="_blank" rel="noopener noreferrer">${esc(src.url)}</a></span>
          ${src.state_hint ? `<span class="status-pill">${esc(src.state_hint)}</span>` : ""}
          ${src.category_hint ? `<span class="status-pill">${esc(src.category_hint)}</span>` : ""}
          <button type="button" class="btn-ghost" data-remove="${src.id}">Remove</button>
        </li>`).join("")
      : `<li class="ai-empty">No sources yet — add the news sites or RSS feeds the writer should watch.</li>`;

    const st = s.style;
    els.style.innerHTML = st
      ? `<p class="desc">Trained ${esc(when(st.trainedAt))} on <strong>${st.trainedOn}</strong> posts by your writers from the last 24 hours
           (${st.approvedShare ?? 0}% approved). Those posts were only read, never changed.</p>
         <p class="desc">Headlines ≈ ${st.stats.headlineAvgChars} chars${st.stats.bracketShare >= 30 ? ", with a [highlighted] part" : ""} ·
           ${st.stats.bulletCount} bullets of ≈ ${st.stats.bulletAvgChars} chars, marked “${esc(st.stats.bulletMarker)}”</p>
         <ul class="ai-guide">${st.guide.map((g) => `<li>${esc(g)}</li>`).join("")}</ul>`
      : `<p class="desc">Not trained yet. It trains itself before its first run, or press “Retrain on last 24h”.</p>`;

    els.runs.innerHTML = s.runs.length
      ? s.runs.map((r) => {
          const w = r.stats?.written || [];
          const sk = r.stats?.skipped || [];
          const state = !r.finished_at ? (r.stop_requested ? "stopping" : "running")
            : r.error ? `failed — ${esc(r.error)}`
            : `${w.length} written, ${sk.length} skipped${r.stats?.stopped ? ` · stopped${r.stopped_by ? ` by ${esc(r.stopped_by)}` : ""}` : ""}`;
          return `<li><details><summary>${esc(when(r.started_at))} · ${esc(r.trigger || "")} · ${state}</summary>
            ${w.length ? `<ul>${w.map((x) => `<li><button type="button" class="link-btn" data-open="${esc(x.id)}">${esc(x.headline)}</button>
              <span class="ai-dim">${esc([x.category, x.state, x.attention > 1 ? `${x.attention} sources` : "", x.image === "web" ? "image from web" : x.image === "none" ? "no image found" : ""].filter(Boolean).join(" · "))}</span></li>`).join("")}</ul>` : ""}
            ${sk.length ? `<p class="ai-dim">Skipped: ${sk.slice(0, 8).map((x) => `${esc(x.title)} (${esc(x.reason)})`).join("; ")}</p>` : ""}
            ${(r.stats?.log || []).length ? `<p class="ai-dim">${r.stats.log.map(esc).join("<br>")}</p>` : ""}
          </details></li>`;
        }).join("")
      : `<li class="ai-empty">No runs yet.</li>`;
    return s;
  }

  /* ── Dashboard ── last/next scrape, today's pipeline, story feed, sources.
     Fed by /api/ai-writer/dashboard, which is the status payload plus the
     feed and counts, so one request draws the whole panel. */
  const dashEl = $("ai-dash");
  let dash = null;
  let dashTab = "feed";
  const FF = { state: "", area: "", cat: "", src: "", status: "" };
  const STATUS = {
    queued: ["is-draft", "Detected"], drafting: ["is-draft", "AI drafting"], awaiting: ["", "Awaiting approval"],
    approved: ["is-approved", "Approved"], rejected: ["is-rejected", "Rejected"], published: ["is-published", "Published"],
    skipped: ["is-draft", "Skipped"], minor: ["is-draft", "Not breaking/trending"], covered: ["is-draft", "Already covered"], deleted: ["is-rejected", "Deleted"],
  };
  const CITY = { bangalore: "Bengaluru", bengaluru: "Bengaluru", bombay: "Mumbai", mumbai: "Mumbai", delhi: "Delhi", chennai: "Chennai",
    hyderabad: "Hyderabad", kolkata: "Kolkata", pune: "Pune", mysuru: "Mysuru", mysore: "Mysuru", mangaluru: "Mangaluru", mangalore: "Mangaluru", hubballi: "Hubballi" };
  function areaOf(...urls) {
    for (const u of urls) {
      const m = String(u || "").toLowerCase().match(/\/cit(?:y|ies)\/([a-z-]+)/) || String(u || "").toLowerCase().match(new RegExp(`(${Object.keys(CITY).join("|")})`));
      if (m) return CITY[m[1]] || m[1].replace(/(^|-)([a-z])/g, (_, d, c) => (d ? " " : "") + c.toUpperCase());
    }
    return "";
  }
  const rel = (at) => {
    if (!at) return "—";
    const m = Math.max(0, Math.round((Date.now() - new Date(at)) / 60000));
    if (m < 1) return "just now";
    if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h} h ${m % 60} min ago` : when(at);
  };
  const plain = (h) => String(h || "").replace(/[[\]]/g, "");
  const mostCommon = (list) => {
    const n = new Map();
    for (const v of list.filter(Boolean)) n.set(v, (n.get(v) || 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  };
  const catOf = (e) => (e.breaking ? "breaking" : "trending");
  const catImg = (e) => `<img class="ai-cat" src="./assests/${e.breaking ? "Braking" : "Trending"}.svg" alt="${e.breaking ? "Breaking" : "Trending"}">`;

  function decorate(s) {
    const srcById = new Map(s.sources.map((x) => [String(x.id), x]));
    for (const e of s.feed) {
      e.srcList = (e.sourceIds || []).map((id) => srcById.get(String(id))).filter(Boolean);
      e.area = areaOf(e.url, ...(e.sourceUrls || []));
    }
  }

  function countdown() {
    if (!dash) return "--:--";
    const cfg = dash.settings || {};
    if (!cfg.interval_min) return "Paused";
    if (dash.running) return "Scraping…";
    if (!dash.nextRunAt) return "Soon";
    const left = Math.max(0, Math.round((new Date(dash.nextRunAt) - Date.now()) / 1000));
    if (!left) return "Any moment";
    const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), sec = left % 60;
    return (h ? `${h}:${String(m).padStart(2, "0")}` : String(m).padStart(2, "0")) + `:${String(sec).padStart(2, "0")}`;
  }

  function renderDash() {
    if (!dashEl || !dash) return;
    const s = dash;
    const cfg = s.settings || {};
    const paused = !cfg.interval_min;
    const p = s.pipeline || {};
    const chosen = (s.settings?.states || []);
    const allStates = [...new Set(s.sources.filter((x) => x.active && x.state_hint).map((x) => x.state_hint))];
    const stateName = chosen.length ? chosen.join(", ") : allStates.length > 1 ? `all states (${allStates.join(", ")})` : allStates[0] || "";
    const step = (key, label, status, cls = "") =>
      `<button type="button" class="${cls}" data-dash="pipe" data-v="${status}"><b>${Number(p[key] || 0)}</b><span>${label}</span></button>`;

    const opts = (list) => [...new Set(list.filter(Boolean))].sort().map((v) => [v, v]);
    const sel = (k, lab, options) => `<label>${lab}<select data-ff="${k}"><option value="">All</option>${options.map(([v, t]) =>
      `<option value="${esc(v)}" ${FF[k] === v ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;
    const L = s.feed.filter((e) => (!FF.state || e.state === FF.state) && (!FF.area || e.area === FF.area)
      && (!FF.cat || catOf(e) === FF.cat) && (!FF.src || (e.sourceIds || []).map(String).includes(FF.src))
      && (!FF.status || e.status === FF.status));

    const row = (e) => {
      const [cls, label] = STATUS[e.status] || ["is-draft", e.status];
      const inReview = Boolean(e.postId) && e.status !== "deleted";
      const names = e.srcList.map((x) => x.label || x.url).join(", ");
      const meta = [[e.area, e.state].filter(Boolean).join(", "), `found ${rel(e.foundAt)}`, names,
        e.attention > 1 ? `${e.attention} sources merged into one story` : ""].filter(Boolean).join(" · ");
      const img = !inReview ? "" : e.imageFrom === "web"
        ? `<span class="status-pill is-web">Image found online</span>`
        : e.imageFrom === "source" ? `<span class="status-pill is-src">Image from source</span>`
        : `<span class="status-pill is-src">No image found</span>`;
      const right = inReview
        ? `<button type="button" class="btn-ghost" data-open="${esc(e.postId)}">Open in Review</button>`
        : `<span class="ai-note">${esc(e.status === "queued" ? "Writing next"
            : e.status === "drafting" ? "Writing now"
            : e.status === "skipped" ? `Skipped: ${e.reason || "not written"}`
            : e.status === "covered" ? "Already covered by the desk"
            : e.status === "deleted" ? "The post was deleted" : "")}</span>`;
      return `<li class="review-item is-ai${e.breaking ? " is-breaking" : ""}">
          ${e.image ? `<img class="review-thumb" alt="" loading="lazy" src="${esc(e.image)}">` : `<span class="review-thumb is-empty" aria-hidden="true"></span>`}
          <div class="review-item-main">
            <span class="review-item-title">${esc(plain(e.headline || e.title))}</span>
            <span class="review-item-meta">${esc(meta)}</span>
            <span class="ai-pills"><span class="status-pill ${cls}">${label}</span>${catImg(e)}${img}</span>
          </div>
          <div class="review-item-actions">${right}</div>
        </li>`;
    };

    const feed = `<div class="ai-selects">
        ${sel("state", "State", opts(s.feed.map((e) => e.state)))}
        ${sel("area", "Area", opts(s.feed.map((e) => e.area)))}
        ${sel("cat", "Category", [["breaking", "Breaking"], ["trending", "Trending"]])}
        ${sel("src", "Source", s.sources.map((x) => [String(x.id), x.label || x.url]))}
        ${sel("status", "Status", Object.entries(STATUS).map(([k, v]) => [k, v[1]]))}
        <button type="button" class="btn-ghost" data-dash="reset">Reset</button>
      </div>
      <ul class="review-list">${L.length ? L.map(row).join("")
        : `<li class="review-empty">${s.feed.length ? "No stories match these filters." : "No stories found yet today. Press ⚡ AI Writer to visit the sources."}</li>`}</ul>`;

    const today = (id) => s.feed.filter((e) => (e.sourceIds || []).map(String).includes(String(id))).length;
    const SRC_ST = { active: ["is-approved", "Active"], error: ["is-rejected", "Error"], paused: ["is-draft", "Paused"], waiting: ["is-draft", "Not visited yet"] };
    const sources = s.sources.length ? `<div class="ai-table-wrap"><table class="ai-table"><thead><tr>
        <th>Source website</th><th>Status</th><th>Last checked</th><th class="num">Stories today</th><th class="num">Headlines (last visit)</th><th>Note</th></tr></thead><tbody>
        ${s.sources.map((x) => { const [c, l] = SRC_ST[x.status] || SRC_ST.waiting; return `<tr>
          <td><strong>${esc(x.label || x.url)}</strong><br><a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.url)}</a></td>
          <td><span class="status-pill ${c}">${l}</span></td>
          <td style="white-space:nowrap">${esc(rel(x.lastChecked))}</td>
          <td class="num">${today(x.id)}</td>
          <td class="num">${x.headlines ?? "—"}</td>
          <td>${esc(x.error || (x.status === "active" ? "Breaking and trending sections scanned" : x.status === "paused" ? "Not visited while paused" : "Visited on the next scrape"))}</td></tr>`; }).join("")}
        </tbody></table></div>
        <p class="status-text" style="margin-top:12px">${stateName ? `Scraping: ${esc(stateName)}. ` : ""}Add or remove sources under “Sources, training &amp; run history” below.</p>`
      : `<p class="status-text">No sources yet. Add them under “Sources, training &amp; run history” below.</p>`;

    const how = `<div class="ai-flow">
        <div><strong>1. Scrape ${esc(everyLabel(cfg.interval_min) === "every 1 hour" ? "every hour" : everyLabel(cfg.interval_min))}</strong>Visits each source, finds breaking and trending stories${stateName ? `, keeps ${esc(stateName)} news` : ""}, merges duplicates.</div>
        <div><strong>2. Write the Pix</strong>Writes an original headline and bullets in the desk's style, picks the source image or finds one online, credits the sources.</div>
        <div class="is-same"><strong>3. Same Review queue</strong>Saved as the “${esc(writerName)}” account. QA sees it in Review next to the manual writers' posts.</div>
        <div class="is-same"><strong>4. Same publish</strong>Approve and Publish to DailyMattr exactly as today. AI Rewrite makes it rewrite with QA's instruction.</div>
      </div>
      <p class="status-text" style="margin-top:12px">Dashed steps are Pix as it is today. Manual writers keep using Create Pix; nothing in their flow changes.</p>`;

    const istDay = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const foundIsToday = Boolean(s.lastRunAt) && istDay(s.lastRunAt) === istDay(Date.now());
    dashEl.innerHTML = `
      <div class="ai-run">
        <div><span>Last scrape</span><strong data-dash-last>${esc(rel(s.lastRunAt))}</strong></div>
        <div class="${paused ? "ai-paused" : ""}"><span>Next scrape in</span><strong data-dash-cd>${esc(countdown())}</strong></div>
        <div><span>${foundIsToday ? "Found today" : "Found on last visit"}</span><strong>${Number(s.foundToday || 0)}</strong></div>
        <div class="ai-run-actions">
          <button type="button" class="btn-ghost" data-dash="pause">${paused ? "Resume" : "Pause"} AI writer</button>
        </div>
      </div>
      <div class="ai-pipe">
        ${step("detected", "Detected", "queued")}${step("drafting", "AI drafting", "drafting")}${step("awaiting", "Awaiting QA", "awaiting", "is-qa")}
        ${step("sentBack", "Sent back to AI", "")}${step("approved", "Approved", "approved")}${step("rejected", "Rejected", "rejected")}${step("published", "Published", "published")}
      </div>
      <nav class="analytics-pages ai-tabs" role="tablist">${[["feed", "Story feed"], ["sources", "Sources"], ["how", "How it fits Pix"]].map(([k, l]) =>
        `<button type="button" role="tab" aria-selected="${dashTab === k}" class="analytics-page-tab ${dashTab === k ? "is-active" : ""}" data-dash="tab" data-v="${k}">${l}</button>`).join("")}</nav>
      ${dashTab === "feed" ? feed : dashTab === "sources" ? sources : how}`;
  }

  // Ticks the countdown and "x min ago" without redrawing the list.
  setInterval(() => {
    if (!dash || panel.hidden) return;
    const cd = dashEl?.querySelector("[data-dash-cd]");
    if (cd) cd.textContent = countdown();
    const last = dashEl?.querySelector("[data-dash-last]");
    if (last) last.textContent = rel(dash.lastRunAt);
    // The scheduled visit is due: pick up its results.
    if (dash.nextRunAt && !dash.running && Date.now() - new Date(dash.nextRunAt) > 90_000 && !refresh._soon) {
      refresh._soon = true;
      refresh().finally(() => setTimeout(() => { refresh._soon = false; }, 60_000));
    }
  }, 1000);

  dashEl?.addEventListener("change", (event) => {
    const f = event.target.closest("[data-ff]");
    if (!f) return;
    FF[f.dataset.ff] = f.value;
    renderDash();
  });

  dashEl?.addEventListener("click", async (event) => {
    const b = event.target.closest("[data-dash]");
    if (!b) return;
    const act = b.dataset.dash;
    if (act === "tab") { dashTab = b.dataset.v; renderDash(); }
    else if (act === "reset") { Object.keys(FF).forEach((k) => { FF[k] = ""; }); renderDash(); }
    else if (act === "pipe") {
      Object.keys(FF).forEach((k) => { FF[k] = ""; });
      FF.status = b.dataset.v || "";
      dashTab = "feed";
      renderDash();
    } else if (act === "pause") {
      const cfg = dash?.settings || {};
      const pausing = Boolean(cfg.interval_min);
      if (pausing) localStorage.setItem("pix-ai-resume-interval", String(cfg.interval_min));
      const intervalMin = pausing ? 0 : Number(localStorage.getItem("pix-ai-resume-interval")) || 60;
      b.disabled = true;
      try {
        await api("settings", { method: "POST", body: JSON.stringify({ intervalMin, maxPerRun: cfg.max_per_run || Number(els.max.value) || 5 }) });
        setStatus(pausing ? "AI writer paused. Automatic visits are off until you resume it." : `AI writer resumed: visiting the sources ${everyLabel(intervalMin)}.`, "success");
        refresh();
      } catch (err) {
        setStatus(err.message, "error");
        b.disabled = false;
      }
    }
  });

  async function refresh() {
    if (!isReviewer()) return null;
    try {
      const s = render(await api("dashboard"));
      decorate(s);
      dash = s;
      renderDash();
      // The Review tiles show the AI writer's own counts in AI Articles mode.
      window.aiWriterTotals = s.totals || null;
      if (aiMode && typeof window.rerenderReviewStats === "function") window.rerenderReviewStats();
      const newest = s.runs[0];
      if (pollTimer && !s.running) {
        clearInterval(pollTimer);
        pollTimer = null;
        const w = newest?.stats?.written?.length || 0;
        const stoppedBy = newest?.stopped_by ? ` by ${newest.stopped_by}` : "";
        setStatus(newest?.error ? `Run failed: ${newest.error}`
          : newest?.stats?.stopped ? `Stopped${stoppedBy} — ${w} ${w === 1 ? "story" : "stories"} written before it stopped.`
          : `Done — ${w} new ${w === 1 ? "story" : "stories"} added to the queue below.`, newest?.error ? "error" : "success");
        if (typeof loadReviewQueue === "function") loadReviewQueue();
      }
      lastRunId = newest?.id ?? lastRunId;
      return s;
    } catch (err) {
      els.summary.textContent = err.message;
      return null;
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(refresh, 4000);
  }

  /* ⚡ AI Writer: visit the sources now. Switches to the AI Articles view so
     the progress line and the new articles are in front of QA. */
  els.run.addEventListener("click", async () => {
    if (!aiMode) setAiMode(true);
    els.run.disabled = true;
    els.run.textContent = "⏳ Writing…";
    setStatus("Visiting the sources, picking trending and breaking stories, writing and finding images… this takes a minute or two.");
    try {
      await api("run", { method: "POST", body: JSON.stringify({ max: Number(els.max.value) || 5 }) });
      startPolling();
      refresh();
    } catch (err) {
      setStatus(err.message, "error");
      els.run.disabled = false;
      els.run.textContent = RUN_LABEL;
    }
  });

  els.stop.addEventListener("click", async () => {
    els.stop.disabled = true;
    els.stop.textContent = "Stopping…";
    try {
      const r = await api("stop", { method: "POST" });
      setStatus(r.message);
      refresh();
    } catch (err) {
      setStatus(err.message, "error");
      els.stop.disabled = false;
      els.stop.textContent = "■ Stop";
    }
  });

  /* Settings box: changing a field only marks it unsaved. Acknowledge
     checks all three, saves them together, and confirms with a popup. */
  let settingsDirty = false;
  function markDirty() {
    settingsDirty = true;
    els.dirty.hidden = false;
    els.ack.classList.add("is-dirty");
  }
  els.interval.addEventListener("change", () => {
    els.customWrap.hidden = els.interval.value !== "custom";
    if (els.interval.value === "custom") els.custom.focus();
    markDirty();
  });
  els.custom.addEventListener("input", markDirty);

  /* State switch: "All states", or tick one or more states. The list is the
     states the sources are tagged with, plus any saved state with none left. */
  function renderStates(sources, chosen) {
    const count = new Map();
    for (const src of sources) {
      if (!src.active || !src.state_hint) continue;
      const k = src.state_hint.trim();
      count.set(k, (count.get(k) || 0) + 1);
    }
    for (const st of chosen) if (![...count.keys()].some((k) => k.toLowerCase() === st.toLowerCase())) count.set(st, 0);
    const names = [...count.keys()].sort((a, b) => a.localeCompare(b));
    const on = (n) => chosen.some((c) => c.toLowerCase() === n.toLowerCase());
    const chip = (value, label, checked, extra = "") =>
      `<label class="ai-state-chip${checked ? " is-on" : ""}${extra}"><input type="checkbox" value="${esc(value)}"${checked ? " checked" : ""}> ${label}</label>`;
    els.states.innerHTML = `<span class="ai-states-label">Scrape states</span>`
      + chip("__all", "All states", !chosen.length, " is-all")
      + (names.length ? names.map((n) => chip(n, `${esc(n)} <small>${count.get(n)} source${count.get(n) === 1 ? "" : "s"}</small>`, on(n))).join("")
        : `<span class="ai-states-none">Give your sources a state (below) to scrape by state.</span>`);
  }
  function chosenStates() {
    return [...els.states.querySelectorAll('input:checked')].map((i) => i.value).filter((v) => v !== "__all");
  }
  els.states.addEventListener("change", (e) => {
    const box = e.target;
    if (!(box instanceof HTMLInputElement)) return;
    const all = els.states.querySelector('input[value="__all"]');
    const others = [...els.states.querySelectorAll('input:not([value="__all"])')];
    if (box === all && all.checked) others.forEach((o) => { o.checked = false; });
    else if (box !== all) all.checked = !others.some((o) => o.checked);
    if (!all.checked && !others.some((o) => o.checked)) all.checked = true;
    els.states.querySelectorAll("label").forEach((l) => l.classList.toggle("is-on", l.querySelector("input").checked));
    markDirty();
  });
  els.max.addEventListener("input", markDirty);

  function showPopup(title, lines) {
    document.getElementById("ai-ack-popup")?.remove();
    const box = document.createElement("div");
    box.id = "ai-ack-popup";
    box.className = "ai-ack-popup";
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-live", "assertive");
    box.innerHTML = `<div class="ai-ack-card">
        <div class="ai-ack-icon">✓</div>
        <h3>${esc(title)}</h3>
        <ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
        <button type="button" class="ai-ack-btn">OK</button>
      </div>`;
    const close = () => box.remove();
    box.addEventListener("click", (e) => { if (e.target === box || e.target.closest("button")) close(); });
    document.addEventListener("keydown", function onKey(e) { if (e.key === "Escape") { close(); document.removeEventListener("keydown", onKey); } });
    document.body.appendChild(box);
    box.querySelector("button").focus();
  }

  els.ack.addEventListener("click", async () => {
    const choice = els.interval.value;
    const intervalMin = choice === "custom" ? Math.round(Number(els.custom.value)) : Number(choice);
    const maxPerRun = Math.round(Number(els.max.value));
    if (choice === "custom" && (!intervalMin || intervalMin < 10 || intervalMin > 1440)) {
      setStatus("Custom frequency: enter between 10 and 1440 minutes.", "error");
      els.custom.focus();
      return;
    }
    if (!maxPerRun || maxPerRun < 1 || maxPerRun > 20) {
      setStatus("Max stories per visit must be between 1 and 20.", "error");
      els.max.focus();
      return;
    }
    const states = chosenStates();
    els.ack.disabled = true;
    try {
      await api("settings", { method: "POST", body: JSON.stringify({ intervalMin, maxPerRun, states }) });
      settingsDirty = false;
      els.dirty.hidden = true;
      els.ack.classList.remove("is-dirty");
      setStatus("");
      showPopup("All your selections received", [
        intervalMin ? `Visit sources: ${everyLabel(intervalMin)}` : "Visit sources: manual only (press ⚡ AI Writer to fetch)",
        `States: ${states.length ? states.join(", ") : "all states"}`,
        `Max stories per visit: ${maxPerRun}${states.length !== 1 ? " per state" : ""} (fewer when less news is breaking or trending)`,
      ]);
      refresh();
    } catch (err) {
      setStatus(err.message, "error");
    } finally {
      els.ack.disabled = false;
    }
  });

  els.train.addEventListener("click", async () => {
    els.train.disabled = true;
    setStatus("Studying the last 24 hours of your writers' posts…");
    try {
      const r = await api("train", { method: "POST" });
      setStatus(`Retrained on ${r.trainedOn} posts.`, "success");
      refresh();
    } catch (err) {
      setStatus(err.message, "error");
    } finally {
      els.train.disabled = false;
    }
  });

  /* AI Articles toggle. Off: the main queue shows the human writers only.
     On: the queue shows only the AI writer's posts, with its panel above. */
  const toggle = $("ai-articles-toggle");
  const countBadge = $("ai-articles-count");
  let aiMode = sessionStorage.getItem("pix-ai-articles") === "1";

  window.aiReviewScope = () => (isReviewer() ? (aiMode ? "only" : "exclude") : null);

  function syncToggle() {
    if (toggle) {
      toggle.classList.toggle("active", aiMode);
      toggle.setAttribute("aria-pressed", aiMode ? "true" : "false");
    }
    panel.hidden = !aiMode || !isReviewer();
  }

  function setAiMode(on) {
    aiMode = on;
    sessionStorage.setItem("pix-ai-articles", aiMode ? "1" : "0");
    syncToggle();
    if (aiMode) refresh();
    if (typeof loadReviewQueue === "function") loadReviewQueue();
  }
  toggle?.addEventListener("click", () => setAiMode(!aiMode));

  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("sources", {
        method: "POST",
        body: JSON.stringify({ url: els.url.value, label: els.label.value, stateHint: els.stateHint.value, categoryHint: els.category.value }),
      });
      els.form.reset();
      setStatus("Source added.", "success");
      refresh();
    } catch (err) {
      setStatus(err.message, "error");
    }
  });

  panel.addEventListener("click", async (event) => {
    if (event.target.closest("[data-dash]")) return;
    const remove = event.target.closest("[data-remove]");
    if (remove) {
      remove.disabled = true;
      try { await api(`sources?id=${encodeURIComponent(remove.dataset.remove)}`, { method: "DELETE" }); refresh(); }
      catch (err) { setStatus(err.message, "error"); remove.disabled = false; }
      return;
    }
    const open = event.target.closest("[data-open]");
    if (open && typeof openSavedPost === "function") {
      await openSavedPost(open.dataset.open);
      if (typeof setView === "function") setView("poster");
    }
  });

  els.more?.addEventListener("toggle", () => { if (els.more.open) refresh(); });

  /* Review rows: badge AI posts; give QA a one-click AI rewrite on any
     unpublished post (with an optional instruction). Manual rewriting is the
     normal Open → edit → Save. */
  window.decorateAiReviewItem = (post, li, main, actions) => {
    const isAi = post.user_login_id === AI_WRITER_ID;
    if (isAi) {
      li.classList.add("is-ai-writer");
      const badge = document.createElement("span");
      badge.className = "status-pill is-ai";
      badge.textContent = "✨ AI written";
      main.append(document.createTextNode(" "), badge);
    }
    if (!isReviewer() || post.published_at) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-ghost";
    btn.textContent = "AI Rewrite";
    btn.title = "Rewrite the headline and bullets from the source in the desk's style";
    btn.addEventListener("click", async () => {
      const instructions = window.prompt("Optional: tell the AI how to rewrite it (e.g. \"shorter\", \"lead with the court order\"). Leave empty for a fresh rewrite.", "");
      if (instructions === null) return;
      btn.disabled = true;
      btn.textContent = "Rewriting…";
      try {
        const r = await api("rewrite", { method: "POST", body: JSON.stringify({ id: post.id, instructions }) });
        const title = li.querySelector(".review-item-title");
        if (title) title.textContent = r.headline;
        btn.textContent = "Rewritten ✓";
        if (typeof setReviewStatus === "function") setReviewStatus("Rewritten — Open it to review before approving.", "success");
      } catch (err) {
        btn.textContent = "AI Rewrite";
        btn.disabled = false;
        if (typeof setReviewStatus === "function") setReviewStatus(err.message, "error");
      }
    });
    actions.prepend(btn);
  };

  // First load once the user is known (app.js signs in asynchronously).
  let tries = 0;
  const boot = setInterval(() => {
    if (state?.user || ++tries > 60) {
      clearInterval(boot);
      syncToggle();
      if (isReviewer()) {
        refresh().then((s) => { if (s?.running) startPolling(); });
        // Hourly runs land while QA works; keep the badge current.
        setInterval(() => { if (!pollTimer) refresh(); }, 5 * 60_000);
      }
    }
  }, 500);
})();
