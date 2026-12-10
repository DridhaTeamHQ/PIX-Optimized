/* ── Voice summary ──
   DailyMattr is adding a voice AI agent that answers listeners' questions
   about a story. Letting it read the whole source article on every question
   is what makes that agent expensive, so each pix carries a predefined
   summary instead: a glimpse of the story, like a trailer, written once at
   build time and short enough to put in a prompt.

   Grounded strictly in the scraped article text. A summary written from the
   headline alone would be the agent confidently inventing facts out loud, so
   without source text this refuses rather than guessing. */

/* Under 60 words, and never cut: the summary is read aloud, so dropping
   sentences to fit leaves the story stopping short. When the model runs
   long it is asked to rewrite the whole summary shorter instead, a couple of
   times at most. */
export const VOICE_SUMMARY_MAX_WORDS = 60;
/* And not a one-liner. The model sometimes hands back little more than the
   headline, which tells the voice agent nothing the listener has not already
   seen. Too short is treated like too long: ask for a full rewrite. */
export const VOICE_SUMMARY_MIN_WORDS = 30;
const MIN_SENTENCES = 2;
/* DailyMattr's CMS takes at most 400 characters of summary_text. Held here
   rather than trimmed at send time, so what the writer approves is exactly
   what the voice agent gets. */
export const VOICE_SUMMARY_MAX_CHARS = 400;
const REWRITE_ATTEMPTS = 2;
// Enough of a long article to cover it; the model sees nothing past this.
const SOURCE_MAX_CHARS = 16000;
// Below this the "article" is a teaser or a paywall stub, not a source.
const SOURCE_MIN_CHARS = 200;

export const VOICE_SUMMARY_SYSTEM_PROMPT = [
  "You write a short spoken glimpse of ONE news story, like a trailer, for a voice AI news assistant. The assistant will NOT see the original article — only what you write — so it must be clear and self-contained.",
  "",
  "Return STRICT JSON: { \"summary\": string, \"flags\": [string] }",
  "",
  "LENGTH — the hard rule: 2 to 4 short sentences, UNDER 60 words AND UNDER 400 characters in total including spaces (aim for 40 to 55 words, about 300 to 380 characters), one paragraph. Always finish the story — the last sentence must close it, never trail off.",
  "",
  "CONTENT — a trailer of the story, only what the source supports:",
  "- Open with the core of what happened: who (with their role) and what.",
  "- Add the one or two details that matter most: where or when, the key number, or the main reaction.",
  "- Leave everything else out. Never fill a gap.",
  "- Do NOT just restate the headline. The headline is context only; the summary must tell the story in its own complete sentences.",
  "",
  "STYLE — it will be spoken aloud:",
  "- Complete sentences. No bullets, headings, markdown, emojis, URLs or hashtags.",
  "- Clear, neutral, British English. Engaging but never sensational or clickbait. No jargon.",
  "- Write abbreviations the way they should be heard on first use (e.g. 'the Reserve Bank of India, the RBI').",
  "",
  "RULES:",
  "- Use ONLY the provided article text. No outside knowledge, no speculation, no invented figures or quotes.",
  "- Political or contested stories: give each side's position as the source does, without taking one.",
  "- Deaths, suicide and tragedy: neutral and factual, no method details, nothing sensational.",
  "- flags: short notes for the editor when the source is thin, contradicts itself, or reads as old or unverified. Empty array when there is nothing to raise.",
  "",
  "Output ONLY the JSON object.",
].join("\n");

const wordCount = (t) => t.split(/\s+/).filter(Boolean).length;
const sentenceCount = (t) => (t.match(/[.!?](?=\s|$)/g) || []).length;

/* Bullet glyphs and markdown would be read aloud literally ("asterisk"), so
   strip them even though the prompt forbids them. */
function cleanSpoken(text) {
  return String(text || "")
    .replace(/\r/g, "")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
    .replace(/[*_#`]+/g, "")
    // The poster's accent markers — [..], (..) are kept as plain words.
    .replace(/[[\]{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * @param {object} args
 * @param {string} args.headline
 * @param {string} args.articleText  the scraped article body
 * @param {string} args.apiKey       OpenAI key
 * @param {Function} [args.fetchImpl] fetch-compatible function (lets the
 *   server pass its deadline-bound fetch)
 * @returns {Promise<{ status: number, body: object, usages?: object[] }>}
 *   Never throws for an expected failure; the status is what to answer.
 */
export async function generateVoiceSummary({ headline = "", articleText = "", apiKey = "", fetchImpl = fetch }) {
  if (!apiKey) return { status: 503, body: { error: "OPENAI_API_KEY not set on server." } };

  const source = String(articleText || "").replace(/\s+\n/g, "\n").trim().slice(0, SOURCE_MAX_CHARS);
  if (source.length < SOURCE_MIN_CHARS) {
    return {
      status: 422,
      body: { error: "Not enough source text to summarise. Scrape the article link first, or paste the article text." },
    };
  }

  const messages = [
    { role: "system", content: VOICE_SUMMARY_SYSTEM_PROMPT },
    { role: "user", content: `Headline:\n${String(headline || "").trim() || "(none)"}\n\nArticle text:\n${source}` },
  ];
  const usages = [];

  for (let attempt = 0; attempt <= REWRITE_ATTEMPTS; attempt++) {
    const aiRes = await fetchImpl("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        response_format: { type: "json_object" },
        messages,
        temperature: 0.3,
        max_tokens: 400,
      }),
    });

    if (!aiRes.ok) {
      const errText = await aiRes.text().catch(() => "");
      return { status: 502, body: { error: `OpenAI ${aiRes.status}`, detail: errText.slice(0, 200) }, usages, openaiStatus: aiRes.status, openaiBody: errText };
    }

    const data = await aiRes.json();
    usages.push(data);
    const content = data?.choices?.[0]?.message?.content || "{}";
    let parsed = {};
    try { parsed = JSON.parse(content); } catch { /* below */ }

    const summary = cleanSpoken(parsed.summary);
    if (!summary) return { status: 502, body: { error: "AI returned an empty summary." }, usages };

    const words = wordCount(summary);
    const tooShort = words < VOICE_SUMMARY_MIN_WORDS || sentenceCount(summary) < MIN_SENTENCES;
    const tooLong = words >= VOICE_SUMMARY_MAX_WORDS
      || summary.length > VOICE_SUMMARY_MAX_CHARS
      || data?.choices?.[0]?.finish_reason === "length";
    if (!tooShort && !tooLong) {
      return {
        status: 200,
        usages,
        body: {
          summary,
          flags: Array.isArray(parsed.flags) ? parsed.flags.map(String).filter(Boolean) : [],
          sourceChars: source.length,
          words,
          chars: summary.length,
        },
      };
    }

    messages.push(
      { role: "assistant", content },
      tooShort
        ? { role: "user", content: `That summary is only ${words} words and reads like a headline. Rewrite it as 3 to 4 complete sentences, ${VOICE_SUMMARY_MIN_WORDS + 10} to 55 words, telling the story from the article text: who, what, and the key details. Do not repeat the headline. Same JSON format.` }
        : { role: "user", content: `That summary is ${words} words and ${summary.length} characters. Rewrite the whole summary in UNDER ${VOICE_SUMMARY_MAX_WORDS} words and UNDER ${VOICE_SUMMARY_MAX_CHARS} characters including spaces (aim for 45 words, about 340 characters). Keep the core story, drop lesser details, and end on a complete sentence. Same JSON format.` },
    );
  }

  return { status: 502, body: { error: `AI summary kept coming out too short or too long (aim ${VOICE_SUMMARY_MIN_WORDS}–${VOICE_SUMMARY_MAX_WORDS} words, at most ${VOICE_SUMMARY_MAX_CHARS} characters) — generate again, or write it by hand.` }, usages };
}
