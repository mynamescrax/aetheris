import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRecoveryCheck,
  deployInProgress,
  finishDowntimeWindow,
  httpCheck,
  snapshotWindow,
  wispSummary,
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

const app = { url: "https://app.test", ok: false, status: 502 };
const other = { url: "https://static.test", ok: true, status: 200 };
const mirror = { url: "https://mirror.test", ok: false, error: "TIMEOUT" };

async function fixture(t) {
  const appDir = mkdtempSync(join(tmpdir(), "aetheris-health-"));
  const health = { requests: 0, status: 200, ok: true };
  const server = createServer((req, res) => {
    if (req.url !== "/healthz") return res.writeHead(Number(req.url.slice(1))).end();
    health.requests++;
    if (health.stalled) return res.write('{"ok":');
    if (health.status === 302) return res.writeHead(302, { Location: "/503" }).end();
    res.writeHead(health.status).end(JSON.stringify({ ok: health.ok }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(appDir, { recursive: true, force: true });
  });
  const localBase = `http://127.0.0.1:${server.address().port}`;
  const recover = t.mock.fn();
  const check = createRecoveryCheck({
    appDir, appHost: "app.test", localBase, localTimeoutMs: 500, recoveryCooldownMs: 60_000,
  }, recover);
  return { appDir, localBase, check, recover, health };
}

test("monitor reports denials and mirror failures without restarting anything", async t => {
  const { localBase, check, recover, health } = await fixture(t);
  health.status = 503;
  for (const code of [401, 403, 404, 429, 451]) {
    const result = await httpCheck(`${localBase}/${code}`, 1500);
    assert.deepEqual(result, { ok: false, status: code });
    await check([{ ...app, ...result }, mirror]);
  }
  await check([mirror]);
  await check([mirror, { ...app, ok: true, status: 200 }]);
  await check([{ ...other, ok: false, status: 503 }, mirror]);
  assert.equal(health.requests, 0, "independent sites cannot authorize app recovery");
  for (const code of [302, 403, 429]) {
    health.status = code;
    await check([app, other]);
  }
  assert.equal(health.requests, 3);
  assert.equal(recover.mock.callCount(), 0);
});

test("monitor can recover the app alone and respects the deploy lock and cooldown", async t => {
  const { appDir, check, recover, health } = await fixture(t);
  await check([other, app]);
  assert.equal(recover.mock.callCount(), 0, "healthy local app, one outside error");
  health.status = 503;
  const lock = join(appDir, ".deploy-lock");
  mkdirSync(lock);
  await check([other, app]);
  assert.equal(recover.mock.callCount(), 0);
  rmSync(lock, { recursive: true });
  health.status = 200;
  health.ok = false;
  await check([other, app]);
  assert.equal(recover.mock.callCount(), 1, "the health payload explicitly reports failure");
  health.status = 503;
  await check([other, app]);
  assert.deepEqual(recover.mock.calls.map(c => c.arguments), [["app"]]);
});

test("monitor bounds a local health response that stalls after HTTP 200", { timeout: 3500 }, async t => {
  const { check, recover, health } = await fixture(t);
  health.stalled = true;
  await check([app, other]);
  assert.equal(health.requests, 1);
  assert.deepEqual(recover.mock.calls.map(c => c.arguments), [["app"]]);
});

test("monitor requires a persistent global outage and healthy Node before Caddy recovery", async t => {
  const { check, recover } = await fixture(t);
  await check([app, mirror]);
  await check([app, other]);
  await check([app, mirror]);
  assert.equal(recover.mock.callCount(), 0);
  await check([app, mirror]);
  assert.deepEqual(recover.mock.calls.map(c => c.arguments), [["caddy"]]);
});

test("Wisp reporting distinguishes partial and fallback service from configured wisp-js", () => {
  assert.match(wispSummary(), /unavailable/);
  const status = { wanted: "wispurr", engine: "wispurr", workers: [{ up: true }, { up: false }] };
  assert.match(wispSummary(status), /1\/2 workers up, degraded/);
  status.engine = "wisp-js";
  status.workers[0].up = false;
  assert.match(wispSummary(status), /wisp-js .*0\/2 workers up, degraded/);
  assert.equal(wispSummary({ ...status, wanted: "wisp-js" }), "wisp-js");
});
