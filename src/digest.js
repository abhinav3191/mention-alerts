import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { alerts, mentions, settings, ROOT } from "./db.js";

export const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Only http(s) links go into emails and pages.
export const safeUrl = (u) => (/^https?:\/\//i.test(u) ? u : "#");

const COLORS = { high: "#c0392b", medium: "#d68910", low: "#7f8c8d" };

export function renderDigest(alert, items) {
  const groups = ["high", "medium", "low"].map((p) => [p, items.filter((m) => m.priority === p)]).filter(([, l]) => l.length);
  const body = groups.map(([p, list]) => `
    <h3 style="color:${COLORS[p]};text-transform:uppercase;font-size:13px;margin:24px 0 8px">${p} priority (${list.length})</h3>
    ${list.map((m) => `
      <div style="margin:0 0 14px">
        <a href="${esc(safeUrl(m.url))}" style="font-weight:600;color:#1a5fb4">${esc(m.title || m.url)}</a>
        <div style="font-size:12px;color:#666">${esc(m.source)}${m.published_at ? " · " + esc(m.published_at.slice(0, 10)) : ""}</div>
        <div style="font-size:14px;color:#333">${esc((m.snippet || "").slice(0, 220))}</div>
      </div>`).join("")}`).join("");
  return `<!DOCTYPE html><html><body style="font-family:system-ui,sans-serif;max-width:640px;margin:auto;padding:16px">
    <h2 style="margin:0">${items.length} new mention${items.length === 1 ? "" : "s"}: ${esc(alert.name)}</h2>
    <div style="color:#666;font-size:13px">Query: <code>${esc(alert.query)}</code></div>${body}
  </body></html>`;
}

async function deliver(alert, subject, html, log) {
  if (settings.get("RESEND_API_KEY")) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${settings.get("RESEND_API_KEY")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: settings.get("EMAIL_FROM"), to: [alert.email], subject, html }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
    log(`[digest] emailed ${alert.email}: ${subject}`);
  } else {
    const dir = join(ROOT, "outbox");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `alert-${alert.id}-${new Date().toISOString().replace(/[:.]/g, "-")}.html`);
    writeFileSync(file, html);
    log(`[digest] no RESEND_API_KEY; wrote ${file}`);
  }
}

// Emails every mention not sent yet. Called after each automatic run and by "Send digest now".
export async function sendDigest(alert, { log = console.log } = {}) {
  const items = mentions.unsent(alert.id);
  if (!items.length) return 0;
  const subject = `${items.length} new mention${items.length === 1 ? "" : "s"} for "${alert.name}"`;
  await deliver(alert, subject, renderDigest(alert, items), log);
  mentions.markSent(items.map((m) => m.id));
  alerts.markDigested(alert.id);
  return items.length;
}
