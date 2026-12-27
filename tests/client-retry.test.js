import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const start = Date.UTC(2026, 0, 1);

function client(script, fetch) {
  const timers = new Map();
  const nodes = new Map();
  let now = start;
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", style: {}, classList: { add() {}, toggle() {} },
      addEventListener(type, fn) { this[type] = fn; },
      querySelector(selector) { return element(id + selector); },
      appendChild(child) { child.parentNode = this; },
      removeChild(child) { child.parentNode = null; },
      remove() {}, setAttribute() {},
    });
    return nodes.get(id);
  }
  const context = {
    document: { getElementById: element, createElement: () => element(nodes.size), addEventListener() {} },
    Aetheris: { getToken: () => "fixture" }, authtoken: "fixture",
    addEventListener(type, fn) { this[type] = fn; },
    AbortController, fetch,
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) { timers.set(fn, now + ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  context.window = context;
  vm.runInNewContext(readFileSync(new URL(`../public/js/${script}.js`, import.meta.url), "utf8"), context);
  async function advance(ms) {
    now += ms;
    for (const [fn, due] of timers) {
      if (now < due) continue;
      timers.delete(fn);
      fn();
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  return { context, element, advance, timers };
}

function stalledBody(signal) {
  return {
    ok: true, status: 200,
    json: () => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  };
}

test("AI retries model lookup after Retry-After and never replays a prompt", async () => {
  let gets = 0, posts = 0;
  const { element, advance, timers } = client("ai", async path => {
    if (path === "/api/ai/models") {
      if (++gets === 1) return new Response("busy", { status: 429, headers: { "Retry-After": "3" } });
      return Response.json({ ok: true, data: [{ id: "fixture" }], default_model: "fixture" });
    }
    if (++posts === 1) return Response.json({ error: "busy" }, {
      status: 429, headers: { "Retry-After": new Date(start + 8000).toUTCString() },
    });
    return Response.json({ choices: [{ message: { content: "reply" } }] });
  });
  await advance(0);
  const trigger = element("ai-model-trigger"), input = element("ai-inp"), send = element("ai-send");
  assert.match(trigger.querySelector("strong").textContent, /Retry/);
  input.value = "draft";
  input.input();
  await trigger.click();
  await send.click();
  await advance(2999);
  assert.equal(gets, 1);
  await advance(1);
  assert.equal(gets, 2);
  assert.equal(trigger.querySelector("strong").textContent, "fixture");
  assert.equal(input.value, "draft");
  assert.equal(posts, 0);
  await send.click();
  await send.click();
  assert.match(element("ai-err").textContent, /5s/);
  await advance(5000);
  assert.equal(posts, 1);
  assert.equal(input.value, "draft");
  await send.click();
  assert.equal(posts, 2);
  assert.equal(input.value, "");
  assert.equal(timers.size, 0);
});

test("AI keeps manual retry after invalid models, limits automatic retries and cancels on pagehide", async () => {
  let requests = 0;
  const { context, element, advance, timers } = client("ai", async () => {
    if (++requests === 1) return Response.json({ ok: true, data: [null, {}] });
    return Response.json({ error: "Unavailable" }, { status: 503 });
  });
  await advance(0);
  assert.match(element("ai-err").textContent, /No AI models/);
  await element("ai-model-trigger").click();
  await advance(2000);
  assert.equal(requests, 3);
  assert.equal(timers.size, 0);
  await element("ai-model-trigger").click();
  assert.equal(timers.size, 1);
  context.pagehide();
  assert.equal(timers.size, 0);
});

test("model body timeout and page exit both cancel the request and release its timer", async () => {
  const signals = [];
  const { context, element, advance, timers } = client("ai", async (_, { signal }) => {
    signals.push(signal);
    return stalledBody(signal);
  });
  await advance(0);
  await advance(20000);
  assert.ok(signals[0].aborted);
  assert.equal(timers.size, 0);
  assert.match(element("ai-err").textContent, /timed out/);
  const trigger = element("ai-model-trigger");
  assert.equal(trigger.disabled, false);
  const retry = trigger.click();
  await advance(0);
  context.pagehide();
  assert.ok(signals[1].aborted);
  await retry;
  assert.equal(timers.size, 0);
});

test("restoring the AI page resumes an interrupted model lookup once", async () => {
  let calls = 0;
  const { context, advance, timers } = client("ai", async (path, { signal }) => {
    assert.equal(path, "/api/ai/models");
    if (++calls === 1) return stalledBody(signal);
    return Response.json({ ok: true, data: [{ id: "fixture" }] });
  });
  await advance(0);
  context.pagehide();
  await advance(0);
  assert.equal(timers.size, 0);
  context.pageshow({ persisted: true });
  await advance(0);
  assert.equal(calls, 2);
  assert.equal(timers.size, 0);
});

test("direct message retries reuse the ID until the send succeeds", async () => {
  const ids = [];
  const { context, element } = client("dm-ui", async (_, options) => {
    ids.push(JSON.parse(options.body).clientId);
    if (ids.length === 1) throw new Error("response lost");
    return Response.json({ ok: true });
  });
  const input = element("input");
  Object.assign(context, { activeconvo: "friend", crypto: globalThis.crypto, dmel: () => input,
    alert() {}, loadmsgs() {}, loadinbox() {} });
  input.value = "hello";
  await context.senddm();
  assert.equal(input.value, "hello");
  await context.senddm();
  input.value = "hello";
  await context.senddm();
  assert.ok(ids[0]);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

test("empty polls retry failed read receipts until acknowledged", async () => {
  const receipts = [];
  const { context } = client("dm-ui", async (_, options) => {
    if (!options.body) return Response.json([]);
    receipts.push(JSON.parse(options.body).through);
    return new Response(null, { status: receipts.length === 1 ? 503 : 200 });
  });
  Object.assign(context, { activeconvo: "friend", dmui: {}, lastmsgtime: 123, pendingRead: 123 });
  for (let i = 0; i < 3; i++) await context.loadmsgs();
  assert.deepEqual(receipts, [123, 123]);
});

for (const key of ["friend", "g:Abcdefgh1234"]) {
  test(`a stalled ${key} body releases the message poll and leaves the cursor intact`, async () => {
    const calls = [];
    const { context, timers, advance } = client("dm-ui", async (path, { signal }) => {
      calls.push({ path, signal });
      if (calls.length > 1) return Response.json([]);
      return stalledBody(signal);
    });
    context.activeconvo = key;
    context.dmui = {};
    context.lastmsgtime = 123;
    const loading = context.loadmsgs();
    await advance(0);
    await context.loadmsgs();
    assert.equal(calls.length, 1);
    await advance(10000);
    assert.ok(calls[0].signal.aborted);
    await loading;
    await context.loadmsgs();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, calls[0].path);
    assert.match(calls[1].path, /\?after=123$/);
    assert.equal(timers.size, 0);
  });
}
