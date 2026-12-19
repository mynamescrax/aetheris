import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deployInProgress,
  finishDowntimeWindow,
  snapshotWindow,
} from "../monitor.js";

test("outages spanning a report window do not double-count earlier downtime on recovery", () => {
  const entry = {
    down: true,
    since: 0,
    totalChecks: 15,
    upChecks: 0,
    windowDowntimeMs: 0,
    reportedOngoingMs: 0,
    lastError: "TIMEOUT",
  };
  // 15 minutes in: first report records 15m of downtime.
  const first = snapshotWindow(entry, 15 * 60_000);
  assert.equal(first.downtimeMs, 15 * 60_000);
  assert.equal(entry.reportedOngoingMs, 15 * 60_000);

  // Recovers at 20 minutes: total outage is 20m, only 5m belongs to the second window.
  const totalOutage = finishDowntimeWindow(entry, 20 * 60_000);
  entry.down = false;
  entry.since = null;
  assert.equal(totalOutage, 20 * 60_000);
  const second = snapshotWindow(entry, 30 * 60_000);
  assert.equal(second.downtimeMs, 5 * 60_000);
});

test("deployInProgress detects deploy.sh's lock directory", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aetheris-mon-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(deployInProgress(dir), false);
  mkdirSync(join(dir, ".deploy-lock"));
  assert.equal(deployInProgress(dir), true);
});
