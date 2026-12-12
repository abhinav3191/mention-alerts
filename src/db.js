import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Relative paths resolve from the project folder, wherever the process was started.
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const raw = process.env.DB_PATH || "./data/alerts.db";
const path = raw === ":memory:" ? raw : resolve(ROOT, raw);
if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

export const db = new DatabaseSync(path);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS alerts (
    id             INTEGER PRIMARY KEY,
    name           TEXT NOT NULL,
    query          TEXT NOT NULL,
    email          TEXT NOT NULL,
    frequency      TEXT NOT NULL DEFAULT 'daily',   -- hourly | daily | weekly
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    last_checked_at TEXT,
    last_digest_at TEXT
  );
  CREATE TABLE IF NOT EXISTS mentions (
    id           INTEGER PRIMARY KEY,
    alert_id     INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    source       TEXT NOT NULL,
    url          TEXT NOT NULL,
    title        TEXT,
    snippet      TEXT,
    published_at TEXT,
    score        REAL NOT NULL DEFAULT 0,
    priority     TEXT NOT NULL DEFAULT 'low',       -- high | medium | low
    found_at     TEXT NOT NULL DEFAULT (datetime('now')),
    emailed_at   TEXT,
    UNIQUE (alert_id, url)
  );
  CREATE INDEX IF NOT EXISTS mentions_alert_found ON mentions(alert_id, found_at);
  CREATE TABLE IF NOT EXISTS settings (
    name  TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
db.exec("PRAGMA foreign_keys = ON");

// Migration: per-alert run schedule (manual | daily | weekly | monthly).
// Alerts created before this start as manual. `frequency` is no longer used.
if (!db.prepare("PRAGMA table_info(alerts)").all().some((c) => c.name === "schedule")) {
  db.exec("ALTER TABLE alerts ADD COLUMN schedule TEXT NOT NULL DEFAULT 'manual'");
}

// API keys and email settings, editable on the Settings page.
// A value saved there wins; otherwise the same-named environment variable (.env) is used.
export const SETTING_NAMES = ["SERPER_API_KEY", "BRAVE_API_KEY", "RESEND_API_KEY", "EMAIL_FROM"];

export const settings = {
  get: (name) => db.prepare("SELECT value FROM settings WHERE name = ?").get(name)?.value || process.env[name] || "",
  savedInApp: (name) => Boolean(db.prepare("SELECT 1 FROM settings WHERE name = ?").get(name)),
  set: (name, value) => {
    if (!SETTING_NAMES.includes(name)) throw new Error(`Unknown setting ${name}`);
    if (value) db.prepare("INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(name, value);
    else db.prepare("DELETE FROM settings WHERE name = ?").run(name);
  },
};

export const alerts = {
  all: () => db.prepare("SELECT * FROM alerts ORDER BY id DESC").all(),
  get: (id) => db.prepare("SELECT * FROM alerts WHERE id = ?").get(id),
  create: ({ name, query, email, schedule }) =>
    db.prepare("INSERT INTO alerts (name, query, email, schedule) VALUES (?, ?, ?, ?)")
      .run(name, query, email, schedule).lastInsertRowid,
  setSchedule: (id, schedule) => db.prepare("UPDATE alerts SET schedule = ? WHERE id = ?").run(schedule, id),
  remove: (id) => db.prepare("DELETE FROM alerts WHERE id = ?").run(id),
  markChecked: (id) => db.prepare("UPDATE alerts SET last_checked_at = datetime('now') WHERE id = ?").run(id),
  markDigested: (id) => db.prepare("UPDATE alerts SET last_digest_at = datetime('now') WHERE id = ?").run(id),
};

export const mentions = {
  // Returns true if the mention was new.
  insert: (m) =>
    db.prepare(`INSERT OR IGNORE INTO mentions
      (alert_id, source, url, title, snippet, published_at, score, priority)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.alertId, m.source, m.url, m.title, m.snippet, m.publishedAt, m.score, m.priority).changes > 0,
  forAlert: (alertId, limit = 200) =>
    // Newest day first; within a day, high → medium → low.
    db.prepare(`SELECT * FROM mentions WHERE alert_id = ?
      ORDER BY date(COALESCE(published_at, found_at)) DESC,
               CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, score DESC
      LIMIT ?`).all(alertId, limit),
  unsent: (alertId) =>
    db.prepare("SELECT * FROM mentions WHERE alert_id = ? AND emailed_at IS NULL ORDER BY score DESC").all(alertId),
  markSent: (ids) => {
    const stmt = db.prepare("UPDATE mentions SET emailed_at = datetime('now') WHERE id = ?");
    for (const id of ids) stmt.run(id);
  },
  dailyCounts: (alertId, days = 30) =>
    // Chart by publish date when known, so the first check already shows history.
    db.prepare(`SELECT date(COALESCE(published_at, found_at)) AS day, COUNT(*) AS n FROM mentions
      WHERE alert_id = ? AND date(COALESCE(published_at, found_at)) >= date('now', ?) GROUP BY day ORDER BY day`)
      .all(alertId, `-${days} days`),
  count: (alertId) => db.prepare("SELECT COUNT(*) AS n FROM mentions WHERE alert_id = ?").get(alertId).n,
};
