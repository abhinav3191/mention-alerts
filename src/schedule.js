// When alerts run, and how far back each run searches.
//
// schedule: "manual"  → only when you click Check now
//           "daily" | "weekly" | "monthly" → automatically, once per period
// window:   "day" | "week" | "month" → how far back the sources are searched

export const SCHEDULES = {
  manual: { label: "Manual", days: null },
  daily: { label: "Automatic, daily", days: 1 },
  weekly: { label: "Automatic, weekly", days: 7 },
  monthly: { label: "Automatic, monthly", days: 30 },
};

export const WINDOWS = {
  day: { label: "past day", days: 1 },
  week: { label: "past week", days: 7 },
  month: { label: "past month", days: 31 },
};

const DAY = 864e5;
const parseDb = (s) => (s ? new Date(s.replace(" ", "T") + "Z").getTime() : null);

export function isValidSchedule(s) { return Object.hasOwn(SCHEDULES, s); }
export function isValidWindow(w) { return Object.hasOwn(WINDOWS, w); }

// Smallest window that covers `days`.
function windowCovering(days) {
  if (days <= 1.5) return "day";
  if (days <= 8) return "week";
  return "month";
}

// How far back a run should search. `requested` is "auto" or a window name.
//  - auto + automatic alert: its period, widened if runs were missed (computer off).
//  - auto + manual alert: back to the last check (a week on the first run).
// Never more than a month: that's the widest the sources support.
export function windowFor(alert, requested = "auto", now = Date.now()) {
  if (isValidWindow(requested)) return requested;
  const last = parseDb(alert.last_checked_at);
  const sinceLast = last ? (now - last) / DAY : null;
  const period = SCHEDULES[alert.schedule]?.days;
  if (period) return windowCovering(Math.max(period, sinceLast ?? period));
  return sinceLast === null ? "week" : windowCovering(sinceLast);
}

export function nextRunAt(alert) {
  const period = SCHEDULES[alert.schedule]?.days;
  if (!period) return null;
  const last = parseDb(alert.last_checked_at);
  return last ? last + period * DAY : Date.now();
}

// Due a few minutes early so a run doesn't slip a whole tick each period.
export function isDue(alert, now = Date.now()) {
  const next = nextRunAt(alert);
  return next !== null && next - 5 * 60e3 <= now;
}

export function scheduleLabel(alert) {
  return SCHEDULES[alert.schedule]?.label ?? "Manual";
}
