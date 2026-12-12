# Mention Alerts (MVP)

A small, self-hosted take on a Google Alerts replacement: boolean keyword alerts, several sources, deduped and prioritized mentions, a per-day chart, and email digests.

No npm dependencies. Needs Node 22.13+ (uses the built-in `node:sqlite`).

## Run

```powershell
copy .env.example .env   # optional: add API keys
npm start                # http://localhost:3030
```

Add API keys on the **Settings** page (top right): a Serper key turns on Google web + news search, a Resend key turns on email. You can also put them in `.env`; a value saved in Settings wins.

Create an alert in the browser; its first check runs immediately. Each alert **runs** one of two ways (change it any time on the alert's page):

- **Manual** (default): only when you click **Check now**. Pick how far back to search: since the last check (default), or the past day, week or month. Manual runs don't email; use **Send digest now**.
- **Automatic, daily / weekly / monthly**: runs once per period while the app is open, searches that period, and emails the new mentions. If the app was closed when a run was due, it runs on the next start and searches back far enough to cover the gap.

Each check costs 2 Serper credits (one web search, one news search), so a weekly alert uses about 9 a month.

Without a server, from cron or Task Scheduler:

```powershell
npm run check            # run automatic alerts that are due, email what's new
npm run check -- --all   # run every alert now, manual ones included
npm run digest           # email every unsent mention now
npm test         # query-parser tests
```

## Query syntax

| Query | Matches |
|---|---|
| `acme` | the word "acme" (not "acmeville") |
| `"acme corp"` | the exact phrase |
| `acme pricing` / `acme AND pricing` | both |
| `acme OR acmeco` | either |
| `acme -jobs` / `acme NOT jobs` | excludes "jobs" |
| `(acme OR acmeco) review` | groups |
| `acme, acme corp, acmeco` | any of these names; multi-word items are phrases (`"acme corp"`) |
| `acme -site:acme.com` | excludes a site (Google News / Brave only) |

OR binds tighter than AND, as in Google: `"acme corp" OR acmeco -jobs` means `("acme corp" OR acmeco) -jobs`.

How the query is used:
- **Google News and Brave** get the whole query in one search. They match full article text we never see, so a result is kept even when its headline doesn't name the brand; it's stored as a low-priority "mentioned in the article text" match.
- **Hacker News and Reddit** are searched once per non-excluded term (up to 4); the full query is then checked against each result's own text.

### Tips for brand alerts (from testing Ahrefs, Semrush, Notion and Canva)

- **Distinctive names** (Ahrefs, Semrush) need nothing more than the name.
- **Names that are also words** (Notion, Apple, Square) pick up everyday uses ("the notion that…") and look-alikes (a racehorse called Perpetual Notion, a magazine called *Notion*). Exclude the look-alikes by name or site: `Notion -"perpetual notion" -site:notion.online`.
- **Be careful excluding common phrases** like `-"the notion"`: search engines apply exclusions to the full article, so real coverage that happens to contain the phrase disappears too. For common-word brands, an AI relevance check is the better fix (not built yet).
- **Exclude your own site** (`-site:yourbrand.com`) so your own pages don't count as mentions. In a comma list, exclusions apply to every name: `cleartrip, clear trip -site:cleartrip.com`.

## Sources

| Source | Key | Notes |
|---|---|---|
| Hacker News (Algolia) | none | stories + comments |
| News | none, or Serper | Google News via Serper when a Serper key is set; otherwise the free Google News RSS feed. Last 7 days. |
| Web | Serper or Brave | Google web results via Serper (preferred) or Brave Search. Off without a key. Last 7 days. |
| Reddit | none | **Reddit currently returns 403 to unauthenticated requests.** Switch `sources.reddit` to Reddit's OAuth API (app-only token) to enable it. |

Notes from testing with a Serper free account:
- Searches ask for 10 results: free accounts refuse more than 10 combined with OR, quotes, `-exclude` or `site:`.
- Google News returns nothing when the query contains `-site:`, so news is searched without it and every `-site:` exclusion is applied to result URLs instead.
- Hacker News is limited to the past 14 days, and any dated result older than 14 days is ignored.
- Through Serper, Google web results include Reddit, Instagram and Facebook posts, which partly makes up for the Reddit source being blocked.

A failing source never stops the others; errors show in the log and after "Check now".

Add a source by adding a function to `src/sources.js` that returns `{ source, url, title, text, publishedAt, engagement }`.

## Email

With `RESEND_API_KEY` and `EMAIL_FROM` (a verified domain on Resend), digests are emailed. Without them, each digest is written to `outbox/` as an HTML file so you can preview it.

## Scoring

Priority answers "should I look at this today?":

- **High:** the brand is in the headline, and the item is under 24 hours old or getting traction (HN points, Reddit votes).
- **Medium:** the brand is in the headline, or it's a passing mention that's getting traction.
- **Low:** a passing mention (an HN comment, or a match only in the article text).

Within a priority, mentions are sorted by `score = 0.45 × engagement + 0.35 × recency (7-day decay) + 0.2 × headline match`. Tune both in `src/checker.js`.

Several matching comments in one HN thread become one mention ("+2 more comments"), and snippets show the text around the match.

## Layout

```
src/query.js     boolean query parser + matcher
src/sources.js   Hacker News, Reddit, Google News, Brave
src/checker.js   fetch → dedupe (normalized URL) → filter → score → store
src/digest.js    prioritized HTML digest, Resend or outbox
src/db.js        SQLite schema and queries (data/alerts.db)
src/server.js    dashboard + scheduler
src/cli.js       one-shot check / digest
```

## Not in the MVP

Accounts and login, unsubscribe links, LLM sentiment/relevance classification, more sources (X, LinkedIn, YouTube, podcasts, job boards), an MCP server/API, and hosting. Before exposing the dashboard beyond localhost, add authentication: right now anyone who can reach the port can create and delete alerts.
