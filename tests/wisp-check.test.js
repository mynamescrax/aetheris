import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { checkWisp, wispprobe } from "../scripts/wisp-check.js";

// The fixture answers the Wisp client itself. It never opens a TCP stream.
async function fixture(t, status, reply) {
  const server = createServer((req, res) => {
    assert.equal(req.url, "/wisp-status");
    status(res);
  });
  const relay = new WebSocketServer({ server, path: "/rt/" });
  relay.on("connection", (ws) => {
    ws.on("message", (data) => {
      if (data[0] === 2) reply(ws);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const ws of relay.clients) ws.terminate();
    relay.close();
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const target = { host: "fixture.invalid", port: 80, timeoutMs: 1500 };
const splitReply = ws => {
  for (const part of ["HT", "TP/1.1 ", "200 OK\r\n"]) {
    ws.send(Buffer.concat([Buffer.from([2, 1, 0, 0, 0]), Buffer.from(part)]));
  }
};

test("Wisp check accepts a split status and reports the configured engine", async t => {
  const status = { wanted: "wispurr", engine: "wispurr", workers: [{ up: true }, { up: true }] };
  const base = await fixture(t, res => res.end(JSON.stringify(status)), splitReply);
  const log = { log: t.mock.fn(), error: t.mock.fn() };
  assert.equal(await checkWisp(base, { ...target, log }), 0);
  assert.match(log.log.mock.calls[0].arguments[0], /2\/2 workers/);
  Object.assign(status, { wanted: "wisp-js", engine: "wisp-js", workers: [] });
  assert.equal(await checkWisp(base, { ...target, log }), 0);
  assert.equal(log.error.mock.callCount(), 0);
  status.wanted = "wispurr";
  assert.equal(await checkWisp(base, { ...target, startupMs: 400, log }), 2);
  assert.match(log.error.mock.calls[0].arguments[0], /FALLBACK/);
});

test("Wisp check bounds a stalled status retry and warns about partial capacity", { timeout: 4500 }, async t => {
  let polls = 0;
  const base = await fixture(t, res => {
    if (++polls === 1) {
      res.end(JSON.stringify({ wanted: "wispurr", engine: "wispurr", workers: [{ up: true }, { up: false }] }));
    } else res.write("{");
  }, splitReply);
  const log = { log: t.mock.fn(), error: t.mock.fn() };
  assert.equal(await checkWisp(base, { ...target, startupMs: 1200, log }), 2);
  assert.equal(polls, 2);
  assert.match(log.error.mock.calls[0].arguments[0], /1\/2 wispurr/);
});

test("Wisp check distinguishes an unavailable status route from a broken stream", async t => {
  let working = true;
  const base = await fixture(t, res => res.writeHead(503).end(), ws => {
    if (working) splitReply(ws);
    else ws.close();
  });
  const options = { ...target, startupMs: 150, log: { log: t.mock.fn(), error: t.mock.fn() } };
  assert.equal(await checkWisp(base, options), 2);
  assert.match(options.log.error.mock.calls[0].arguments[0], /unverified/);
  working = false;
  assert.equal(await checkWisp(base, options), 1);
});

test("Wisp check rejects an early disconnect, a short packet and a stalled stream", async t => {
  let mode = "close";
  const base = await fixture(t, () => assert.fail("unexpected status request"), ws => {
    if (mode === "close") ws.close();
    if (mode === "short") ws.send(Buffer.from([2]));
  });
  await assert.rejects(wispprobe(base, target), /WebSocket closed/);
  mode = "short";
  await assert.rejects(wispprobe(base, target), /truncated Wisp/);
  mode = "stalled";
  await assert.rejects(wispprobe(base, { ...target, timeoutMs: 100 }), /no reply/);
});
