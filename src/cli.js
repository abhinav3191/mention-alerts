import { runDueAlerts } from "./checker.js";
import { sendDigest } from "./digest.js";
import { alerts } from "./db.js";

// npm run check          → run automatic alerts that are due, email what's new (for Task Scheduler / cron)
// npm run check -- --all → run every alert now, manual ones included
// npm run digest         → email every unsent mention now
const cmd = process.argv[2];
if (cmd === "check") {
  const ran = await runDueAlerts({ all: process.argv.includes("--all") });
  console.log(`[cli] ran ${ran} alert${ran === 1 ? "" : "s"}`);
} else if (cmd === "digest") {
  for (const a of alerts.all()) await sendDigest(a);
} else {
  console.log("Usage: node src/cli.js check [--all] | digest");
  process.exitCode = 1;
}
