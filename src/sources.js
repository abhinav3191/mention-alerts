// Each source takes one search term and returns raw results:
//   { source, url, title, text, publishedAt, engagement }
// `engagement` is a rough 0..1 popularity signal used for scoring.

import { settings } from "./db.js";
import { WINDOWS } from "./schedule.js";

// Each source takes (query, window) where window is "day" | "week" | "month".
const TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m" };           // Google / Serper
const WHEN = { day: "when:1d", week: "when:7d", month: "when:30d" };    // Google News RSS
const BRAVE = { day: "pd", week: "pw", month: "pm" };
const REDDIT = { day: "day", week: "week", month: "month" };
// HN is slow-moving, so it always looks back at least a week (repeats are deduplicated).
export const hnDays = (win) => Math.max(WINDOWS[win]?.days ?? 7, 7);

const UA = "mention-alerts/0.1 (self-hosted monitoring)";

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

const NAMED = { quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", amp: "&" };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
    e[0] === "#"
      ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : NAMED[e.toLowerCase()] ?? m);

// Decode first: RSS descriptions carry entity-escaped HTML like "&lt;a href=...&gt;".
const stripHtml = (s = "") =>
  decode(decode(s).replace(/<[^>]*>/g, " ")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

const toIso = (s) => { const d = new Date(s); return isNaN(d) ? null : d.toISOString(); };

// Serper returns dates like "3 hours ago", "2 days ago" or "Dec 10, 2026".
export function parseDate(s, now = Date.now()) {
  if (!s) return null;
  const rel = String(s).match(/(\d+)\s*(second|minute|min|hour|day|week|month)s?\s+ago/i);
  if (rel) {
    const unit = { second: 1e3, minute: 6e4, min: 6e4, hour: 3.6e6, day: 864e5, week: 6048e5, month: 2592e6 }[rel[2].toLowerCase()];
    return new Date(now - Number(rel[1]) * unit).toISOString();
  }
  return toIso(s);
}

// Google results via Serper. `kind` is "search" (web) or "news".
async function serper(kind, q, win = "week") {
  const res = await fetch(`https://google.serper.dev/${kind}`, {
    method: "POST",
    headers: { "X-API-KEY": settings.get("SERPER_API_KEY"), "Content-Type": "application/json" },
    // 10 results (Serper's default). Free accounts refuse num > 10 together with operators
    // like OR, quotes, -exclude or site: ("Query pattern not allowed for free accounts").
    body: JSON.stringify({ q, tbs: TBS[win] ?? TBS.week }),
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 401 || res.status === 403) throw new Error("Serper rejected the API key: check it on the Settings page");
  if (!res.ok) throw new Error(`Serper ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (!(data[kind === "news" ? "news" : "organic"] || []).length) {
    // Not an error (a quiet week is possible), but make it visible in the log.
    console.warn(`  ? Serper ${kind} returned no results for: ${q}`);
  }
  return data;
}

export async function testSerperKey() {
  await serper("search", "test");
}

// Which sources run, for the dashboard.
export function sourceStatus() {
  const serperOn = Boolean(settings.get("SERPER_API_KEY"));
  const braveOn = Boolean(settings.get("BRAVE_API_KEY"));
  return [
    { name: "Hacker News", on: true, how: "free API" },
    { name: "News", on: true, how: serperOn ? "Google News via Serper" : "Google News RSS (free)" },
    { name: "Web", on: serperOn || braveOn, how: serperOn ? "Google via Serper" : braveOn ? "Brave Search" : "off: add a Serper key in Settings" },
    { name: "Reddit", on: false, how: "blocked without Reddit OAuth" },
  ];
}

const scale =(n, max) => Math.min(1, Math.log10(1 + Math.max(0, n || 0)) / Math.log10(1 + max));

// Sources that understand the full boolean query (quotes, OR, -exclude) and match
// against article text we never see. They get the whole query in one call and their
// results are trusted even when our headline/snippet doesn't contain the term.
export const ENGINE_SOURCES = new Set(["news", "web"]);

export const sources = {
  // Hacker News stories + comments, newest first. Free, no key.
  async hackernews(term, win = "week") {
    const q = encodeURIComponent(term.replace(/"/g, ""));
    // typoTolerance=false: otherwise "semrush" also matches "sampling", "stakeholder", ...
    // Time-limited: otherwise a rarely-discussed brand returns posts from years ago.
    const since = Math.floor(Date.now() / 1000) - hnDays(win) * 86400;
    const data = await getJson(`https://hn.algolia.com/api/v1/search_by_date?query=${q}&tags=(story,comment)&hitsPerPage=40&typoTolerance=false&numericFilters=${encodeURIComponent(`created_at_i>${since}`)}`);
    return data.hits
      .filter((h) => (h.comment_text || h.title) && !h._tags?.includes("dead"))
      .map((h) => {
        const isComment = Boolean(h.comment_text);
        return {
          source: "hackernews",
          url: `https://news.ycombinator.com/item?id=${h.objectID}`,
          title: isComment ? `Comment in: ${h.story_title || "HN thread"}` : h.title,
          // Only the item's own words: a comment shouldn't match because of its thread's title.
          text: stripHtml(isComment ? h.comment_text : [h.title, h.story_text].filter(Boolean).join(" ")),
          publishedAt: h.created_at,
          engagement: isComment ? 0.15 : scale(h.points ?? 0, 500),
          threadId: isComment ? h.story_id : null,
        };
      });
  },

  // Reddit posts. Unauthenticated JSON; Reddit may rate-limit or block it.
  async reddit(term, win = "week") {
    const q = encodeURIComponent(term);
    const data = await getJson(`https://www.reddit.com/search.json?q=${q}&sort=new&limit=25&t=${REDDIT[win] ?? "week"}`);
    return data.data.children.map(({ data: p }) => ({
      source: "reddit",
      url: `https://www.reddit.com${p.permalink}`,
      title: `r/${p.subreddit}: ${p.title}`,
      text: `${p.title} ${p.selftext || ""}`,
      publishedAt: new Date(p.created_utc * 1000).toISOString(),
      engagement: scale(p.score + p.num_comments, 2000),
    }));
  },

  // News: Serper's Google News search when a Serper key is set, otherwise the free Google News RSS feed.
  async news(term, win = "week") {
    if (settings.get("SERPER_API_KEY")) {
      const data = await serper("news", term, win);
      return (data.news || []).map((r) => ({
        source: "news",
        url: r.link,
        title: `${stripHtml(r.title)}${r.source ? ` - ${r.source}` : ""}`,
        headline: stripHtml(r.title),
        text: stripHtml(`${r.title} ${r.snippet || ""}`),
        publishedAt: parseDate(r.date),
        engagement: 0.3,
        engineMatched: true, engine: "Google News via Serper",
      }));
    }
    const q = encodeURIComponent(`${term} ${WHEN[win] ?? WHEN.week}`);
    const res = await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`, {
      headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const xml = await res.text();
    const tag = (item, name) => stripHtml((item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)) || [])[1]?.replace(/<!\[CDATA\[|\]\]>/g, ""));
    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 30).map(([, item]) => ({
      source: "news",
      url: tag(item, "link"),
      title: tag(item, "title"),
      // "Headline - Publisher" → "Headline", so a brand's own blog doesn't count as a headline mention.
      headline: tag(item, "title").replace(/\s+-\s+[^-]+$/, ""),
      // The description just repeats the title + publisher; the headline is all the text RSS gives.
      text: tag(item, "title").replace(/\s+-\s+[^-]+$/, ""),
      publishedAt: toIso(tag(item, "pubDate")),
      engagement: 0.3,
      engineMatched: true, engine: "Google News",
    }));
  },

  // Web search: Serper (Google results) if its key is set, else Brave, else skipped.
  async web(term, win = "week") {
    if (settings.get("SERPER_API_KEY")) {
      const data = await serper("search", term, win);
      return (data.organic || []).map((r) => ({
        source: "web",
        url: r.link,
        title: stripHtml(r.title),
        text: stripHtml(`${r.title} ${r.snippet || ""}`),
        publishedAt: parseDate(r.date),
        engagement: 0.3,
        engineMatched: true, engine: "Google via Serper",
      }));
    }
    const braveKey = settings.get("BRAVE_API_KEY");
    if (!braveKey) return [];
    const q = encodeURIComponent(term);
    const data = await getJson(`https://api.search.brave.com/res/v1/web/search?q=${q}&freshness=${BRAVE[win] ?? "pw"}&count=20`, {
      Accept: "application/json", "X-Subscription-Token": braveKey,
    });
    return (data.web?.results || []).map((r) => ({
      source: "web",
      url: r.url,
      title: stripHtml(r.title),
      text: stripHtml(`${r.title} ${r.description || ""}`),
      publishedAt: r.page_age ? toIso(r.page_age) : null,
      engagement: 0.3,
      engineMatched: true, engine: "Brave",
    }));
  },
};
