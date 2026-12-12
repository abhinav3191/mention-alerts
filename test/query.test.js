import { test } from "node:test";
import assert from "node:assert/strict";
import { parse, matches, positiveTerms, negativeTerms, toEngineQuery, withoutSiteExclusions, isExcludedUrl } from "../src/query.js";
import { normalizeUrl, excerpt, scoreMention } from "../src/checker.js";
import { parseDate } from "../src/sources.js";

test("Serper dates: relative and absolute", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  assert.equal(parseDate("3 hours ago", now), "2026-12-12T09:00:00.000Z");
  assert.equal(parseDate("2 days ago", now), "2026-12-10T12:00:00.000Z");
  assert.equal(parseDate("1 week ago", now), "2026-12-05T12:00:00.000Z");
  assert.equal(new Date(parseDate("Dec 10, 2026")).getDate(), 10); // local date; UTC may differ by timezone
  assert.equal(parseDate(""), null);
  assert.equal(parseDate("sometime"), null);
});

test("comma lists mean any of these names", () => {
  const q = "cleartrip , clear trip , Clear trip";
  assert.equal(hit(q, "Cleartrip launches new hotel deals"), true);
  assert.equal(hit(q, "Booked on Clear Trip yesterday"), true);
  assert.equal(hit(q, "Make your trip plan clear"), false); // words apart aren't the name
  assert.equal(toEngineQuery(parse(q)), 'cleartrip OR "clear trip"'); // duplicate dropped
  // Exclusions in a comma list apply to every name.
  assert.equal(hit("acme -jobs, acmeco", "acme jobs page"), false);
  assert.equal(hit("acme -jobs, acmeco", "acmeco jobs page"), false);
  assert.equal(hit("acme -jobs, acmeco", "acmeco review"), true);
  const own = "cleartrip, clear trip -site:cleartrip.com";
  assert.equal(toEngineQuery(parse(own)), '(cleartrip OR "clear trip") -site:cleartrip.com');
  assert.equal(hit(own, "Booked on Clear Trip"), true);
  assert.equal(toEngineQuery(parse('acme, acmeco -"acme jobs" NOT (hiring OR careers)')),
    '(acme OR acmeco) -"acme jobs" -(hiring OR careers)');
  assert.throws(() => parse("-jobs, -careers"));
});

test("-site: exclusions: dropped from news query, checked against URLs", () => {
  const ast = parse("cleartrip, clear trip -site:cleartrip.com -refund");
  assert.equal(toEngineQuery(withoutSiteExclusions(ast)), '(cleartrip OR "clear trip") -refund');
  assert.equal(isExcludedUrl(ast, "https://www.cleartrip.com/offers/x"), true);
  assert.equal(isExcludedUrl(ast, "https://me.cleartrip.com/hotels"), true);
  assert.equal(isExcludedUrl(ast, "https://notcleartrip.com/x"), false);
  assert.equal(isExcludedUrl(ast, "https://reddit.com/r/AirTravelIndia/cleartrip"), false);
  assert.equal(isExcludedUrl(parse("acme"), "https://acme.com"), false);
  assert.equal(hit("(acme, acme corp) review", "acme corp review"), true);
  assert.equal(hit("acme,", "acme"), true);
  assert.equal(hit("acme pricing", "acme only"), false); // no comma: words still AND
  assert.throws(() => parse(" , , "));
});

test("engine query keeps the boolean logic in Google syntax", () => {
  assert.equal(toEngineQuery(parse('"acme corp" OR acmeco -jobs')), '("acme corp" OR acmeco) -jobs');
  assert.equal(toEngineQuery(parse("acme NOT (jobs OR hiring)")), "acme -(jobs OR hiring)");
  assert.equal(toEngineQuery(parse("acme")), "acme");
  assert.deepEqual(negativeTerms(parse("acme -jobs NOT \"we're hiring\"")), ["jobs", "we're hiring"]);
});

test("excerpt centres on the match", () => {
  const text = "x ".repeat(400) + "we switched to Acme last week " + "y ".repeat(400);
  const e = excerpt(text, parse("acme"));
  assert.match(e, /^….*Acme last week.*…$/);
  assert.ok(e.length < 320);
});

test("priority: headline + fresh is high, passing mention is low", () => {
  const ast = parse("acme");
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 5 * 864e5).toISOString();
  assert.equal(scoreMention(ast, { publishedAt: now, engagement: 0.3 }, { inTitle: true }).priority, "high");
  assert.equal(scoreMention(ast, { publishedAt: old, engagement: 0.3 }, { inTitle: true }).priority, "medium");
  assert.equal(scoreMention(ast, { publishedAt: now, engagement: 0.15 }, { inTitle: false }).priority, "low");
  assert.equal(scoreMention(ast, { publishedAt: old, engagement: 0.8 }, { inTitle: false }).priority, "medium");
});

const hit = (q, text) => matches(parse(q), text);

test("single word uses word boundaries", () => {
  assert.equal(hit("acme", "We love Acme!"), true);
  assert.equal(hit("acme", "acmeville news"), false);
});

test("phrases, implicit AND, OR, NOT, minus, groups", () => {
  assert.equal(hit('"acme corp"', "the Acme Corp launch"), true);
  assert.equal(hit('"acme corp"', "acme the corp"), false);
  assert.equal(hit("acme pricing", "acme raised pricing"), true);
  assert.equal(hit("acme pricing", "acme only"), false);
  assert.equal(hit("acme OR widgetco", "widgetco ships"), true);
  assert.equal(hit("acme -jobs", "acme jobs page"), false);
  assert.equal(hit("acme NOT jobs", "acme review"), true);
  assert.equal(hit("(acme OR widgetco) review", "widgetco review"), true);
  assert.equal(hit("(acme OR widgetco) review", "widgetco launch"), false);
});

test("positive terms skip negated ones", () => {
  assert.deepEqual(positiveTerms(parse('"acme corp" OR acmeco -jobs NOT (hiring)')), ['"acme corp"', "acmeco"]);
});

test("bad queries throw", () => {
  assert.throws(() => parse(""));
  assert.throws(() => parse("(acme"));
  assert.throws(() => parse('"acme'));
  assert.throws(() => parse("acme OR"));
});

test("normalizeUrl strips tracking and www", () => {
  assert.equal(normalizeUrl("https://www.example.com/a/?utm_source=x&id=2#top"), "https://example.com/a/?id=2");
});
