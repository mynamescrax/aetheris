import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createRelayLimiter } from "../lib/relay-limiter.js";
import { createBunnyForwarder, rawClientIp } from "../lib/client-ip.js";

function connection() {
  return { request: new EventEmitter(), response: new EventEmitter() };
}

test("relay slots survive handler return and release only once when the response ends", async () => {
  const enter = createRelayLimiter({ maxConcurrent: 1, maxQueued: 0 });
  const first = connection();
  const signal = await enter(first.request, first.response, "a");
  const blocked = connection();
  await assert.rejects(enter(blocked.request, blocked.response, "b"), {
    code: "WORK_BUSY",
  });
  assert.equal(signal.aborted, false);
  first.response.emit("finish");
  first.response.emit("close");
  assert.equal(signal.aborted, true);
  await nextTurn();
  for (const name of ["finish", "close", "error"])
    assert.equal(first.response.listenerCount(name), 0);
  const next = connection();
  await enter(next.request, next.response, "b");
  next.response.emit("close");
});

test("disconnected queued relay requests never gain admission", async () => {
  const enter = createRelayLimiter({ maxConcurrent: 1, maxQueued: 1 });
  const first = connection();
  await enter(first.request, first.response, "a");
  const second = connection();
  const pending = enter(second.request, second.response, "b");
  second.request.emit("aborted");
  await assert.rejects(pending, { name: "AbortError" });
  const replacement = connection();
  const admitted = enter(replacement.request, replacement.response, "c");
  first.response.emit("close");
  await admitted;
  replacement.response.emit("close");
});

test("raw relay IPs trust only the local proxy's validated forwarded headers", () => {
  const ip = (peer, forwarded, cf) =>
    rawClientIp({
      socket: { remoteAddress: peer },
      headers: {
        ...(forwarded !== undefined ? { "x-forwarded-for": forwarded } : {}),
        ...(cf !== undefined ? { "cf-connecting-ip": cf } : {}),
      },
    });
  assert.equal(ip("203.0.113.8", "192.0.2.1"), "203.0.113.8");
  assert.equal(ip("203.0.113.8", "192.0.2.1", "198.51.100.9"), "203.0.113.8");
  assert.equal(ip("::ffff:203.0.113.8", "192.0.2.1"), "203.0.113.8");
  assert.equal(ip("127.0.0.1", "spoofed, 192.0.2.1"), "192.0.2.1");
  assert.equal(ip("127.0.0.1", "172.71.0.1", "198.51.100.9"), "198.51.100.9");
  assert.equal(ip("127.0.0.1", "172.71.0.1", "not-an-ip"), "172.71.0.1");
  assert.equal(ip("::1", "192.0.2.1, ::ffff:192.0.2.2"), "192.0.2.2");
  assert.equal(ip("127.0.0.1", "not-an-ip"), "127.0.0.1");
});

test("mirror visitor IPs require the local proxy and a current verified edge list", async () => {
  let now = 0, calls = 0;
  const forward = createBunnyForwarder(async url => {
    calls++;
    return Response.json([url.endsWith("/ipv6") ? "2001:db8::1" : "192.0.2.1"]);
  }, () => now);
  const ip = (peer, visitor, host = "even-vista.b-cdn.net", remoteAddress = "127.0.0.1") => {
    const req = {
      socket: { remoteAddress },
      headers: {
        host: "144.91.64.65", "x-aetheris-delivery": "bunny", "cdn-host": host,
        "x-real-ip": visitor, "x-forwarded-for": peer, "cf-connecting-ip": "198.51.100.200",
      },
    };
    forward(req);
    return rawClientIp(req);
  };
  assert.equal(ip("192.0.2.1", "203.0.113.1"), "192.0.2.1");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ip("192.0.2.1", "203.0.113.1"), "203.0.113.1");
  assert.equal(ip("::ffff:192.0.2.1", "203.0.113.2"), "203.0.113.2");
  assert.equal(ip("2001:db8::1", "2001:db8::2"), "2001:db8::2");
  // Any pull zone behind a verified Bunny edge gets real visitor IP attribution.
  assert.equal(ip("192.0.2.1", "203.0.113.3", "fresh-byod.b-cdn.net"), "203.0.113.3");
  assert.equal(ip("192.0.2.2", "203.0.113.1"), "192.0.2.2");
  assert.equal(ip("192.0.2.1", "invalid"), "192.0.2.1");
  assert.equal(ip("192.0.2.1", "203.0.113.1", undefined, "203.0.113.5"), "203.0.113.5");
  assert.equal(calls, 2);
  now += 24 * 3600_000;
  assert.equal(ip("192.0.2.1", "203.0.113.1"), "192.0.2.1");
});
