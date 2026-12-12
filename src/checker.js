import { parse, matches, positiveTerms, positiveValues, negativeTerms, termMatches, toEngineQuery, withoutSiteExclusions, isExcludedUrl } from "./query.js";
import { sources, ENGINE_SOURCES } from "./sources.js";
import { alerts, mentions } from "./db.js";
import { windowFor, isDue, WINDOWS } from "./schedule.js";
import { sendDigest } from "./digest.js";

const MAX_TERMS = 4;
// Results dated before the search window (plus a day of slack) are ignored; undated web pages are kept.
// Never less than a week, matching Hacker News' minimum look-back.
const maxAgeDays = (win) => Math.max(WINDOWS[win]?.days ?? 7, 7) + 1;

export function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$|ref_src|mc_)/i.test(k)) u.searchParams.delete(k);
    }
    u.hostname = u.hostname.replace(/^www\./, "");
    return u.toString().replace(/\/$/, "");
  } catch {
    return raw;
  }
}

const ageHours = (publishedAt) => (publishedAt ? (Date.now() - new Date(publishedAt).getTime()) / 3.6e6 : null);

// Priority answers "should I look at this today?":
//   high   = the brand is the subject (named in the headline) AND it's fresh (<24h) or getting traction
//   medium = the brand is the subject, or a passing mention that's getting traction
//   low    = passing mention
// `score` (0..1) only orders mentions within a priority.
export function scoreMention(ast, r, { inTitle }) {
  const age = ageHours(r.publishedAt);
  const recency = age === null ? 0.3 : Math.max(0, Math.min(1, 1 - age / (24 * 7)));
  const engagement = r.engagement ?? 0;
  const score = Math.round((0.45 * engagement + 0.35 * recency + 0.2 * (inTitle ? 1 : 0)) * 100) / 100;
  const traction = engagement >= 0.5;
  const fresh = age !== null && age <= 24;
  const priority = inTitle && (fresh || traction) ? "high" : inTitle || traction ? "medium" : "low";
  return { score, priority };
}

// ~300 characters around the first place the alert matches, so you can see the mention in context.
export function excerpt(text, ast, width = 300) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= width) return clean;
  let at = -1;
  for (const v of positiveValues(ast)) {
    const i = clean.toLowerCase().indexOf(v);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return clean.slice(0, width) + "…";
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(clean.length, start + width);
  return (start > 0 ? "…" : "") + clean.slice(start, end) + (end < clean.length ? "…" : "");
}

// Several matching comments in one HN thread become one mention ("+N more").
function collapseThreads(results) {
  const byThread = new Map();
  const out = [];
  for (const r of results) {
    if (!r.threadId) { out.push(r); continue; }
    const first = byThread.get(r.threadId);
    if (first) { first.extra = (first.extra || 0) + 1; continue; }
    byThread.set(r.threadId, r);
    out.push(r);
  }
  for (const r of byThread.values()) if (r.extra) r.title += ` (+${r.extra} more comment${r.extra > 1 ? "s" : ""})`;
  return out;
}

// window: "auto" (see schedule.js) or "day" | "week" | "month".
export async function checkAlert(alert, { window = "auto", log = console.log } = {}) {
  const win = windowFor(alert, window);
  const ast = parse(alert.query);
  const terms = positiveTerms(ast).slice(0, MAX_TERMS);
  const excluded = negativeTerms(ast);
  const engineQuery = toEngineQuery(ast);
  const errors = [];
  const seen = new Map();

  // Search engines get the whole query once; keyword APIs get one call per term.
  // Google News returns nothing when a query has -site:, so news searches without it.
  const newsQuery = toEngineQuery(withoutSiteExclusions(ast));
  const calls = Object.entries(sources).flatMap(([name, fn]) =>
    (ENGINE_SOURCES.has(name) ? [name === "news" ? newsQuery : engineQuery] : terms).map((q) => [name, fn, q]));

  await Promise.all(calls.map(async ([name, fn, q]) => {
    try {
      for (const r of await fn(q, win)) {
        if (!r.url) continue;
        const url = normalizeUrl(r.url);
        if (!seen.has(url)) seen.set(url, { ...r, url });
      }
    } catch (e) {
      errors.push(`${name} (${q}): ${e.message}`);
    }
  }));

  const kept = [];
  for (const r of seen.values()) {
    if (isExcludedUrl(ast, r.url)) continue; // -site:example.com, checked against the URL
    if (r.publishedAt && Date.now() - new Date(r.publishedAt).getTime() > maxAgeDays(win) * 864e5) continue;
    const text = `${r.headline ?? r.title} ${r.text}`;
    const local = matches(ast, text);
    // Engines matched article text we can't see; trust them unless an excluded term is visible.
    const trusted = !local && r.engineMatched && !excluded.some((v) => termMatches(text, v));
    if (local || trusted) kept.push({ ...r, bodyOnly: trusted });
  }

  let added = 0;
  for (const r of collapseThreads(kept)) {
    // Comments' titles are their thread's, so only stories / articles can name the brand in the headline.
    const inTitle = !r.bodyOnly && !r.threadId && matches(ast, r.headline ?? r.title);
    const { score, priority } = scoreMention(ast, r, { inTitle });
    const snippet = r.bodyOnly
      ? `Mentioned in the article text, not the headline (matched by ${r.engine || r.source}).`
      : excerpt(r.text, ast);
    const isNew = mentions.insert({
      alertId: alert.id, source: r.source, url: r.url, title: r.title,
      snippet, publishedAt: r.publishedAt, score, priority,
    });
    if (isNew) added++;
  }
  alerts.markChecked(alert.id);

  log(`[check] alert #${alert.id} "${alert.name}" (${WINDOWS[win].label}): ${seen.size} results, ${kept.length} matched, ${added} new mentions${errors.length ? `, ${errors.length} source errors` : ""}`);
  for (const e of errors) log(`  ! ${e}`);
  return { results: seen.size, added, errors, window: win };
}

// Automatic alerts whose time has come: check, then email what's new.
// Manual alerts never run here. `all: true` runs every alert now (CLI "check --all").
export async function runDueAlerts({ all = false, log = console.log } = {}) {
  let ran = 0;
  for (const alert of alerts.all()) {
    if (!all && !isDue(alert)) continue;
    try {
      await checkAlert(alert, { log });
      await sendDigest(alerts.get(alert.id), { log });
      ran++;
    } catch (e) { log(`[run] alert #${alert.id} failed: ${e.message}`); }
  }
  return ran;
}
