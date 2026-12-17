/* ── AI Content Writer ────────────────────────────────────────────────────

   A desk writer that never sleeps. Every run it:

     1. READS the source links QA has registered (section pages or RSS feeds),
     2. FINDS what is trending — a story is "receiving attention" when several
        monitored sources carry it at once; breaking words and freshness add to
        that, and anything the desk already covered in the last 36 hours is
        skipped,
     3. WRITES each story in the house style it learned from the human writers
        (see "Training" below), files it under a category and a state,
     4. SAVES it to pix_posts as a normal submitted post by "AI Content
        Writer", so it lands in QA's Review queue next to everyone else's
        work. QA opens, rewrites, approves and publishes exactly as they do
        for a human writer — the AI never publishes anything itself.

   ── Training ──

   "Training" is a style profile, not a fine-tuned model: the last 24 hours of
   human-written posts (approved ones first) are READ — never written — and
   turned into
     - measured house conventions (headline length, the [highlight] brackets,
       bullet count, bullet length, bullet marker),
     - a written style guide distilled from those posts by the model,
     - a bank of real examples used as few-shot references when writing.
   The profile is stored in its own table, pix_ai_style. The training rows in
   pix_posts are only ever SELECTed (readQuery); this module's only writes to
   pix_posts are the NEW posts it files and a QA-requested rewrite. */

import { load } from "cheerio";
import { query, readQuery, savePix, getPix, isConfigured } from "./db.js";
import { fetchPublicHtml, fetchPublicPageOrFeed, fetchPublicImage } from "./scrape-security.js";
import { extractBestArticleImage, upgradeImageToHighestQuality, cleanupText } from "./scrape.js";
import { USER_AGENT } from "./http.js";
import { tryBingImages, tryGoogleImages, tryDuckDuckGoImages } from "./image-search.js";
import { imageSize } from "./image-size.js";

export const AI_WRITER_ID = "ai-content-writer";
/* Settings. server.mjs keeps .env values in its own store rather than in
   process.env, so it hands them over with configureAiWriter(); process.env is
   only the fallback for scripts. */
export let AI_WRITER_NAME = (process.env.AI_WRITER_NAME || "AI Content Writer").trim();
let MODEL = (process.env.AI_WRITER_MODEL || "gpt-4o-mini").trim();
let OPENAI_KEY = "";

export function configureAiWriter({ apiKey = "", model = "", name = "" } = {}) {
  if (apiKey) OPENAI_KEY = apiKey;
  if (model) MODEL = model;
  if (name) AI_WRITER_NAME = name;
}

const TRAIN_WINDOW_HOURS = 24;
const STYLE_MAX_AGE_MS = 6 * 60 * 60_000;     // retrain before a run when older than this
const COVERED_WINDOW_HOURS = 36;
const MAX_CANDIDATES_PER_SOURCE = 40;
const FEED_MAX_AGE_MS = 24 * 60 * 60_000;

/* ── Schema (own tables; pix_posts is untouched) ── */
const SCHEMA_SQL = `
create table if not exists pix_ai_sources (
  id             bigserial primary key,
  url            text not null unique,
  label          text,
  state_hint     text,
  category_hint  text,
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  created_by     text
);
create table if not exists pix_ai_style (
  id          bigserial primary key,
  created_at  timestamptz not null default now(),
  trained_on  integer not null default 0,
  profile     jsonb not null default '{}'::jsonb
);
create table if not exists pix_ai_settings (
  key         text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now(),
  updated_by  text
);
create table if not exists pix_ai_runs (
  id           bigserial primary key,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  trigger      text,
  stats        jsonb not null default '{}'::jsonb,
  error        text
);
alter table pix_ai_runs add column if not exists stop_requested boolean not null default false;
alter table pix_ai_runs add column if not exists stopped_by     text;
/* Every QA "AI Rewrite" — the dashboard's "Sent back to AI" count. */
create table if not exists pix_ai_rewrites (
  id           bigserial primary key,
  post_id      text not null,
  at           timestamptz not null default now(),
  by_user      text,
  instructions text
);
`;

/* A run counts as live while it is unfinished and recent; a server that died
   mid-run leaves finished_at null forever, and that must not read as running. */
const LIVE_RUN_SQL = "finished_at is null and started_at > now() - interval '20 minutes'";

async function stopRequested(runId) {
  try {
    const { rows } = await readQuery("select stop_requested from pix_ai_runs where id = $1", [runId]);
    return Boolean(rows[0]?.stop_requested);
  } catch {
    return false;
  }
}

/* Stop: flags every live run (whichever server is doing it). The writer
   finishes the story in hand and stops before the next one. */
export async function stopWriter(by = null) {
  await ensureAiSchema();
  const { rowCount } = await query(
    `update pix_ai_runs set stop_requested = true, stopped_by = $1 where ${LIVE_RUN_SQL}`,
    [by]
  );
  return rowCount > 0;
}

export async function liveRun() {
  const { rows } = await readQuery(`select id, stop_requested from pix_ai_runs where ${LIVE_RUN_SQL} order by started_at desc limit 1`);
  return rows[0] || null;
}
let schemaReady = null;
export function ensureAiSchema() {
  if (!schemaReady) schemaReady = query(SCHEMA_SQL).catch((err) => { schemaReady = null; throw err; });
  return schemaReady;
}

/* ── Settings (QA-editable, stored in pix_ai_settings) ──
   interval_min: how often the writer visits the sources; 0 = manual only.
   max_per_run:  stories written per visit. */
const SETTING_DEFAULTS = { interval_min: 60, max_per_run: 5 };
let settingDefaults = { ...SETTING_DEFAULTS };

export function setSettingDefaults(d = {}) {
  if (Number.isFinite(d.interval_min)) settingDefaults.interval_min = d.interval_min;
  if (Number.isFinite(d.max_per_run)) settingDefaults.max_per_run = d.max_per_run;
}

export async function getSettings() {
  await ensureAiSchema();
  const { rows } = await readQuery("select key, value, updated_at, updated_by from pix_ai_settings");
  const out = { ...settingDefaults, states: [], updatedAt: null, updatedBy: null };
  for (const r of rows) {
    if (r.key in SETTING_DEFAULTS) out[r.key] = Number(r.value);
    if (r.key === "states") out.states = cleanStates(r.value);
    if (!out.updatedAt || r.updated_at > out.updatedAt) { out.updatedAt = r.updated_at; out.updatedBy = r.updated_by; }
  }
  return out;
}

/* states: which states' sources a visit scrapes. [] = every state. */
function cleanStates(v) {
  let arr = v;
  if (typeof arr === "string") { try { arr = JSON.parse(arr); } catch { arr = [arr]; } }
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((x) => clip(String(x || "").trim(), 60)).filter(Boolean))].slice(0, 40);
}
const sameState = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

/* Sources a visit uses: active ones, limited to the chosen states. */
export function sourcesForStates(sources, states) {
  const active = sources.filter((s) => s.active);
  if (!states?.length) return active;
  return active.filter((s) => states.some((st) => sameState(st, s.state_hint)));
}

export async function saveSettings({ interval_min, max_per_run, states } = {}, by = null) {
  await ensureAiSchema();
  const updates = {};
  if (interval_min !== undefined) {
    const n = Math.round(Number(interval_min));
    if (!Number.isFinite(n) || (n !== 0 && (n < 10 || n > 1440))) {
      throw Object.assign(new Error("Frequency must be Manual, or between 10 minutes and 24 hours."), { status: 400 });
    }
    updates.interval_min = n;
  }
  if (max_per_run !== undefined) {
    const n = Math.round(Number(max_per_run));
    if (!Number.isFinite(n) || n < 1 || n > 20) throw Object.assign(new Error("Stories per visit must be 1–20."), { status: 400 });
    updates.max_per_run = n;
  }
  if (states !== undefined) updates.states = cleanStates(states);
  for (const [key, value] of Object.entries(updates)) {
    await query(
      `insert into pix_ai_settings (key, value, updated_by) values ($1, $2, $3)
       on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
      [key, JSON.stringify(value), by]
    );
  }
  return getSettings();
}

/* ── Sources ── */
export async function listSources() {
  await ensureAiSchema();
  const { rows } = await readQuery("select * from pix_ai_sources order by created_at");
  return rows;
}

export async function addSource({ url, label = "", stateHint = "", categoryHint = "", by = null }) {
  await ensureAiSchema();
  let clean;
  try {
    clean = new URL(String(url || "").trim());
    if (!/^https?:$/.test(clean.protocol)) throw new Error();
  } catch {
    const err = new Error("Enter a full http(s) link.");
    err.status = 400;
    throw err;
  }
  const { rows } = await query(
    `insert into pix_ai_sources (url, label, state_hint, category_hint, created_by)
     values ($1, $2, $3, $4, $5)
     on conflict (url) do update set label = excluded.label, state_hint = excluded.state_hint,
       category_hint = excluded.category_hint, active = true
     returning *`,
    [clean.toString(), clip(label, 80) || clean.hostname, clip(stateHint, 60) || null, clip(categoryHint, 60) || null, by]
  );
  return rows[0];
}

export async function removeSource(id) {
  await ensureAiSchema();
  await query("delete from pix_ai_sources where id = $1", [Number(id) || 0]);
}

/* ── OpenAI ── */
async function chatJson({ system, user, temperature = 0.5, maxTokens = 900, onUsage }) {
  const apiKey = OPENAI_KEY || process.env.OPENAI_API_KEY || "";
  if (!apiKey) throw Object.assign(new Error("OPENAI_API_KEY is not set on the server."), { status: 503 });
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      response_format: { type: "json_object" },
      temperature,
      max_tokens: maxTokens,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`OpenAI ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data = await res.json();
  try { onUsage?.(data); } catch { /* metering never breaks writing */ }
  try { return JSON.parse(data?.choices?.[0]?.message?.content || "{}"); } catch { return {}; }
}

/* ── Training (read-only over pix_posts) ── */
function splitBullets(body) {
  return String(body || "")
    .replace(/[[\]]/g, "")
    .split(/\n+/)
    .map((l) => l.replace(/^\s*(?:[-•*–]|\d+[.)])\s*/, "").trim())
    .filter((l) => l.length > 10);
}

function mode(values, fallback) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  let best = fallback, n = 0;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best;
}

const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

export function measureStyle(posts) {
  const heads = posts.map((p) => String(p.headline || "")).filter(Boolean);
  const bodies = posts.map((p) => String(p.detail_body || "")).filter(Boolean);
  const bulletSets = bodies.map(splitBullets).filter((b) => b.length);
  const allBullets = bulletSets.flat();
  const marker = mode(bodies.map((b) => (/^\s*•/m.test(b) ? "•" : "-")), "-");
  const blankLines = bodies.filter((b) => /\n\s*\n/.test(b)).length > bodies.length / 2;
  return {
    headlineAvgChars: avg(heads.map((h) => h.replace(/[[\]]/g, "").length)) || 80,
    headlineMaxChars: Math.max(60, ...heads.map((h) => h.replace(/[[\]]/g, "").length).sort((a, b) => a - b).slice(0, Math.ceil(heads.length * 0.9)).slice(-1)),
    bracketShare: heads.length ? Math.round((heads.filter((h) => /\[[^\]]+\]?/.test(h)).length * 100) / heads.length) : 0,
    bulletCount: mode(bulletSets.map((b) => b.length), 4),
    bulletAvgChars: avg(allBullets.map((b) => b.length)) || 90,
    bulletMaxChars: Math.max(80, ...allBullets.map((b) => b.length).sort((a, b) => a - b).slice(0, Math.ceil(allBullets.length * 0.9)).slice(-1)),
    bulletMarker: marker,
    bulletBlankLines: blankLines,
    rupeeShare: bodies.length ? Math.round((bodies.filter((b) => /₹/.test(b)).length * 100) / bodies.length) : 0,
  };
}

export async function trainStyle({ onUsage } = {}) {
  await ensureAiSchema();
  // READ ONLY. The AI's own posts are excluded so it learns from people, not itself.
  const { rows } = await readQuery(
    `select headline, detail_body, category_id, state_id, approved, tag
       from pix_posts
      where created_at > now() - ($1 || ' hours')::interval
        and is_draft = false
        and coalesce(user_login_id, '') <> $2
        and coalesce(headline, '') <> '' and coalesce(detail_body, '') <> ''
      order by approved desc, created_at desc
      limit 300`,
    [String(TRAIN_WINDOW_HOURS), AI_WRITER_ID]
  );
  if (!rows.length) {
    const err = new Error(`No human-written posts in the last ${TRAIN_WINDOW_HOURS} hours to learn from.`);
    err.status = 409;
    throw err;
  }

  const stats = measureStyle(rows);
  const examples = rows.slice(0, 60).map((p) => ({
    headline: p.headline,
    bullets: splitBullets(p.detail_body),
    category_id: p.category_id,
    state_id: p.state_id,
    approved: p.approved,
  }));

  const sample = examples.slice(0, 25)
    .map((e, i) => `#${i + 1}\nHEADLINE: ${e.headline}\nBULLETS:\n${e.bullets.map((b) => `- ${b}`).join("\n")}`)
    .join("\n\n");
  const distilled = await chatJson({
    system: "You are a senior news editor. Study the posts a newsroom's writers published and describe precisely HOW they write, so a new writer can match it. Return STRICT JSON: { \"guide\": [string, ...] } with 10 to 16 concrete, imitable rules (headline construction, what the [square-bracketed] part of a headline marks, bullet order and job of each bullet, sentence length, attribution, numbers and currency, names and titles, tone). Rules only — no examples, no praise.",
    user: sample,
    temperature: 0.2,
    maxTokens: 900,
    onUsage,
  });
  const guide = Array.isArray(distilled.guide) ? distilled.guide.map(String).slice(0, 20) : [];

  const profile = { stats, guide, examples, windowHours: TRAIN_WINDOW_HOURS, approvedShare: Math.round((rows.filter((r) => r.approved).length * 100) / rows.length) };
  const { rows: saved } = await query(
    "insert into pix_ai_style (trained_on, profile) values ($1, $2) returning id, created_at, trained_on",
    [rows.length, JSON.stringify(profile)]
  );
  // Keep only a short history.
  await query("delete from pix_ai_style where id not in (select id from pix_ai_style order by created_at desc limit 10)");
  return { ...saved[0], profile };
}

async function latestStyle() {
  await ensureAiSchema();
  const { rows } = await readQuery("select id, created_at, trained_on, profile from pix_ai_style order by created_at desc limit 1");
  return rows[0] || null;
}

/* ── Finding stories ── */
const STOPWORDS = new Set("the a an and or but of to in on at for with from by as is are was were be been has have had will would after before over under into amid says said say new news live latest update updates today india indian its his her their this that these those who what why how when where than more most also just not no yes up down out about against during per via vs".split(" "));
const PROMO_PATH_RE = /\/(newsletters?|subscribe|subscription|podcasts?|epaper|e-paper|apps?|games?|crossword|puzzles?|horoscope|brandstudio|sponsored|partner-content|feedback|contact|careers|login|register)(\/|$)/i;
const BREAKING_RE = /\b(breaking|just in|live|alert|urgent|massive|explosion|blast|collapse|killed|dead|death toll|arrested|resigns?|quits|clash|protest|strike|bandh|flood|cyclone|earthquake|fire|accident|crash|verdict|cancelled|announced?|launch(?:es|ed)?)\b/i;
const NOT_BREAKING_RE = /\b(live score|scorecard|live cricket|match highlights|horoscope|quiz)\b/i;

function tokens(text) {
  return new Set(
    String(text || "").toLowerCase().normalize("NFKD")
      .match(/[\p{L}\p{N}]{3,}/gu)?.filter((w) => !STOPWORDS.has(w)) || []
  );
}

function overlap(a, b) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return { shared, ratio: shared / Math.max(1, Math.min(a.size, b.size)) };
}

const sameStory = (a, b) => { const o = overlap(a, b); return o.shared >= 3 && o.ratio >= 0.5; };

function looksLikeHeadline(t) {
  const words = t.split(/\s+/).length;
  return t.length >= 25 && t.length <= 220 && words >= 5 && !/^(read more|subscribe|sign in|log in|advertis|privacy|terms|cookie|download the app)/i.test(t);
}

function looksLikeArticleUrl(url, base) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    const host = (h) => h.replace(/^www\./, "").split(".").slice(-2).join(".");
    if (host(u.hostname) !== host(new URL(base).hostname)) return false;
    const path = u.pathname;
    if (path === "/" || /\/(tag|tags|topic|topics|author|authors|category|search|video|videos|photos|gallery|live-tv|login|subscribe)\/?$/i.test(path)) return false;
    return path.split("/").filter(Boolean).length >= 2 || /\d{4,}/.test(path) || path.length > 30;
  } catch {
    return false;
  }
}

export function extractCandidates(body, baseUrl, contentType = "") {
  const isFeed = /xml|rss|atom/.test(contentType) || /^\s*<\?xml|<rss[\s>]|<feed[\s>]/i.test(body.slice(0, 500));
  const out = [];
  const seen = new Set();
  const push = (title, url, publishedAt = null, summary = "") => {
    title = cleanupText(title || "");
    if (!title || !url || !looksLikeHeadline(title)) return;
    let abs;
    try { abs = new URL(url.trim(), baseUrl).toString(); } catch { return; }
    const key = abs.split(/[?#]/)[0];
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ title, url: abs, publishedAt, summary: cleanupText(summary).slice(0, 400) });
  };

  if (isFeed) {
    const $ = load(body, { xmlMode: true });
    $("item, entry").each((_, el) => {
      const node = $(el);
      const link = node.find("link").first();
      const url = link.attr("href") || link.text() || node.find("guid").first().text();
      const when = node.find("pubDate, published, updated, dc\\:date").first().text();
      const at = when ? new Date(when) : null;
      if (at && !Number.isNaN(at.getTime()) && Date.now() - at.getTime() > FEED_MAX_AGE_MS) return;
      const summary = load(node.find("description, summary").first().text() || "").text();
      push(node.find("title").first().text(), url, at && !Number.isNaN(at.getTime()) ? at.toISOString() : null, summary);
    });
  } else {
    /* A section page links to far more than its stories: newsletters, apps,
       other sections. Rank the links so the real articles of THIS section win
       the cap: an article id in the path, and a path under the section's own
       (…/cities/bangalore/…) count for most. */
    const $ = load(body);
    const sectionPath = new URL(baseUrl).pathname.replace(/\/$/, "");
    const sectionTail = sectionPath.split("/").filter(Boolean).pop() || "";
    const ranked = [];
    $("a[href]").each((i, el) => {
      const a = $(el);
      let abs;
      try { abs = new URL(a.attr("href"), baseUrl).toString(); } catch { return; }
      if (!looksLikeArticleUrl(abs, baseUrl)) return;
      const path = new URL(abs).pathname;
      if (PROMO_PATH_RE.test(path)) return;
      let score = 0;
      if (/(article|articleshow|story|news)[\/-]?\d{5,}|\d{6,}(\.ece|\.cms|\.html)?\/?$/i.test(path)) score += 3;
      if (sectionPath.length > 1 && path.startsWith(sectionPath + "/")) score += 2;
      else if (sectionTail && path.includes(`/${sectionTail}/`)) score += 1;
      ranked.push({ title: a.attr("title") || a.text(), url: abs, score, i });
    });
    ranked.sort((x, y) => y.score - x.score || x.i - y.i);
    for (const r of ranked) push(r.title, r.url);
  }
  return out.slice(0, MAX_CANDIDATES_PER_SOURCE);
}

async function gatherCandidates(sources, log, health = []) {
  const all = [];
  for (const source of sources) {
    const at = new Date().toISOString();
    try {
      const { body, finalUrl, contentType } = await fetchPublicPageOrFeed(source.url, { userAgent: USER_AGENT });
      const items = extractCandidates(body, finalUrl, contentType);
      for (const item of items) all.push({ ...item, source, tokens: tokens(item.title) });
      log.push(`${source.label || source.url}: ${items.length} headlines`);
      health.push({ id: source.id, count: items.length, error: null, at });
    } catch (err) {
      log.push(`${source.label || source.url}: failed — ${err.message}`);
      health.push({ id: source.id, count: 0, error: err.message, at });
    }
  }
  return all;
}

/* Worth writing: breaking (headline carries a breaking word) or trending
   (carried by at least two different outlets). */
export function isImportant(cluster) {
  return Boolean(cluster.breaking) || (cluster.attention || 0) >= 2;
}

export function clusterStories(candidates) {
  const clusters = [];
  for (const c of candidates) {
    const home = clusters.find((cl) => sameStory(cl.tokens, c.tokens));
    if (home) {
      home.items.push(c);
      for (const w of c.tokens) home.tokens.add(w);
    } else {
      clusters.push({ items: [c], tokens: new Set(c.tokens) });
    }
  }
  for (const cl of clusters) {
    const hosts = new Set(cl.items.map((i) => { try { return new URL(i.url).hostname.replace(/^www\./, ""); } catch { return i.url; } }));
    const sourceIds = new Set(cl.items.map((i) => i.source.id));
    const freshest = cl.items.map((i) => (i.publishedAt ? Date.parse(i.publishedAt) : 0)).reduce((a, b) => Math.max(a, b), 0);
    // A match's "Live Score" page is not breaking news, whatever "live" says.
    const breaking = cl.items.some((i) => BREAKING_RE.test(i.title) && !NOT_BREAKING_RE.test(i.title));
    const local = cl.items.some((i) => i.source.state_hint);
    // Distinct OUTLETS: two feeds of one paper are one voice, not two.
    cl.attention = hosts.size;
    cl.breaking = breaking;
    cl.score = cl.attention * 3 + (sourceIds.size > hosts.size ? 0.5 : 0)
      + (breaking ? 2 : 0)
      + (freshest && Date.now() - freshest < 3 * 60 * 60_000 ? 1.5 : 0)
      + (local ? 1 : 0);
    cl.lead = cl.items[0];
  }
  return clusters.sort((a, b) => b.score - a.score);
}

async function recentlyCovered() {
  const { rows } = await readQuery(
    `select headline, scraped_title, source_url from pix_posts
      where created_at > now() - ($1 || ' hours')::interval`,
    [String(COVERED_WINDOW_HOURS)]
  );
  return {
    urls: new Set(rows.map((r) => String(r.source_url || "").split(/[?#]/)[0]).filter(Boolean)),
    titles: rows.map((r) => tokens(`${r.headline || ""} ${r.scraped_title || ""}`.replace(/[[\]]/g, ""))),
  };
}

function isCovered(cluster, covered) {
  if (cluster.items.some((i) => covered.urls.has(i.url.split(/[?#]/)[0]))) return true;
  return covered.titles.some((t) => { const o = overlap(cluster.tokens, t); return o.shared >= 4 && o.ratio >= 0.55; });
}

/* ── Reading the article ── */
/* Story text, three ways, best first:
     1. <p> paragraphs inside <article>/<main> (The Hindu and most sites),
     2. the articleBody the page declares in JSON-LD for search engines
        (TOI renders its story without <p> tags but ships this),
     3. the densest text block on the page — the element with the most text
        that is not link text (current Bangalore Mirror pages). */
export function extractArticle(html) {
  const fromParas = extractParagraphs(html);
  if (fromParas.length >= 350) return fromParas;
  const fromLd = extractLdArticleBody(html);
  if (fromLd.length >= 350) return fromLd;
  const fromDensity = extractDensestBlock(html);
  return [fromParas, fromLd, fromDensity].sort((a, b) => b.length - a.length)[0];
}

function extractLdArticleBody(html) {
  const $ = load(html);
  let best = "";
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node.articleBody === "string" && node.articleBody.length > best.length) best = node.articleBody;
    if (node["@graph"]) visit(node["@graph"]);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try { visit(JSON.parse($(el).text())); } catch { /* malformed block */ }
  });
  return cleanupText(load(`<div>${best}</div>`).text()).slice(0, 7000);
}

function extractDensestBlock(html) {
  const $ = load(html);
  $("script, style, noscript, svg, header, footer, nav, aside, form, button, iframe, figcaption").remove();
  let best = { score: 0, el: null };
  $("article, main, section, div").each((_, el) => {
    const node = $(el);
    const text = cleanupText(node.text());
    if (text.length < 350) return;
    const linkText = cleanupText(node.find("a").text()).length;
    const sentences = (text.match(/[.!?](\s|$)/g) || []).length;
    // Text that is not links, with real sentences; deeper (smaller) blocks win ties.
    const score = (text.length - linkText * 2) * Math.min(1, sentences / 4) - node.find("div").length * 20;
    if (score > best.score) best = { score, el };
  });
  if (!best.el) return "";
  const node = $(best.el);
  node.find("br").replaceWith("\n");
  return node.text().split(/\n+/).map(cleanupText).filter((t) => t.length >= 40)
    .filter((t) => !/^(also read|read more|click here|follow us|subscribe|download|copyright|©|sign up|watch:)/i.test(t))
    .join("\n").slice(0, 7000);
}

function extractParagraphs(html) {
  const $ = load(html);
  $("script, style, noscript, svg, header, footer, nav, aside, form, button, iframe, figure figcaption").remove();
  const scope = $("article").first().length ? $("article").first() : $("main").first().length ? $("main").first() : $("body");
  const seen = new Set();
  const paras = [];
  scope.find("p").each((_, el) => {
    const t = cleanupText($(el).text());
    if (t.length < 50 || t.length > 1500 || seen.has(t)) return;
    if (/^(also read|read more|click here|follow us|subscribe|download|copyright|©|sign up|watch:)/i.test(t)) return;
    if (t.length < 220 && /\bsubscri(ption|be)\b|premium stories|unlock these/i.test(t)) return;
    seen.add(t);
    paras.push(t);
  });
  return paras.slice(0, 14).join("\n").slice(0, 7000);
}

/* When the page says it was published. Section pages (Bangalore Mirror's
   homepage especially) link to archive stories years old, and those read as
   new to anyone who does not check — so every article's own date is read and
   anything past MAX_ARTICLE_AGE_MS is refused. */
const MAX_ARTICLE_AGE_MS = 48 * 60 * 60_000;

export function extractPublishedAt(html) {
  const $ = load(html);
  const candidates = [
    $('meta[property="article:published_time"]').attr("content"),
    $('meta[property="og:published_time"]').attr("content"),
    $('meta[itemprop="datePublished"]').attr("content"),
    $('meta[name="publish-date"], meta[name="publish_date"], meta[name="pubdate"], meta[name="publishdate"], meta[name="date"], meta[name="DC.date.issued"]').attr("content"),
    $('[itemprop="datePublished"]').attr("datetime") || $('[itemprop="datePublished"]').attr("content"),
  ];
  $('script[type="application/ld+json"]').each((_, el) => {
    const m = $(el).text().match(/"datePublished"\s*:\s*"([^"]+)"/);
    if (m) candidates.push(m[1]);
  });
  candidates.push($("article time[datetime]").first().attr("datetime"), $("time[datetime]").first().attr("datetime"));
  const raw = String(html).match(/["']?(?:publish-date|publishDate|datePublished)["']?\s*[:=]\s*["']([0-9]{4}-[0-9]{2}-[0-9]{2}[^"']*)["']/i);
  if (raw) candidates.push(raw[1]);
  for (const c of candidates) {
    if (!c) continue;
    const t = Date.parse(String(c).trim());
    // Sanity: after 2000 and not more than a day in the future.
    if (Number.isFinite(t) && t > 946684800000 && t < Date.now() + 86_400_000) return new Date(t);
  }
  return null;
}

/* A year in the URL path that is clearly in the past (/2020/10/…) is the
   fallback when the page carries no date at all. */
function urlLooksOld(url) {
  const m = String(url).match(/\/(20\d{2})\/(\d{1,2})?/);
  if (!m) return false;
  const year = Number(m[1]);
  const now = new Date();
  return year < now.getFullYear() - (now.getMonth() === 0 ? 1 : 0);
}

async function readStory(cluster) {
  let oldest = null;
  for (const item of cluster.items.slice(0, 4)) {
    try {
      const { html, finalUrl } = await fetchPublicHtml(item.url, { userAgent: USER_AGENT });
      const publishedAt = extractPublishedAt(html);
      if (publishedAt ? Date.now() - publishedAt.getTime() > MAX_ARTICLE_AGE_MS : urlLooksOld(finalUrl)) {
        oldest = publishedAt || oldest || "unknown";
        continue;
      }
      const text = extractArticle(html);
      if (text.length < 350) continue;
      const image = extractBestArticleImage(html, finalUrl, { title: item.title });
      return { url: finalUrl, title: item.title, text, publishedAt, image: image ? upgradeImageToHighestQuality(image) : null };
    } catch { /* try the next outlet carrying the same story */ }
  }
  if (oldest) return { old: true, publishedAt: oldest instanceof Date ? oldest : null };
  return null;
}

/* ── Writing ── */
function nameKey(s) {
  return String(s || "").toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
}

function matchOption(list, name) {
  const key = nameKey(name);
  if (!key) return null;
  return list.find((o) => nameKey(o.name) === key) || list.find((o) => nameKey(o.name).includes(key) || key.includes(nameKey(o.name))) || null;
}

function pickExamples(profile, { stateHint } = {}) {
  const ex = profile?.examples || [];
  const approved = ex.filter((e) => e.approved);
  const pool = approved.length >= 6 ? approved : ex;
  const byCat = new Map();
  for (const e of pool) if (!byCat.has(e.category_id)) byCat.set(e.category_id, e);
  const picked = [...byCat.values()];
  if (stateHint) picked.unshift(...pool.filter((e) => e.state_id).slice(0, 2));
  for (const e of pool) { if (picked.length >= 7) break; if (!picked.includes(e)) picked.push(e); }
  return picked.slice(0, 7);
}

function systemPrompt(profile, meta, { stateHint, categoryHint } = {}) {
  const s = profile?.stats || {};
  const n = s.bulletCount || 4;
  const lines = [
    `You are "${AI_WRITER_NAME}", a staff content writer on an Indian news desk that covers local, state and national stories for a short-news app. You write exactly the way the desk's human writers write — the style rules and examples below were learned from their last ${profile?.windowHours || 24} hours of published work.`,
    "",
    "HOUSE STYLE (learned):",
    ...(profile?.guide?.length ? profile.guide.map((g) => `- ${g}`) : ["- Clear, neutral, factual. Short sentences, exact figures, attributed claims."]),
    "",
    "HOUSE CONVENTIONS (measured):",
    `- Headline: about ${s.headlineAvgChars || 80} characters, never over ${s.headlineMaxChars || 100}.${s.bracketShare >= 30 ? " Put the most important part of the headline inside ONE pair of square brackets [like this] — that part is highlighted on the card. Exactly one opening and one closing bracket." : " Do not use square brackets."}`,
    `- Exactly ${n} bullets. Each is ONE complete sentence of about ${s.bulletAvgChars || 90} characters, never over ${s.bulletMaxChars || 120}.`,
    "- Bullet order: what happened, the key detail/figures, the context or background, then the reaction, next step or what it means.",
    s.rupeeShare >= 20 ? "- Indian amounts are written with ₹ and crore/lakh (₹3,000 crore)." : "- Write amounts exactly as the source states them.",
    "- On first mention, identify people by role (\"CJI Surya Kant\", \"Telangana CM Revanth Reddy\").",
    "",
    "EDITORIAL RULES:",
    "- Use ONLY facts in the provided source text. Never invent numbers, quotes, names or dates.",
    "- Neutral on politics; give both sides of a contested story. No sensational adjectives, no exclamation marks.",
    "- Deaths, suicide, violence: no method detail, no graphic description.",
    "- Set \"skip\": true when the text is promotional, an opinion column, a live-blog index, too thin to write four factual bullets, or clearly older than two days.",
    "- Add a short note to \"flags\" for anything QA should check (unverified claim, communal/sensitive angle, single-source story).",
    "",
    "FILING:",
    "- category: pick the ONE best match from CATEGORIES (exact name). Cover every beat — politics, governance, education, jobs, infrastructure, real estate, AI & tech, business, crime, health, sports, entertainment and so on.",
    "- state: the Indian state/UT the story is about, from STATES (exact name), or \"\" when it is national or international.",
    "- tag: \"breaking\" for a fresh, fast-moving development; \"trending\" for a story many outlets are carrying; otherwise \"none\".",
    meta.categories.length ? `CATEGORIES: ${meta.categories.map((c) => c.name).join(" | ")}` : "",
    meta.states.length ? `STATES: ${meta.states.map((c) => c.name).join(" | ")}` : "",
    stateHint ? `This is the ${stateHint} STATE DESK. Write only news that happens in ${stateHint} or directly affects people in ${stateHint} (its government, cities, courts, police, economy, people). If the story is about another state, national politics with no ${stateHint} angle, or another country, set skip=true with skip_reason "not ${stateHint} news". File kept stories under ${stateHint}.` : "",
    categoryHint ? `This source usually carries ${categoryHint} stories.` : "",
    "",
    '- image_query: a 3-6 word web image search for a fitting news photo — the specific people, places or things (full names, landmark/city names). No numbers or filler.',
    'Return STRICT JSON: { "skip": boolean, "skip_reason": string, "headline": string, "bullets": [string], "category": string, "state": string, "tag": "breaking"|"trending"|"none", "flags": [string], "image_query": string }',
  ];
  const examples = pickExamples(profile, { stateHint });
  if (examples.length) {
    lines.push("", "EXAMPLES FROM THE DESK (match this voice; never copy their facts):");
    examples.forEach((e, i) => lines.push(`#${i + 1} ${e.headline}\n${e.bullets.map((b) => `- ${b}`).join("\n")}`));
  }
  return lines.filter((l) => l !== undefined).join("\n");
}

function tidyHeadline(h, useBrackets) {
  let t = String(h || "").replace(/\s+/g, " ").trim().replace(/\.$/, "");
  const opens = (t.match(/\[/g) || []).length;
  const closes = (t.match(/]/g) || []).length;
  if (!useBrackets || opens !== 1 || closes !== 1 || t.indexOf("[") > t.indexOf("]")) t = t.replace(/[[\]]/g, "");
  return t.slice(0, 160);
}

function formatBody(bullets, stats = {}) {
  const marker = stats.bulletMarker === "•" ? "•" : "-";
  return bullets.map((b) => `${marker} ${b}`).join(stats.bulletBlankLines ? "\n\n" : "\n");
}

async function writeStory({ story, profile, meta, hints = {}, extra = "", onUsage }) {
  const out = await chatJson({
    system: systemPrompt(profile, meta, hints),
    user: [
      `SOURCE HEADLINE: ${story.title}`,
      story.otherHeadlines?.length ? `ALSO CARRIED AS: ${story.otherHeadlines.join(" || ")}` : "",
      `SOURCE: ${story.url}`,
      story.publishedAt ? `PUBLISHED: ${new Date(story.publishedAt).toISOString()} (today is ${new Date().toISOString().slice(0, 10)})` : `PUBLISH DATE UNKNOWN (today is ${new Date().toISOString().slice(0, 10)}) — set skip if the text describes events from an earlier year or clearly older than two days.`,
      "",
      "SOURCE TEXT:",
      story.text,
      extra ? `\n${extra}` : "",
    ].filter(Boolean).join("\n"),
    temperature: 0.45,
    maxTokens: 900,
    onUsage,
  });
  if (out.skip) return { skip: true, reason: String(out.skip_reason || "not newsworthy") };

  const stats = profile?.stats || {};
  const bullets = (Array.isArray(out.bullets) ? out.bullets : [])
    .map((b) => String(b).replace(/^\s*[-•*]\s*/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, Math.max(3, stats.bulletCount || 4));
  const headline = tidyHeadline(out.headline, (stats.bracketShare || 0) >= 30);
  if (!headline || bullets.length < 3) return { skip: true, reason: "model returned an incomplete story" };

  const category = matchOption(meta.categories, out.category) || matchOption(meta.categories, hints.categoryHint);
  const stateOpt = matchOption(meta.states, out.state) || (out.state === "" ? null : matchOption(meta.states, hints.stateHint));
  const tag = ["breaking", "trending"].includes(out.tag) ? out.tag : "none";
  return {
    headline,
    bullets,
    detailBody: formatBody(bullets, stats),
    categoryId: category ? Number(category.id) || null : null,
    stateId: stateOpt ? Number(stateOpt.id) || null : null,
    categoryName: category?.name || String(out.category || ""),
    stateName: stateOpt?.name || String(out.state || ""),
    tag,
    flags: Array.isArray(out.flags) ? out.flags.map(String).slice(0, 6) : [],
    imageQuery: clip(String(out.image_query || "").replace(/[^\p{L}\p{N}\s'.-]/gu, " ").replace(/\s+/g, " "), 80),
  };
}

/* ── A run ── */
let running = null;

export function isRunning() { return Boolean(running); }

export function runWriter(opts = {}) {
  if (running) return running;
  running = doRun(opts).finally(() => { running = null; });
  return running;
}

async function doRun({ max = 5, trigger = "manual", dryRun = false, sourcesOverride = null, getMeta = async () => ({ categories: [], states: [] }), onUsage } = {}) {
  if (!isConfigured()) throw new Error("No database configured.");
  // Refused before the run is logged, so a misconfigured server cannot hold
  // the hourly slot that the schedule guard reads from pix_ai_runs.
  if (!(OPENAI_KEY || process.env.OPENAI_API_KEY)) {
    throw Object.assign(new Error("OPENAI_API_KEY is not set on the server."), { status: 503 });
  }
  await ensureAiSchema();
  const { rows: runRows } = await query("insert into pix_ai_runs (trigger) values ($1) returning id", [trigger]);
  const runId = runRows[0].id;
  const log = [];
  let stopped = false;
  const written = [];
  const skipped = [];
  try {
    let style = await latestStyle();
    if (!style || Date.now() - new Date(style.created_at).getTime() > STYLE_MAX_AGE_MS) {
      try {
        style = await trainStyle({ onUsage });
        log.push(`Retrained on ${style.trained_on} posts from the last ${TRAIN_WINDOW_HOURS}h.`);
      } catch (err) {
        log.push(`Training skipped: ${err.message}`);
      }
    }
    const profile = style?.profile || null;

    const settingsNow = sourcesOverride ? { states: [] } : await getSettings();
    const states = settingsNow.states || [];
    const sources = sourcesOverride || sourcesForStates(await listSources(), states);
    if (!sources.length) {
      throw new Error(states.length ? `No active sources for ${states.join(", ")} — add one or pick other states.` : "Add at least one source link first.");
    }
    log.push(`Scraping ${states.length ? states.join(", ") : "all states"}: ${sources.length} source${sources.length === 1 ? "" : "s"}.`);

    let meta = { categories: [], states: [] };
    try { meta = { categories: [], states: [], ...(await getMeta()) }; } catch (err) { log.push(`Categories unavailable: ${err.message}`); }

    const health = [];
    const candidates = await gatherCandidates(sources, log, health);
    const clusters = clusterStories(candidates);
    const covered = await recentlyCovered();
    const notCovered = clusters.filter((c) => !isCovered(c, covered));
    // Importance bar: only breaking news, or a story more than one outlet is
    // carrying (trending), is written. Quiet hours write nothing rather than
    // filling the slots with minor items for QA to wade through.
    const fresh = notCovered.filter(isImportant);
    const minorSet = new Set(notCovered.filter((c) => !isImportant(c)));
    log.push(`${candidates.length} headlines → ${clusters.length} stories → ${notCovered.length} not yet covered → ${fresh.length} breaking or trending.`);

    /* The story feed the AI Writer dashboard lists: every story found this
       visit and what happened to it. Entries are updated as the loop goes. */
    const freshSet = new Set(fresh);
    const feedOf = new Map();
    const feed = clusters.slice(0, 60).map((cl) => {
      const entry = {
        title: cl.lead.title,
        url: cl.lead.url,
        sourceIds: [...new Set(cl.items.map((i) => i.source.id))],
        sourceUrls: [...new Set(cl.items.map((i) => i.source.url))],
        attention: cl.attention,
        breaking: Boolean(cl.breaking),
        state: cl.lead.source.state_hint || null,
        category: cl.lead.source.category_hint || null,
        publishedAt: cl.lead.publishedAt || null,
        status: freshSet.has(cl) ? "queued" : minorSet.has(cl) ? "minor" : "covered",
      };
      feedOf.set(cl, entry);
      return entry;
    });
    const mark = (cl, fields) => { const e = feedOf.get(cl); if (e) Object.assign(e, fields); };
    const progress = () => query("update pix_ai_runs set stats = $2 where id = $1",
      [runId, JSON.stringify({ found: candidates.length, storyCount: clusters.length, fresh: fresh.length, sources: health, feed, written, skipped, log })]).catch(() => {});
    await progress();

    /* Max stories per visit applies to EACH state, so a busy state cannot
       use up the slots of a quieter one when several are scraped at once. */
    const stateOf = (cl) => String(cl.lead.source.state_hint || "Other");
    const perState = new Map();
    const full = (cl) => (perState.get(stateOf(cl)) || 0) >= max;
    for (const cluster of fresh) {
      if (fresh.every(full)) break;
      if (full(cluster)) continue;
      if (await stopRequested(runId)) { stopped = true; log.push("Stopped by QA."); break; }
      const skip = (reason) => {
        skipped.push({ title: cluster.lead.title, reason });
        mark(cluster, { status: "skipped", reason });
        return progress();
      };
      mark(cluster, { status: "drafting" });
      await progress();
      const story = await readStory(cluster);
      if (!story) { await skip("could not read the article"); continue; }
      if (story.old) {
        await skip(`old article${story.publishedAt ? ` (${story.publishedAt.toISOString().slice(0, 10)})` : ""}`);
        continue;
      }
      story.otherHeadlines = cluster.items.slice(1, 4).map((i) => i.title);
      const hints = { stateHint: cluster.lead.source.state_hint, categoryHint: cluster.lead.source.category_hint };
      let result;
      try {
        result = await writeStory({ story, profile, meta, hints, onUsage });
      } catch (err) {
        await skip(err.message);
        if (/OpenAI (401|429)|OPENAI_API_KEY/.test(err.message)) break;
        continue;
      }
      if (result.skip) { await skip(result.reason); continue; }

      /* Picture: the source's own photo first. When the article has none (or
         only a logo/thumbnail), search the web for a relevant one. */
      if (story.image && !(await usableImage(story.image))) story.image = null;
      let imageSource = story.image ? "ai-writer-source" : null;
      if (!story.image) {
        story.image = await findWebImage(result.imageQuery || result.headline.replace(/[[\]]/g, ""));
        if (story.image) imageSource = "ai-writer-web";
      }

      if (dryRun) {
        written.push({ id: null, headline: result.headline, body: result.detailBody, category: result.categoryName, state: result.stateName, tag: result.tag, flags: result.flags, attention: cluster.attention, url: story.url, image: story.image, imageSource });
        perState.set(stateOf(cluster), (perState.get(stateOf(cluster)) || 0) + 1);
        covered.titles.push(cluster.tokens);
        continue;
      }
      const saved = await savePix(null, {
        user_login_id: AI_WRITER_ID,
        user_name: AI_WRITER_NAME,
        is_draft: false,
        source_url: story.url,
        scraped_title: story.title,
        article_text: story.text,
        detail_text: story.text.slice(0, 500),
        source_image_url: story.image,
        main_image_url: story.image,
        main_image_source: imageSource,
        image_query: result.imageQuery || null,
        ai_headline: result.headline,
        ai_bullets: result.bullets,
        ai_flags: result.flags,
        headline: result.headline,
        detail_body: result.detailBody,
        tag: result.tag,
        category_id: result.categoryId,
        state_id: result.stateId,
        design: {
          aiWriter: {
            runId,
            attention: cluster.attention,
            score: cluster.score,
            sources: cluster.items.slice(0, 6).map((i) => ({ title: i.title, url: i.url })),
            category: result.categoryName,
            state: result.stateName,
            styleId: style?.id || null,
          },
        },
      });
      perState.set(stateOf(cluster), (perState.get(stateOf(cluster)) || 0) + 1);
      covered.titles.push(cluster.tokens);
      written.push({ id: saved.id, headline: result.headline, category: result.categoryName, state: result.stateName, attention: cluster.attention, image: imageSource === "ai-writer-web" ? "web" : imageSource ? "source" : "none" });
      mark(cluster, { status: "written", postId: saved.id, state: result.stateName || cluster.lead.source.state_hint || null, category: result.categoryName || cluster.lead.source.category_hint || null });
      await progress();
    }
    // Anything still "drafting" was interrupted (stop) — it waits for the next visit.
    for (const e of feed) if (e.status === "drafting") e.status = "queued";

    const stats = { written, skipped: skipped.slice(0, 30), log, stopped,
                    found: candidates.length, storyCount: clusters.length, fresh: fresh.length, sources: health, feed };
    await query("update pix_ai_runs set finished_at = now(), stats = $2 where id = $1", [runId, JSON.stringify(stats)]);
    return { runId, ...stats };
  } catch (err) {
    await query("update pix_ai_runs set finished_at = now(), error = $2, stats = $3 where id = $1",
      [runId, err.message, JSON.stringify({ written, skipped, log })]).catch(() => {});
    throw err;
  }
}

/* ── QA rewrite ──
   Rewrites the headline and bullets of ANY unpublished post from its source,
   optionally following QA's instruction ("shorter", "lead with the court
   order"). Saved straight onto that post; QA then reviews it as usual. */
export async function rewritePost(id, { instructions = "", by = null, getMeta = async () => ({ categories: [], states: [] }), onUsage } = {}) {
  const result = await rewritePostInner(id, { instructions, getMeta, onUsage });
  await ensureAiSchema().then(() => query(
    "insert into pix_ai_rewrites (post_id, by_user, instructions) values ($1, $2, $3)",
    [String(id), by, clip(instructions || "", 400) || null]
  )).catch((err) => console.warn(`[ai-writer] rewrite log failed: ${err.message}`));
  return result;
}

async function rewritePostInner(id, { instructions = "", getMeta = async () => ({ categories: [], states: [] }), onUsage } = {}) {
  const post = await getPix(id);
  if (!post) throw Object.assign(new Error("That post no longer exists."), { status: 404 });
  if (post.published_at) throw Object.assign(new Error("This post is already published — DailyMattr has no edit, so it cannot be rewritten here."), { status: 409 });

  let text = String(post.article_text || "");
  let image = null;
  if (text.length < 350 && post.source_url) {
    try {
      const { html, finalUrl } = await fetchPublicHtml(post.source_url, { userAgent: USER_AGENT });
      text = extractArticle(html) || text;
      if (!post.main_image_url) {
        const found = extractBestArticleImage(html, finalUrl, { title: post.headline || "" });
        image = found ? upgradeImageToHighestQuality(found) : null;
      }
    } catch { /* fall back to what the post already says */ }
  }
  if (text.length < 120) text = `${text}\n\nCURRENT VERSION (rewrite this; add no new facts):\n${post.headline || ""}\n${post.detail_body || ""}`;

  let meta = { categories: [], states: [] };
  try { meta = { categories: [], states: [], ...(await getMeta()) }; } catch { /* filing stays as it is */ }
  const style = await latestStyle();
  const result = await writeStory({
    story: { title: post.scraped_title || post.headline || "", url: post.source_url || "", text },
    profile: style?.profile || null,
    meta,
    extra: [
      `CURRENT HEADLINE: ${post.headline || ""}`,
      `CURRENT BULLETS:\n${post.detail_body || ""}`,
      "Rewrite this post. Do not set skip.",
      instructions ? `QA INSTRUCTION (follow it): ${clip(instructions, 400)}` : "",
    ].filter(Boolean).join("\n"),
    onUsage,
  });
  if (result.skip) throw Object.assign(new Error(`The writer could not rewrite this: ${result.reason}`), { status: 422 });

  const fields = {
    headline: result.headline,
    detail_body: result.detailBody,
    ai_headline: result.headline,
    ai_bullets: result.bullets,
    ai_flags: result.flags,
  };
  if (!post.category_id && result.categoryId) fields.category_id = result.categoryId;
  if (!post.state_id && result.stateId) fields.state_id = result.stateId;
  if (image) { fields.main_image_url = image; fields.source_image_url = image; }
  if (text !== post.article_text && text.length >= 350) fields.article_text = text;
  await savePix(id, fields);
  return { id, headline: result.headline, detailBody: result.detailBody, flags: result.flags };
}

/* ── Status ── */
export async function getWriterStatus() {
  await ensureAiSchema();
  const [live, settings, style, runs, sources, today] = await Promise.all([
    liveRun(),
    getSettings(),
    latestStyle(),
    readQuery("select id, started_at, finished_at, trigger, stats, error, stop_requested, stopped_by from pix_ai_runs order by started_at desc limit 5"),
    listSources(),
    readQuery(
      `select count(*)::int as written,
              count(*) filter (where approved)::int as approved,
              count(*) filter (where rejected)::int as rejected,
              (select count(*)::int from pix_posts a
                 where a.user_login_id = $1 and not a.approved and not a.rejected and a.published_at is null) as awaiting
         from pix_posts where user_login_id = $1 and created_at > now() - interval '24 hours'`,
      [AI_WRITER_ID]
    ),
  ]);
  return {
    name: AI_WRITER_NAME,
    model: MODEL,
    // Any server's live run counts, so Stop and "Writing…" work across servers.
    running: isRunning() || Boolean(live),
    stopping: Boolean(live?.stop_requested),
    settings,
    nextRunAt: settings.interval_min > 0 && runs.rows[0]
      ? new Date(new Date(runs.rows[0].started_at).getTime() + settings.interval_min * 60_000).toISOString()
      : null,
    sources,
    style: style ? {
      trainedAt: style.created_at,
      trainedOn: style.trained_on,
      approvedShare: style.profile?.approvedShare ?? null,
      stats: style.profile?.stats || {},
      guide: style.profile?.guide || [],
    } : null,
    runs: runs.rows,
    last24h: today.rows[0],
  };
}

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

/* ── Dashboard (AI Articles view on the Review page) ──
   One read for the status cards, the pipeline counts, the story feed and the
   source health. "Today" is the IST day, as everywhere else in Pix. */
const IST_TODAY_SQL = "(date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')";

export async function getDashboard() {
  await ensureAiSchema();
  const [status, runsToday, counts, rewrites] = await Promise.all([
    getWriterStatus(),
    readQuery(
      `select id, started_at, finished_at, stats from pix_ai_runs
        where started_at >= ${IST_TODAY_SQL} or id = (select max(id) from pix_ai_runs where stats ? 'sources')
        order by started_at asc`
    ),
    readQuery(
      `select
         count(*) filter (where created_at >= ${IST_TODAY_SQL})::int as written_today,
         count(*) filter (where created_at >= now() - interval '7 days')::int as written_week,
         count(*) filter (where not approved and not rejected and published_at is null)::int as awaiting,
         count(*) filter (where approved and published_at is null)::int as approved,
         count(*) filter (where rejected and published_at is null)::int as rejected,
         count(*) filter (where published_at >= ${IST_TODAY_SQL})::int as published_today,
         count(*) filter (where published_at is not null)::int as published
       from pix_posts where user_login_id = $1 and (is_draft = false or approved or rejected)`,
      [AI_WRITER_ID]
    ),
    readQuery(`select count(*)::int as n from pix_ai_rewrites where at >= ${IST_TODAY_SQL}`),
  ]);

  /* Story feed: today's visits merged. A story seen on several visits keeps
     the newest outcome but its first "found" time. */
  const byKey = new Map();
  let lastHealth = null;
  for (const run of runsToday.rows) {
    const st = run.stats || {};
    if (Array.isArray(st.sources) && st.sources.length) lastHealth = { at: run.started_at, list: st.sources };
    else if (Array.isArray(st.log)) {
      // Runs from before the health record: read it back from the log lines.
      const list = [];
      for (const s of status.sources) {
        const name = s.label || s.url;
        const line = st.log.find((l) => typeof l === "string" && l.startsWith(`${name}: `));
        if (!line) continue;
        const failed = line.match(/: failed — (.*)$/);
        const n = line.match(/: (\d+) headlines/);
        list.push({ id: s.id, count: n ? Number(n[1]) : 0, error: failed ? failed[1] : null, at: run.started_at });
      }
      if (list.length) lastHealth = { at: run.started_at, list };
    }
    // Runs from before the feed record still list what they wrote.
    const entries = st.feed || (st.written || []).filter((w) => w.id).map((w) => ({
      title: w.headline, url: `post:${w.id}`, sourceIds: [], sourceUrls: [], attention: w.attention || 1,
      breaking: BREAKING_RE.test(w.headline || ""), state: w.state || null, category: w.category || null,
      status: "written", postId: w.id,
    }));
    for (const e of entries) {
      const key = e.url || e.title;
      const prev = byKey.get(key);
      // A later "covered" only means "we already wrote it" — keep the real outcome.
      if (prev && e.status === "covered" && prev.status !== "queued") continue;
      byKey.set(key, { ...e, foundAt: prev?.foundAt || run.started_at, runId: run.id });
    }
  }
  const feed = [...byKey.values()];

  // Join the written ones to their posts for the live QA status and the picture.
  const ids = feed.filter((e) => e.postId).map((e) => String(e.postId));
  const posts = new Map();
  if (ids.length) {
    const { rows } = await readQuery(
      `select id::text as id, headline, source_url, approved, rejected, published_at, main_image_url, main_image_source
         from pix_posts where id::text = any($1::text[])`,
      [ids]
    );
    for (const p of rows) posts.set(p.id, p);
  }
  for (const e of feed) {
    const p = e.postId ? posts.get(String(e.postId)) : null;
    if (e.postId && !p) { e.status = "deleted"; continue; }
    if (p) {
      e.headline = p.headline;
      e.image = p.main_image_url || null;
      e.imageFrom = p.main_image_source === "ai-writer-web" ? "web" : p.main_image_url ? "source" : "none";
      e.status = p.published_at ? "published" : p.rejected ? "rejected" : p.approved ? "approved" : "awaiting";
      if (String(e.url || "").startsWith("post:") && p.source_url) {
        e.url = p.source_url;
        const host = hostOf(p.source_url);
        const match = status.sources.filter((src) => host && hostOf(src.url) === host);
        e.sourceIds = match.map((src) => src.id);
        e.sourceUrls = match.map((src) => src.url);
      }
    }
  }
  for (let i = feed.length - 1; i >= 0; i--) if (feed[i].status === "deleted") feed.splice(i, 1);
  const order = { drafting: 0, awaiting: 1, queued: 2, approved: 3, rejected: 4, published: 5, skipped: 6, minor: 7, covered: 8, deleted: 9 };
  feed.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9)
    || Number(b.breaking) - Number(a.breaking)
    || new Date(b.foundAt) - new Date(a.foundAt));

  const healthOf = new Map((lastHealth?.list || []).map((h) => [String(h.id), h]));
  const sources = status.sources.map((s) => {
    const h = healthOf.get(String(s.id));
    return { ...s, status: !s.active ? "paused" : h?.error ? "error" : h ? "active" : "waiting",
             error: h?.error || null, headlines: h?.count ?? null, lastChecked: h?.at || null };
  });

  const c = counts.rows[0] || {};
  const lastRun = status.runs[0] || null;
  return {
    ...status,
    sources,
    lastRunAt: lastRun ? (lastRun.finished_at || lastRun.started_at) : null,
    foundToday: feed.filter((e) => e.status !== "deleted").length,
    pipeline: {
      detected: feed.filter((e) => e.status === "queued").length,
      drafting: feed.filter((e) => e.status === "drafting").length,
      awaiting: c.awaiting || 0,
      sentBack: rewrites.rows[0]?.n || 0,
      approved: c.approved || 0,
      rejected: c.rejected || 0,
      published: c.published || 0,
    },
    totals: { written_today: c.written_today || 0, written_week: c.written_week || 0, published_today: c.published_today || 0 },
    feed: feed.slice(0, 80),
  };
}

/* ── Images ── */
const MIN_IMAGE_WIDTH = 500;
// Stock libraries serve watermarked previews — never usable on a card.
const WATERMARKED_HOSTS = /\b(dreamstime|shutterstock|alamy|istockphoto|gettyimages|depositphotos|123rf|bigstockphoto|stock\.adobe|adobestock|canstockphoto|agefotostock|vectorstock|freepik|pond5|stocksy|superstock|masterfile)\./i;

/* True when the URL is a real, reasonably large photo (not a logo, icon or
   broken link). Goes through the same SSRF guard as every other fetch. */
async function usableImage(url) {
  try {
    const { buffer } = await fetchPublicImage(url, { userAgent: USER_AGENT });
    const size = imageSize(buffer);
    if (!size?.width || !size?.height) return false;
    const ratio = size.width / size.height;
    return size.width >= MIN_IMAGE_WIDTH && ratio > 0.5 && ratio < 2.6;
  } catch {
    return false;
  }
}

/* Relevant photo from the web for a story whose source has none. */
export async function findWebImage(searchQuery) {
  const q = String(searchQuery || "").trim();
  if (!q) return null;
  for (const search of [tryBingImages, tryGoogleImages, tryDuckDuckGoImages]) {
    let results = [];
    try { results = await search(q, 8); } catch { /* next engine */ }
    for (const r of results.filter((x) => x?.image && !WATERMARKED_HOSTS.test(x.image)).slice(0, 6)) {
      if (await usableImage(r.image)) return r.image;
    }
  }
  return null;
}

/* ── Schedule ──
   Ticks every 5 minutes and reads the frequency QA chose from pix_ai_settings
   on each tick, so a change on the Review page applies without a restart. */
/* A visit cut off by a server stop never writes finished_at. Close it so the
   run history says what happened and the dashboard does not read it as live. */
export async function closeInterruptedRuns() {
  await ensureAiSchema();
  const { rowCount } = await query(
    `update pix_ai_runs set finished_at = now(), error = 'Interrupted — the server stopped during this visit.'
      where finished_at is null and started_at < now() - interval '20 minutes'`
  );
  return rowCount || 0;
}

export function startAiWriterSchedule({ getMeta, onUsage }) {
  closeInterruptedRuns().then((n) => { if (n) console.log(`[ai-writer] closed ${n} visit(s) interrupted by a server stop`); }).catch(() => {});
  const tick = async () => {
    if (running) return;
    let settings;
    try {
      settings = await getSettings();
      if (!(settings.interval_min > 0)) return;     // Manual only
      /* Cross-process guard: a laptop and Railway pointed at one database must
         not both write the same slot's stories. Any run (manual or scheduled,
         from any server) inside the current interval counts. */
      const { rows } = await readQuery(
        "select 1 from pix_ai_runs where started_at > now() - ($1 || ' minutes')::interval limit 1",
        [String(Math.max(5, settings.interval_min - 3))]
      );
      if (rows.length) return;
    } catch (err) {
      console.warn(`[ai-writer] schedule check failed: ${err.message}`);
      return;
    }
    runWriter({ max: settings.max_per_run, trigger: "schedule", getMeta, onUsage })
      .then((r) => console.log(`[ai-writer] scheduled run: ${r.written.length} written, ${r.skipped.length} skipped`))
      .catch((err) => console.warn(`[ai-writer] scheduled run failed: ${err.message}`));
  };
  const timer = setInterval(tick, 5 * 60_000);
  timer.unref?.();
  setTimeout(tick, 60_000).unref?.();
  console.log("[ai-writer] schedule on — frequency is set on the Review page (AI Articles).");
  return timer;
}

function clip(v, n) {
  return String(v ?? "").trim().slice(0, n);
}
