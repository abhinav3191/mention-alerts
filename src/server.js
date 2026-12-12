import { createServer } from "node:http";
import { alerts, mentions, settings, SETTING_NAMES } from "./db.js";
import { parse } from "./query.js";
import { checkAlert, runDueAlerts } from "./checker.js";
import { sourceStatus, testSerperKey } from "./sources.js";
import { sendDigest, esc, safeUrl } from "./digest.js";
import { SCHEDULES, WINDOWS, windowFor, nextRunAt, scheduleLabel, isValidSchedule } from "./schedule.js";

const PORT = Number(process.env.PORT || 3030);

const fmtTime = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const scheduleOptions = (selected = "manual") => Object.entries(SCHEDULES)
  .map(([v, s]) => `<option value="${v}" ${v === selected ? "selected" : ""}>${s.label}</option>`).join("");

function runsText(a) {
  const next = nextRunAt(a);
  if (next === null) return scheduleLabel(a);
  return `${scheduleLabel(a)} · next ${next <= Date.now() ? "within 10 min" : fmtTime(next)}`;
}

const page = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:900px;margin:0 auto;padding:24px;color:#222;background:#fafafa}
  a{color:#1a5fb4} h1 a{color:inherit;text-decoration:none}
  .card{background:#fff;border:1px solid #e3e3e3;border-radius:8px;padding:16px;margin:0 0 16px}
  label{display:block;font-size:13px;margin:8px 0 4px;color:#555}
  input,select{width:100%;padding:8px;border:1px solid #ccc;border-radius:6px;box-sizing:border-box;font:inherit}
  button{padding:8px 14px;border:0;border-radius:6px;background:#1a5fb4;color:#fff;font:inherit;cursor:pointer}
  button.ghost{background:#eee;color:#333}
  table{width:100%;border-collapse:collapse;font-size:14px} td,th{padding:8px;border-bottom:1px solid #eee;text-align:left;vertical-align:top}
  .pill{font-size:11px;padding:2px 8px;border-radius:10px;color:#fff;text-transform:uppercase}
  .high{background:#c0392b}.medium{background:#d68910}.low{background:#95a5a6}
  .muted{color:#777;font-size:13px} .err{color:#c0392b} .row{display:flex;gap:8px;flex-wrap:wrap}
  code{background:#f0f0f0;padding:1px 5px;border-radius:4px}
  header{display:flex;align-items:center;justify-content:space-between} nav a{margin-left:16px}
  .ok{color:#1e8449} .check{display:inline-flex;gap:6px;align-items:center;font-size:13px;color:#555;margin-top:4px}
  .check input{width:auto}
</style></head><body><header><h1><a href="/">🐭 Mention Alerts</a></h1>
<nav><a href="/">Alerts</a><a href="/settings">Settings</a></nav></header>${body}</body></html>`;

const SETTING_INFO = {
  SERPER_API_KEY: { label: "Serper API key", help: "Google web + news results from serper.dev. Turns on web search.", secret: true },
  BRAVE_API_KEY: { label: "Brave Search API key", help: "Alternative web search. Only used when no Serper key is set.", secret: true },
  RESEND_API_KEY: { label: "Resend API key", help: "Sends digests by email (resend.com). Without it, digests are saved to the outbox folder.", secret: true },
  EMAIL_FROM: { label: "Email from address", help: 'Sender for digests, on a domain verified in Resend, e.g. Alerts &lt;alerts@yourdomain.com&gt;', secret: false },
};

function settingsPage(notice = "", isError = false) {
  const fields = SETTING_NAMES.map((name) => {
    const info = SETTING_INFO[name];
    const value = settings.get(name);
    const where = settings.savedInApp(name) ? "saved here" : value ? "from .env" : "";
    const current = !value ? "not set"
      : info.secret ? `${where}: ••••${esc(value.slice(-4))}` : `${where}: ${esc(value)}`;
    return `<div style="margin-bottom:14px">
      <label for="${name}">${info.label} <span class="muted">(${current})</span></label>
      <input id="${name}" name="${name}" type="${info.secret ? "password" : "text"}" autocomplete="off"
        placeholder="${value ? "Leave blank to keep the current value" : "Paste here"}">
      <div class="muted">${info.help}</div>
      ${settings.savedInApp(name) ? `<label class="check"><input type="checkbox" name="remove_${name}"> Remove saved value</label>` : ""}
    </div>`;
  }).join("");
  return page("Settings", `
    <div class="card"><h2>Settings</h2>
      ${notice ? `<p class="${isError ? "err" : "ok"}">${esc(notice)}</p>` : ""}
      <form method="post" action="/settings">${fields}<button>Save</button></form>
      <p class="muted">Saved values are stored only in this computer's database (data/alerts.db) and never shown in full again.</p>
    </div>
    <div class="card"><h3 style="margin-top:0">Sources</h3>${sourceList()}</div>`);
}

const sourceList = () => `<table>${sourceStatus().map((s) =>
  `<tr><td>${s.on ? "✅" : "⚪"} ${esc(s.name)}</td><td class="muted">${esc(s.how)}</td></tr>`).join("")}</table>`;

function homePage(error = "", form = {}) {
  const list = alerts.all().map((a) => `<tr>
      <td><a href="/alerts/${a.id}">${esc(a.name)}</a><div class="muted"><code>${esc(a.query)}</code></div></td>
      <td>${mentions.count(a.id)}</td><td class="muted">${esc(runsText(a))}</td>
      <td class="muted">${a.last_checked_at ? esc(a.last_checked_at) + " UTC" : "never"}</td></tr>`).join("");
  return page("Mention Alerts", `
    <div class="card"><h2>New alert</h2>
      ${error ? `<p class="err">${esc(error)}</p>` : ""}
      <form method="post" action="/alerts">
        <label>Name</label><input name="name" required value="${esc(form.name || "")}" placeholder="My brand">
        <label>Query: names separated by commas (cleartrip, clear trip), or words, "exact phrases", AND / OR / NOT, -exclude, (groups)</label>
        <input name="query" required value="${esc(form.query || "")}" placeholder='"acme corp" OR acmeco -jobs'>
        <label>Email digests to</label><input name="email" type="email" required value="${esc(form.email || "")}">
        <label>Runs</label>
        <select name="schedule">${scheduleOptions(form.schedule)}</select>
        <div class="muted">Manual: only when you click Check now. Automatic: runs once a day, week or month, searches that period, and emails what's new.</div>
        <p><button>Create alert and run first check</button></p>
      </form></div>
    <div class="card"><h2>Alerts</h2>
      ${list ? `<table><tr><th>Alert</th><th>Mentions</th><th>Runs</th><th>Last check</th></tr>${list}</table>` : `<p class="muted">No alerts yet.</p>`}
      <p class="muted">Automatic alerts run while this app is open. If it was closed when one was due, it runs on the next start and searches back far enough to cover the gap.</p></div>
    <div class="card"><h3 style="margin-top:0">Sources</h3>${sourceList()}
      <p class="muted">Add or change API keys on the <a href="/settings">Settings</a> page.</p></div>`);
}

function chart(alertId) {
  const counts = new Map(mentions.dailyCounts(alertId).map((r) => [r.day, r.n]));
  const days = [...Array(30)].map((_, i) => new Date(Date.now() - (29 - i) * 864e5).toISOString().slice(0, 10));
  const max = Math.max(1, ...counts.values());
  const W = 840, H = 140, bw = W / 30;
  const bars = days.map((d, i) => {
    const n = counts.get(d) || 0, h = (n / max) * (H - 30);
    return `<rect x="${i * bw + 2}" y="${H - 18 - h}" width="${bw - 4}" height="${h}" fill="#1a5fb4" rx="2"><title>${d}: ${n}</title></rect>`
      + (i % 5 === 0 ? `<text x="${i * bw + 2}" y="${H - 4}" font-size="10" fill="#777">${d.slice(5)}</text>` : "");
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Mentions found per day, last 30 days">
    <text x="0" y="10" font-size="10" fill="#777">max ${max}/day</text>${bars}</svg>`;
}

function alertPage(a, notice = "") {
  const rows = mentions.forAlert(a.id).map((m) => `<tr>
      <td><span class="pill ${m.priority}">${m.priority}</span></td>
      <td><a href="${esc(safeUrl(m.url))}" target="_blank" rel="noopener noreferrer">${esc(m.title || m.url)}</a>
        <div class="muted">${esc((m.snippet || "").slice(0, 200))}</div></td>
      <td>${esc(m.source)}</td><td class="muted">${esc((m.published_at || m.found_at).slice(0, 10))}</td></tr>`).join("");
  return page(a.name, `
    <div class="card"><h2>${esc(a.name)}</h2>
      <div class="muted"><code>${esc(a.query)}</code> · digests to ${esc(a.email)}</div>
      <div class="muted">Runs: ${esc(runsText(a))}</div>
      ${notice ? `<p>${esc(notice)}</p>` : ""}
      <div class="row" style="margin-top:12px;align-items:center">
        <form method="post" action="/alerts/${a.id}/check" class="row" style="align-items:center">
          <select name="window" style="width:auto" aria-label="How far back to search">
            <option value="auto">Since last check (${WINDOWS[windowFor(a)].label})</option>
            ${Object.entries(WINDOWS).map(([v, w]) => `<option value="${v}">${w.label[0].toUpperCase() + w.label.slice(1)}</option>`).join("")}
          </select>
          <button>Check now</button>
        </form>
        <form method="post" action="/alerts/${a.id}/digest"><button class="ghost">Send digest now</button></form>
        <form method="post" action="/alerts/${a.id}/delete" onsubmit="return confirm('Delete this alert and its mentions?')"><button class="ghost">Delete</button></form>
      </div>
      <form method="post" action="/alerts/${a.id}/schedule" class="row" style="margin-top:12px;align-items:center">
        <label for="schedule" style="margin:0">Runs</label>
        <select id="schedule" name="schedule" style="width:auto">${scheduleOptions(a.schedule)}</select>
        <button class="ghost">Save</button>
      </form></div>
    <div class="card"><h3 style="margin-top:0">Mentions per day</h3>${chart(a.id)}</div>
    <div class="card">${rows ? `<table><tr><th></th><th>Mention</th><th>Source</th><th>Date</th></tr>${rows}</table>` : `<p class="muted">No mentions yet.</p>`}</div>`);
}

async function readForm(req) {
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > 1e5) throw new Error("Body too large"); }
  return Object.fromEntries(new URLSearchParams(body));
}

const send = (res, status, html) => { res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); };
const redirect = (res, to) => { res.writeHead(303, { Location: to }); res.end(); };

createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const m = pathname.match(/^\/alerts\/(\d+)(?:\/(check|digest|delete|schedule))?$/);

    // Refuse form posts made by other websites open in the same browser.
    const origin = req.headers.origin;
    if (req.method === "POST" && origin && origin !== "null" && new URL(origin).host !== req.headers.host) {
      return send(res, 403, page("Forbidden", "<p>Cross-site request refused.</p>"));
    }

    if (req.method === "GET" && pathname === "/") return send(res, 200, homePage());

    if (req.method === "GET" && pathname === "/settings") return send(res, 200, settingsPage());
    if (req.method === "POST" && pathname === "/settings") {
      const form = await readForm(req);
      const changed = [];
      for (const name of SETTING_NAMES) {
        const value = (form[name] || "").trim();
        if (form[`remove_${name}`]) { settings.set(name, ""); changed.push(name); }
        else if (value) { settings.set(name, value); changed.push(name); }
      }
      if (!changed.length) return send(res, 200, settingsPage("Nothing changed."));
      // Check a new Serper key right away (uses one search credit).
      if (changed.includes("SERPER_API_KEY") && settings.get("SERPER_API_KEY")) {
        try { await testSerperKey(); }
        catch (e) { return send(res, 200, settingsPage(`Saved, but the Serper key didn't work: ${e.message}`, true)); }
        return send(res, 200, settingsPage("Saved. Serper key works: web search is on."));
      }
      return send(res, 200, settingsPage("Saved."));
    }

    if (req.method === "POST" && pathname === "/alerts") {
      const form = await readForm(req);
      form.name = (form.name || "").trim(); form.query = (form.query || "").trim(); form.email = (form.email || "").trim();
      if (!isValidSchedule(form.schedule)) form.schedule = "manual";
      try { parse(form.query); } catch (e) { return send(res, 400, homePage(`Query problem: ${e.message}`, form)); }
      if (!form.name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) return send(res, 400, homePage("Name and a valid email are required.", form));
      const id = alerts.create(form);
      await checkAlert(alerts.get(id));
      return redirect(res, `/alerts/${id}`);
    }

    const alert = m && alerts.get(Number(m[1]));
    if (m && !alert) return send(res, 404, page("Not found", "<p>Alert not found.</p>"));
    const back = (notice) => redirect(res, `/alerts/${alert.id}?notice=${encodeURIComponent(notice)}`);
    if (m && req.method === "GET" && !m[2]) return send(res, 200, alertPage(alert, searchParams.get("notice") || ""));
    if (m && req.method === "POST" && m[2] === "check") {
      const form = await readForm(req);
      const r = await checkAlert(alert, { window: form.window });
      return back(`Checked the ${WINDOWS[r.window].label}: ${r.added} new mentions.${r.errors.length ? ` Source errors: ${r.errors.join("; ")}` : ""}`);
    }
    if (m && req.method === "POST" && m[2] === "digest") {
      const n = await sendDigest(alert);
      return back(n ? `Digest sent with ${n} mentions.` : "Nothing new to send.");
    }
    if (m && req.method === "POST" && m[2] === "schedule") {
      const form = await readForm(req);
      if (!isValidSchedule(form.schedule)) return back("Unknown schedule.");
      alerts.setSchedule(alert.id, form.schedule);
      const updated = alerts.get(alert.id);
      return back(`Runs: ${runsText(updated)}.`);
    }
    if (m && req.method === "POST" && m[2] === "delete") { alerts.remove(alert.id); return redirect(res, "/"); }

    send(res, 404, page("Not found", "<p>Not found.</p>"));
  } catch (e) {
    console.error(e);
    send(res, 500, page("Error", `<p class="err">${esc(e.message)}</p>`));
  }
}).listen(PORT, () => console.log(`Mention Alerts on http://localhost:${PORT}`));

// Every 10 minutes, run automatic alerts that are due (manual alerts never run on their own).
// Also shortly after start, so runs missed while the app was closed catch up.
let running = false;
async function tick() {
  if (running) return;
  running = true;
  try { await runDueAlerts(); } catch (e) { console.error("[run]", e); } finally { running = false; }
}
setTimeout(tick, 10_000);
setInterval(tick, 10 * 60_000);
