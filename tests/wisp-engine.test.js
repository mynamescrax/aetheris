import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { createwispengine } from "../lib/wisp-engine.js";

// Minimal Wisp v1 client: CONNECT (0x01), DATA (0x02), CONTINUE (0x03),
// CLOSE (0x04). Stream ids and ports are little-endian.
function packet(type, stream, payload) {
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32LE(stream, 1);
  return Buffer.concat([head, payload]);
}

function connectpacket(stream, host, port) {
  const p = Buffer.alloc(3);
  p.writeUInt8(0x01, 0); // TCP
  p.writeUInt16LE(port, 1);
  return packet(0x01, stream, Buffer.concat([p, Buffer.from(host)]));
}

// Opens one stream to host:port; resolves with the bytes received or
// "closed:<reason>" if the server refused the stream.
function wispget(wsurl, host, port, request) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsurl);
    let got = Buffer.alloc(0);
    const timer = setTimeout(() => {
      ws.terminate();
      got.length ? resolve(got.toString("latin1")) : reject(new Error("timeout"));
    }, 15000);
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on("open", () => {
      ws.send(connectpacket(1, host, port));
      if (request) ws.send(packet(0x02, 1, Buffer.from(request)));
    });
    ws.on("message", (data) => {
      const buf = Buffer.from(data);
      const type = buf.readUInt8(0);
      const stream = buf.readUInt32LE(1);
      if (stream !== 1) return;
      if (type === 0x02) got = Buffer.concat([got, buf.subarray(5)]);
      if (type === 0x04) {
        clearTimeout(timer);
        ws.close();
        resolve(
          got.length ? got.toString("latin1") : "closed:" + buf.readUInt8(5),
        );
      }
    });
  });
}

async function withengine(engineName, fn) {
  const engine = createwispengine({
    engine: engineName,
    workers: 1,
    basePort: 4532,
    blockedDomains: ["pornhub.com"],
    blockedPorts: [25],
    dnsServers: ["1.1.1.3"],
    log: { log() {}, error() {} },
  });
  await engine.start();
  const server = createServer();
  server.on("upgrade", (req, socket, head) => engine.route(req, socket, head));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${server.address().port}/wisp/`;
  try {
    await fn(url, engine);
  } finally {
    await engine.stop();
    server.close();
  }
}

const online = process.env.WISP_NETWORK_TESTS === "1";
const GET = "GET / HTTP/1.0\r\nHost: example.com\r\n\r\n";

for (const name of ["wispurr", "wisp-js"]) {
  test(`${name}: refuses blocked destinations without internet access`, async t => {
    await withengine(name, async (url, engine) => {
      if (name === "wispurr" && engine.status().engine !== name && !online) {
        t.skip("native worker unavailable on this host");
        return;
      }
      assert.equal(engine.status().engine, name);
      assert.match(await wispget(url, "127.0.0.1", 22), /^closed:/);
      assert.match(await wispget(url, "198.51.100.1", 25), /^closed:/);
    });
  });
  test(`${name}: live public TCP smoke`, { skip: !online }, async () => {
    await withengine(name, async (url, engine) => {
      assert.equal(engine.status().engine, name);
      const ok = await wispget(url, "example.com", 80, GET);
      assert.match(ok, /^HTTP\/1\.[01] \d{3}/);
      assert.match(await wispget(url, "pornhub.com", 443), /^closed:/);
    });
  });
}

test("wispurr: a crashed worker falls back to wisp-js, then respawns", async t => {
  await withengine("wispurr", async (url, engine) => {
    const first = engine.status().workers[0];
    if (!first?.up && !online) {
      t.skip("native worker unavailable on this host");
      return;
    }
    assert.equal(first.up, true);
    process.kill(first.pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(engine.status().workers[0].up, false);
    // still served, by the in-process fallback
    assert.match(await wispget(url, "127.0.0.1", 22), /^closed:/);
    if (online) assert.match(await wispget(url, "example.com", 80, GET), /^HTTP\/1\.[01]/);
    assert.ok(engine.status().fallbacks >= 1);
    const deadline = Date.now() + 8000;
    while (!engine.status().workers[0].up && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100));
    const again = engine.status().workers[0];
    assert.equal(again.up, true);
    // Windows may immediately reuse the dead worker's PID. Verify routing
    // has actually switched back from the fallback instead of comparing PIDs.
    const fallbacks = engine.status().fallbacks;
    assert.match(await wispget(url, "127.0.0.1", 22), /^closed:/);
    if (online) assert.match(await wispget(url, "example.com", 80, GET), /^HTTP\/1\.[01]/);
    assert.equal(engine.status().fallbacks, fallbacks);
  });
});

async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out waiting for worker state");
    await delay(10);
  }
}

test("local Wisp health: exclude a stalled worker, fall back, restore and drain", async t => {
  const workers = [];
  const routes = [];
  class Worker {
    async start() {
      this.id = workers.push(this) - 1;
      this.server = createServer((req, res) => {
        assert.equal(req.url, "/health");
        if (this.stalled) {
          this.pending = res;
          res.write("partial"); // the deadline must cover a stalled body too
          return;
        }
        res.writeHead(this.status || 200).end();
      });
      this.server.listen(0, "127.0.0.1");
      await once(this.server, "listening");
      this.ports = [this.server.address().port];
      this.processes = [{ process: new EventEmitter() }];
      this.isRunning = true;
    }
    route() { routes.push(this.id); }
    async stop(timeoutMs) {
      this.stopTimeout = timeoutMs;
      this.isRunning = false;
      this.processes[0].process.emit("close", 0);
    }
  }
  const engine = createwispengine({
    engine: "wispurr", workers: 2, workerClass: Worker,
    healthIntervalMs: 40, healthTimeoutMs: 250, log: { log() {}, error() {} },
  });
  const app = createServer().on("upgrade", engine.route);
  t.after(async () => {
    await engine.stop();
    app.close();
    for (const w of workers) {
      w.server.closeAllConnections();
      w.server.close();
    }
  });
  await engine.start();
  const [first, second] = workers;
  const aborted = new PassThrough();
  engine.route({}, aborted);
  aborted.emit("error", new Error("read ECONNRESET"));
  assert.equal(aborted.destroyed, true);
  const late = new PassThrough();
  late.pipe(aborted);
  assert.equal(late.destroyed, true, "late worker response was released");
  engine.route({}, aborted);
  assert.deepEqual(routes, [0]);

  second.stalled = true;
  await until(() => engine.status().workers[1].misses === 1);
  assert.equal(engine.status().workers[1].up, true, "one slow check is tolerated");
  await until(() => !engine.status().workers[1].up);
  assert.equal(engine.status().degraded, true);
  assert.equal(engine.status().engine, "wispurr");
  engine.route({}, new PassThrough());
  engine.route({}, new PassThrough());
  assert.deepEqual(routes, [0, 0, 0]);

  first.status = 503;
  await until(() => engine.status().engine === "wisp-js");
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const ws = new WebSocket(`ws://127.0.0.1:${app.address().port}/rt/`);
  await once(ws, "open");
  assert.equal(engine.status().fallbacks, 1);
  second.stalled = false;
  first.status = 200;
  await until(() => !engine.status().degraded);
  assert.equal(workers.length, 2, "both recovered without a respawn");
  const live = new PassThrough();
  engine.route({}, live);
  assert.equal(routes.at(-1), 1);

  first.stalled = true;
  await until(() => first.pending);
  const closed = once(ws, "close");
  await engine.stop();
  await closed;
  first.pending.end();
  await delay(100);
  assert.ok(workers.every(w => w.stopTimeout === 2000));
  assert.equal(live.destroyed, true);
  assert.equal(engine.status().engine, "stopped");
  assert.ok(engine.status().workers.every(w => !w.up));
  assert.ok(first.pending.destroyed);
});

test("local Wisp shutdown stops a worker that finishes starting late", async () => {
  let finish;
  let stops = 0;
  class Worker {
    async start() {
      await new Promise(resolve => { finish = resolve; });
      this.isRunning = true;
    }
    async stop() { stops++; this.isRunning = false; }
  }
  const engine = createwispengine({ engine: "wispurr", workers: 1, workerClass: Worker });
  const starting = engine.start();
  await engine.stop();
  finish();
  await starting;
  const socket = new PassThrough();
  engine.route({}, socket);
  assert.equal(socket.destroyed, true);
  assert.equal(stops, 1);
  assert.equal(engine.status().engine, "stopped");
  assert.equal(engine.status().fallbacks, 0);
});
