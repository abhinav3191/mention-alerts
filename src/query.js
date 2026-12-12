// Boolean alert queries.
//   acme                     word
//   "acme corp"              exact phrase
//   acme AND pricing         both (AND is implied between adjacent terms)
//   acme OR "acme inc"       either
//   acme NOT job  /  -job    exclude
//   (acme OR acmeco) review  grouping
//   acme, acme corp, acmeco  comma list = any of these names; a multi-word item is a phrase
//                            ("acme corp"). Commas bind loosest of all.

export function tokenize(input) {
  const tokens = [];
  const re = /\s*(?:(\()|(\))|"([^"]*)"|(-)(?=\S)|(,)|([^\s()",]+))/y;
  let m;
  while (!/^\s*$/.test(input.slice(re.lastIndex))) {
    const at = re.lastIndex;
    if (!(m = re.exec(input))) throw new Error(`Can't read query near: ${input.slice(at).trim()} (unclosed quote?)`);
    if (m[1]) tokens.push({ type: "(" });
    else if (m[2]) tokens.push({ type: ")" });
    else if (m[3] !== undefined) { if (m[3].trim()) tokens.push({ type: "term", value: m[3].trim().toLowerCase(), phrase: true }); }
    else if (m[4]) tokens.push({ type: "NOT" });
    else if (m[5]) tokens.push({ type: "," });
    else if (m[6]) {
      const w = m[6];
      if (w === "AND" || w === "OR" || w === "NOT") tokens.push({ type: w });
      else tokens.push({ type: "term", value: w.toLowerCase(), phrase: false });
    }
  }
  return tokens;
}

export function parse(input) {
  const tokens = tokenize(input);
  if (!tokens.length) throw new Error("Query is empty");
  return parseTokens(tokens);
}

// Split a token list at commas that aren't inside parentheses.
function splitTopLevel(tokens) {
  const parts = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === "(") depth++;
    if (t.type === ")" && --depth < 0) throw new Error('Unexpected ")"');
    if (t.type === "," && depth === 0) parts.push([]);
    else parts[parts.length - 1].push(t);
  }
  if (depth > 0) throw new Error("Missing closing parenthesis");
  return parts;
}

// Pull top-level exclusions (-x, NOT x, -"a b", -(a OR b)) out of an item's tokens.
function liftExclusions(tokens) {
  const rest = [], nots = [];
  for (let j = 0; j < tokens.length; j++) {
    if (tokens[j].type !== "NOT") { rest.push(tokens[j]); continue; }
    let k = j + 1;
    if (tokens[k]?.type === "(") {
      for (let depth = 0; k < tokens.length; k++) {
        if (tokens[k].type === "(") depth++;
        if (tokens[k].type === ")" && --depth === 0) break;
      }
    }
    if (k >= tokens.length) throw new Error("Nothing after NOT / -");
    nots.push(tokens.slice(j, k + 1));
    j = k;
  }
  return { rest, nots };
}

// Comma list: `cleartrip, clear trip -site:cleartrip.com`
//   → (cleartrip OR "clear trip") AND NOT site:cleartrip.com
// Items made only of plain words are names, so several words become one phrase,
// and exclusions in any item apply to the whole list.
function parseTokens(tokens) {
  const parts = splitTopLevel(tokens);
  if (parts.length === 1) return parseExpr(tokens);

  const items = [], nots = [];
  for (const part of parts) {
    const lifted = liftExclusions(part);
    nots.push(...lifted.nots);
    const toks = lifted.rest;
    if (!toks.length) continue; // tolerate ", ," and trailing commas
    const node = toks.length > 1 && toks.every((t) => t.type === "term" && !t.phrase)
      ? { op: "term", value: toks.map((t) => t.value).join(" "), phrase: true }
      : parseTokens(toks);
    if (!items.some((n) => JSON.stringify(n) === JSON.stringify(node))) items.push(node);
  }
  if (!items.length) throw new Error("Query needs at least one name or word to look for");

  let ast = items.reduce((left, right) => ({ op: "or", left, right }));
  const seen = new Set();
  for (const n of nots) {
    const node = parseExpr(n);
    const key = JSON.stringify(node);
    if (!seen.has(key)) { seen.add(key); ast = { op: "and", left: ast, right: node }; }
  }
  return ast;
}

// Recursive descent over a token list with no top-level commas.
// Google-style precedence: OR binds tighter than AND, so
// `"acme corp" OR acmeco -jobs` means ("acme corp" OR acmeco) AND NOT jobs.
function parseExpr(tokens) {
  let i = 0;
  const peek = () => tokens[i];

  function parseAnd() {
    let node = parseOr();
    while (peek() && peek().type !== ")") {
      if (peek().type === "AND") i++;
      node = { op: "and", left: node, right: parseOr() };
    }
    return node;
  }
  function parseOr() {
    let node = parseNot();
    while (peek()?.type === "OR") { i++; node = { op: "or", left: node, right: parseNot() }; }
    return node;
  }
  function parseNot() {
    if (peek()?.type === "NOT") { i++; return { op: "not", child: parseNot() }; }
    return parseAtom();
  }
  function parseAtom() {
    const t = tokens[i++];
    if (!t) throw new Error("Query ended unexpectedly");
    if (t.type === "(") {
      // Find the matching ")" and parse the inside on its own (it may hold a comma list).
      let depth = 1, j = i;
      for (; j < tokens.length; j++) {
        if (tokens[j].type === "(") depth++;
        if (tokens[j].type === ")" && --depth === 0) break;
      }
      if (j >= tokens.length) throw new Error("Missing closing parenthesis");
      const inner = tokens.slice(i, j);
      if (!inner.length) throw new Error("Empty parentheses");
      i = j + 1;
      return parseTokens(inner);
    }
    if (t.type === "term") return { op: "term", value: t.value, phrase: t.phrase };
    throw new Error(`Unexpected "${t.type}"`);
  }

  const ast = parseAnd();
  if (i < tokens.length) throw new Error(`Unexpected "${tokens[i].type}"`);
  return ast;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function termMatches(text, value) {
  // Word-boundary match so "acme" doesn't hit "acmeville"; works for phrases too.
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(value)}($|[^\\p{L}\\p{N}])`, "iu").test(text);
}

export function matches(ast, text) {
  switch (ast.op) {
    case "term": return termMatches(text, ast.value);
    case "and": return matches(ast.left, text) && matches(ast.right, text);
    case "or": return matches(ast.left, text) || matches(ast.right, text);
    case "not": return !matches(ast.child, text);
  }
  return false;
}

function collectTerms(ast, wantNegated, negated = false, out = []) {
  if (ast.op === "term") { if (negated === wantNegated) out.push(ast); }
  else if (ast.op === "not") collectTerms(ast.child, wantNegated, !negated, out);
  else { collectTerms(ast.left, wantNegated, negated, out); collectTerms(ast.right, wantNegated, negated, out); }
  return out;
}

const show = (t) => (t.phrase ? `"${t.value}"` : t.value);

// Terms worth sending to search APIs: everything not under a NOT.
export const positiveTerms = (ast) => [...new Set(collectTerms(ast, false).map(show))];

// Raw values of excluded terms, for checking text.
export const negativeTerms = (ast) => [...new Set(collectTerms(ast, true).map((t) => t.value))];
export const positiveValues = (ast) => [...new Set(collectTerms(ast, false).map((t) => t.value))];

// Domains from `-site:example.com` exclusions. They're checked against each result's URL,
// since the text never contains "site:...".
export const excludedSites = (ast) =>
  negativeTerms(ast).filter((v) => v.startsWith("site:")).map((v) => v.slice(5).replace(/^www\./, "")).filter(Boolean);

export function isExcludedUrl(ast, url) {
  const sites = excludedSites(ast);
  if (!sites.length) return false;
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return sites.some((s) => host === s || host.endsWith(`.${s}`));
  } catch { return false; }
}

// The query without `-site:` exclusions: Google News returns nothing at all when they're present,
// so for news they're dropped from the search and applied locally with isExcludedUrl().
export function withoutSiteExclusions(ast) {
  const isSiteNot = (n) => n.op === "not" && n.child.op === "term" && n.child.value.startsWith("site:");
  if (ast.op === "and") {
    if (isSiteNot(ast.right)) return withoutSiteExclusions(ast.left);
    if (isSiteNot(ast.left)) return withoutSiteExclusions(ast.right);
    return { ...ast, left: withoutSiteExclusions(ast.left), right: withoutSiteExclusions(ast.right) };
  }
  if (ast.op === "or") return { ...ast, left: withoutSiteExclusions(ast.left), right: withoutSiteExclusions(ast.right) };
  return ast;
}

// The whole query in Google / Brave syntax: implicit AND, OR, quotes, -exclude.
export function toEngineQuery(ast, top = true) {
  switch (ast.op) {
    case "term": return show(ast);
    case "and": return `${toEngineQuery(ast.left, false)} ${toEngineQuery(ast.right, false)}`;
    case "or": { const s = `${toEngineQuery(ast.left, false)} OR ${toEngineQuery(ast.right, false)}`; return top ? s : `(${s})`; }
    case "not": { const c = toEngineQuery(ast.child, false); return `-${ast.child.op === "and" ? `(${c})` : c}`; } // OR already brings its own parens
  }
}
