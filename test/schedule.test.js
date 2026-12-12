import { test } from "node:test";
import assert from "node:assert/strict";
import { windowFor, isDue, nextRunAt } from "../src/schedule.js";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (days) => new Date(NOW - days * 864e5).toISOString().slice(0, 19).replace("T", " "); // DB format

test("manual alerts never run on their own", () => {
  assert.equal(isDue({ schedule: "manual", last_checked_at: ago(400) }, NOW), false);
  assert.equal(nextRunAt({ schedule: "manual" }), null);
});

test("automatic alerts are due once per period", () => {
  assert.equal(isDue({ schedule: "daily", last_checked_at: ago(0.5) }, NOW), false);
  assert.equal(isDue({ schedule: "daily", last_checked_at: ago(1) }, NOW), true);
  assert.equal(isDue({ schedule: "weekly", last_checked_at: ago(6) }, NOW), false);
  assert.equal(isDue({ schedule: "weekly", last_checked_at: ago(7) }, NOW), true);
  assert.equal(isDue({ schedule: "monthly", last_checked_at: ago(29) }, NOW), false);
  assert.equal(isDue({ schedule: "monthly", last_checked_at: ago(30) }, NOW), true);
  assert.equal(isDue({ schedule: "weekly", last_checked_at: null }, NOW), true); // never checked
});

test("automatic runs search their own period, widened after missed runs", () => {
  assert.equal(windowFor({ schedule: "daily", last_checked_at: ago(1) }, "auto", NOW), "day");
  assert.equal(windowFor({ schedule: "weekly", last_checked_at: ago(7) }, "auto", NOW), "week");
  assert.equal(windowFor({ schedule: "monthly", last_checked_at: ago(30) }, "auto", NOW), "month");
  // Daily alert, computer was off for 5 days → search the past week, not just a day.
  assert.equal(windowFor({ schedule: "daily", last_checked_at: ago(5) }, "auto", NOW), "week");
});

test("manual runs search back to the last check, or what you pick", () => {
  assert.equal(windowFor({ schedule: "manual", last_checked_at: null }, "auto", NOW), "week");
  assert.equal(windowFor({ schedule: "manual", last_checked_at: ago(1) }, "auto", NOW), "day");
  assert.equal(windowFor({ schedule: "manual", last_checked_at: ago(6) }, "auto", NOW), "week");
  assert.equal(windowFor({ schedule: "manual", last_checked_at: ago(20) }, "auto", NOW), "month");
  assert.equal(windowFor({ schedule: "manual", last_checked_at: ago(200) }, "auto", NOW), "month"); // capped
  assert.equal(windowFor({ schedule: "manual", last_checked_at: ago(1) }, "month", NOW), "month");
  assert.equal(windowFor({ schedule: "weekly", last_checked_at: ago(7) }, "bogus", NOW), "week");
});
