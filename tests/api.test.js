import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { createServer, get as httpGet } from "node:http";
import { WebSocket } from "ws";
import vm from "node:vm";

const root = fileURLToPath(new URL("../", import.meta.url));
let child, base, runtime, provider, alice, bob, legacyToken;
let logs = "";
let metadataRequests = 0;
let modelFailure;
const heldChats = [];
const device = () => randomBytes(32).toString("hex");
const headers = (token) => ({
  "Content-Type": "application/json",
  ...(token ? { Authorization: "Bearer " + token } : {}),
});
async function api(path, options = {}) {
  const res = await fetch(base + path, options);
  return { status: res.status, headers: res.headers, data: await res.json() };
}
async function register(name, id = device(), ip) {
  const result = await api("/api/accounts/register", {
    method: "POST",
    headers: { ...headers(), ...(ip ? { "X-Forwarded-For": ip } : {}) },
    body: JSON.stringify({
      username: name,
      password: "local-test-password",
      deviceId: id,
    }),
  });
  return { ...result, deviceId: id };
}

before(async () => {
  runtime = mkdtempSync(join(tmpdir(), "aetheris-test-"));
  provider = createServer((req, res) => {
    if (req.url.startsWith("/3/trending/all/week")) {
      metadataRequests++;
      res.setHeader("content-type", "application/json");
      return setTimeout(() => res.end(JSON.stringify({
        results: Array.from({ length: 100 }, (_, id) => ({ id, title: "A fixture movie" })),
      })), 25);
    }
    if (req.url === "/v1/models") {
      if (modelFailure) return modelFailure(res);
      res.setHeader("content-type", "application/json");
      return res.end(
        JSON.stringify({ data: [{ id: "fixture-custom" }, { id: "gpt-6-luna" }, { id: "ask-gpt-6-luna" }, { id: "test-image" }] }),
      );
    }
    if (req.url.startsWith("/3/search/test")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ seen: req.url }));
    }
    if (req.url.startsWith("/3/search/badkey")) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ status_message: "Invalid API key" }));
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      // Prompt "upstream-NNN" makes the fixture fail with that status.
      const fault = /"content":"upstream-(\d+)"/.exec(body);
      if (fault) {
        res.writeHead(Number(fault[1]), { "content-type": "application/json" });
        return res.end(
          JSON.stringify({ error: { message: "Invalid API key" } }),
        );
      }
      if (req.url === "/v1/chat/completions") {
        if (body.includes("hold-chat-fixture")) {
          heldChats.push(res);
          if (heldChats.length === 3) provider.emit("chatSlotsFull");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[{"delta":{"content":"Local stream works"}}]}\n\ndata: [DONE]\n\n',
        );
      } else {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            data: [{ b64_json: "dGVzdA==", mime_type: "image/png" }],
          }),
        );
      }
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));

  // A user file as written before commit 0b6c23ea: the session is keyed by
  // the raw 48-char token. Startup migration must re-key it to sha256(token).
  legacyToken = randomBytes(36).toString("base64url");
  mkdirSync(join(runtime, "database"), { recursive: true });
  writeFileSync(
    join(runtime, "database", "legacyuser.json"),
    JSON.stringify({
      username: "LegacyUser",
      passwordHash: "scrypt:" + "0".repeat(32) + ":" + "0".repeat(128),
      ip: "127.0.0.1",
      createdAt: Date.now(),
      sessions: { [legacyToken]: { ip: "127.0.0.1", createdAt: Date.now() } },
      dms: { interrupted: [] },
      lastRead: { interrupted: 1 },
    }),
  );

  writeFileSync(join(runtime, "database", "interrupted.json"), JSON.stringify({
    username: "Interrupted",
    deletionPending: true,
    dms: { legacyuser: [] },
  }));

  child = spawn(process.execPath, [join(root, "index.js")], {
    cwd: runtime,
    env: {
      ...process.env,
      PORT: "0",
      HOST: "127.0.0.1",
      MAX_SSE_PER_IP: "3",
      // SIGTERM is a hard kill on Windows, which would orphan wispurr
      // workers; wispurr has its own tests in wisp-engine.test.js.
      WISP_ENGINE: "wisp-js",
      REPORT_WEBHOOK_URL: "",
      STATS_WEBHOOK_URL: "",
      CRAX_GPT_KEY: "local-test-only",
      AI_REQUIRE_LOGIN: "true",
      CRAX_GPT_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
      AI_CHAT_MODELS: "gpt-6-luna, fixture-custom",
      CRAX_GPT_MODEL: "fixture-custom",
      TMDB_API_KEY: "local-test-only",
      TMDB_BASE_URL: `http://127.0.0.1:${provider.address().port}/3`,
      AETHERIS_RELEASE: "local-test-release",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Test server did not start: " + logs)),
      15000,
    );
    child.stdout.on("data", (data) => {
      logs += data;
      const match = logs.match(/http:\/\/localhost:(\d+)/);
      if (match) {
        base = "http://127.0.0.1:" + match[1];
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (data) => {
      logs += data;
    });
    child.once("exit", (code) => {
      if (!base) {
        clearTimeout(timer);
        reject(new Error(`Server exited ${code}: ${logs}`));
      }
    });
  });
  alice = await register("TestAlice");
  bob = await register("TestBob");
  assert.equal(alice.status, 200);
  assert.equal(bob.status, 200);
});

test("release health checks identify the running build and are not cacheable", async () => {
  const response = await api("/healthz");
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, { ok: true, release: "local-test-release" });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("retrying a committed direct message writes once to both histories", async () => {
  const a = await register("RetrySender", device(), "198.51.100.211");
  const b = await register("RetryReader", device(), "198.51.100.211");
  const send = message => api("/api/dm/RetryReader", {
    method: "POST", headers: headers(a.data.token),
    body: JSON.stringify({ message, clientId: "retry-message-001" }),
  });
  await send("hello");
  assert.equal((await send("hello")).status, 200);
  assert.equal((await send("changed")).status, 409);
  for (const [account, other] of [[a, "RetryReader"], [b, "RetrySender"]]) {
    const history = await api("/api/dm/" + other, { headers: headers(account.data.token) });
    assert.deepEqual(history.data.map(m => m.message), ["hello"]);
  }
});

test("inbox notification previews show unread incoming messages, not the caller's newer reply", async () => {
  const sender = await register("ToastSender", device(), "198.51.100.252");
  const reader = await register("ToastReader", device(), "198.51.100.252");
  const text = "A message preview ".repeat(20);
  const sent = await api("/api/dm/ToastReader", {
    method: "POST", headers: headers(sender.data.token), body: JSON.stringify({ message: text }),
  });
  assert.equal(sent.status, 200);
  await api("/api/dm/ToastSender", {
    method: "POST", headers: headers(reader.data.token), body: JSON.stringify({ message: "my own reply" }),
  });
  const inbox = await api("/api/dm-inbox", { headers: headers(reader.data.token) });
  const conversation = inbox.data.conversations[0];
  assert.equal(conversation.lastMessage, "my own reply");
  assert.equal(conversation.notification.from, "ToastSender");
  assert.equal(conversation.notification.message, text.slice(0, 240));
  await api("/api/dm-inbox/read/ToastSender", {
    method: "POST", headers: headers(reader.data.token), body: JSON.stringify({ through: conversation.lastTime }),
  });
  const read = await api("/api/dm-inbox", { headers: headers(reader.data.token) });
  assert.equal(read.data.conversations[0].notification, null);
});

after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
  if (provider) await new Promise((resolve) => provider.close(resolve));
  if (runtime) rmSync(runtime, { recursive: true, force: true });
});

test("malformed and reserved account input returns 400, not 500", async () => {
  for (const username of [
    42,
    {},
    [],
    "__proto__",
    "constructor",
    "prototype",
    "a",
  ]) {
    const result = await api("/api/accounts/register", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        username,
        password: "local-test-password",
        deviceId: device(),
      }),
    });
    assert.equal(result.status, 400, JSON.stringify(username));
  }
  const result = await api("/api/accounts/login", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ username: "TestAlice", password: {} }),
  });
  assert.equal(result.status, 400);
});

test("chat accounts can revoke other sessions and change passwords without losing chat data", async () => {
  const created = await register("ChatAccountUser");
  assert.equal(created.status, 200);
  const token = created.data.token;
  const signin = password => api("/api/accounts/login", {
    method: "POST", headers: headers(), body: JSON.stringify({ username: "ChatAccountUser", password }),
  });
  const other = await signin("local-test-password");
  const me = await api("/api/accounts/me", { headers: headers(token) });
  assert.equal(me.data.activeSessions, 2);
  assert.equal(typeof me.data.createdAt, "number");
  assert.equal(me.headers.get("cache-control"), "no-store");
  for (const key of ["sessions", "passwordHash", "ip", "deviceId", "dms"]) assert.equal(Object.hasOwn(me.data, key), false);
  for (const path of ["password", "logout-others"]) {
    const guest = await api("/api/accounts/" + path, { method: "POST", headers: headers(), body: "{}" });
    assert.equal(guest.status, 401);
  }
  const revoked = await api("/api/accounts/logout-others", { method: "POST", headers: headers(token), body: "{}" });
  assert.equal(revoked.data.activeSessions, 1);
  assert.equal((await api("/api/accounts/me", { headers: headers(other.data.token) })).status, 401);
  const second = await signin("local-test-password");
  const change = body => api("/api/accounts/password", { method: "POST", headers: headers(token), body: JSON.stringify(body) });
  const before = JSON.parse(readFileSync(join(runtime, "database", "chataccountuser.json")));
  const wrong = await change({ currentPassword: "wrong-password", newPassword: "updated-test-password" });
  assert.equal(wrong.status, 403);
  const invalid = await change({ currentPassword: "local-test-password", newPassword: "tiny" });
  assert.equal(invalid.status, 400);
  const changed = await change({ currentPassword: "local-test-password", newPassword: "updated-test-password" });
  assert.equal(changed.status, 200);
  assert.equal((await api("/api/accounts/me", { headers: headers(token) })).status, 200);
  assert.equal((await api("/api/accounts/me", { headers: headers(second.data.token) })).status, 401);
  assert.equal((await signin("local-test-password")).status, 401);
  assert.equal((await signin("updated-test-password")).status, 200);
  const stored = JSON.parse(readFileSync(join(runtime, "database", "chataccountuser.json")));
  assert.notEqual(stored.passwordHash, before.passwordHash);
  assert.match(stored.passwordHash, /^scrypt:/);
  assert.deepEqual(stored.dms, before.dms);
  assert.equal(stored.username, before.username);
});

test("simultaneous registrations cannot create two accounts for one device", async () => {
  const id = device();
  const results = await Promise.all([
    register("DeviceRaceA", id),
    register("DeviceRaceB", id),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
});

test("chess diagnostics accept only bounded categories", async () => {
  const send = (code) => fetch(base + "/api/chess-diagnostic", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  for (const code of ["started", "http:themes:piece:403", "js:TypeError", "piece:plain"])
    assert.equal((await send(code)).status, 204);
  for (const code of ["js:private", "started\nsecret", "http:site:image:200?token", ["started"]])
    assert.equal((await send(code)).status, 400);
});

test("the shell requires a valid shop visit, a challenge response, and a 200 ms wait", async () => {
  const shell = base + "/catalog/view";
  const anonymous = await fetch(shell);
  assert.equal(anonymous.status, 403);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(base + "/views/app-shell.html")).status, 404);
  assert.equal((await fetch(base + "/app-shell.html")).status, 404);
  assert.equal((await fetch(base + "/favicon.ico")).status, 204);
  const robots = await fetch(base + "/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get("content-type") || "", /^text\/plain/);
  assert.doesNotMatch(await robots.text(), /aetheris/i);
  for (const legacy of ["/sw.js", "/scramjet/scramjet.js", "/controller/controller.sw.js", "/epoxy/index.js", "/libcurl/index.js"])
    assert.equal((await fetch(base + legacy)).status, 404, legacy);
  const worker = await fetch(base + "/v/w.js");
  assert.equal(worker.status, 200);
  assert.equal(worker.headers.get("service-worker-allowed"), "/");
  assert.equal(worker.headers.get("cache-control"), "no-store");
  for (const page of ["links", "settings"]) {
    const entry = await fetch(`${base}/${page}.html`, { redirect: "manual" });
    assert.equal(entry.status, 302);
    assert.equal(entry.headers.get("location"), "/#" + page);
  }
  assert.equal((await fetch(base + "/links.html", { headers: { "sec-fetch-site": "same-origin" } })).status, 200);

  const shop = await fetch(base + "/");
  assert.equal(shop.headers.get("cache-control"), "no-store");
  const header = shop.headers.get("set-cookie");
  assert.match(header, /^fm_session=/);
  assert.match(header, /HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(header, /aetheris/i);
  const cookie = header.split(";")[0];
  const html = await shop.text();
  assert.match(html, /<title>Fieldmark Stationery/);
  assert.doesNotMatch(html, /aetheris/i);
  const challenge = html.match(/name="visit-challenge" content="([a-f0-9]{64})"/)[1];
  const proof = createHash("sha256").update(challenge).digest("hex");
  const request = { cookie, "sec-fetch-site": "same-origin", "x-catalog-token": proof };
  const early = await fetch(shell, { headers: request });
  assert.equal(early.status, 425);
  assert.equal(early.headers.get("retry-after"), "1");
  assert.equal(await early.text(), "Please wait.");

  const tampered = cookie.slice(0, -1) + (cookie.endsWith("0") ? "1" : "0");
  assert.equal((await fetch(shell, { headers: { ...request, cookie: tampered } })).status, 403);
  const otherShop = await fetch(base + "/");
  const otherCookie = otherShop.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(shell, { headers: { ...request, cookie: otherCookie } })).status, 403);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await fetch(shell, { headers: { cookie } })).status, 403);
  assert.equal((await fetch(shell, { headers: { cookie, "x-catalog-token": proof } })).status, 403);
  const legacy = { cookie, "x-catalog-token": proof, referer: base + "/" };
  assert.equal((await fetch(shell, { headers: legacy })).status, 200);
  assert.equal((await fetch(shell, { headers: { ...legacy, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await fetch(shell, { headers: { ...legacy, referer: "https://example.test/" } })).status, 403);
  assert.equal((await fetch(shell, { headers: { ...request, "x-catalog-token": "0".repeat(64) } })).status, 403);
  const allowed = await fetch(shell, { headers: request });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  assert.match(await allowed.text(), /id="mainframe"/);
  const revisit = await fetch(base + "/index.html", { headers: { cookie } });
  assert.equal(revisit.headers.get("set-cookie"), null);
  assert.equal((await fetch(base + "/links.html", { headers: { cookie } })).status, 200);
});

test("the Bunny origin can serve the challenge without forwarding cookies or proof headers", async () => {
  const edgeGet = (path, extra = {}) => new Promise((resolve, reject) => {
    httpGet(base + path, {
      headers: { Host: "144.91.64.65", "X-Aetheris-Delivery": "bunny", ...extra },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        html: Buffer.concat(chunks).toString(),
      }));
      response.on("error", reject);
    }).on("error", reject);
  });
  const eos = await edgeGet("/eos-relay", { "Cdn-Host": "mirror.example.net" });
  assert.equal(eos.status, 200);
  assert.equal(JSON.parse(eos.html).endpoint, "wss://mirror.example.net/eos-relay");
  // Old Safari (< 16.4) on Bunny sends same-origin Referer without Sec-Fetch-Site.
  assert.equal((await edgeGet("/home.html", { "Cdn-Host": "mirror.example.net" })).status, 302);
  assert.equal((await edgeGet("/home.html", { "Cdn-Host": "mirror.example.net", Referer: "https://mirror.example.net/" })).status, 200);
  assert.equal((await edgeGet("/home.html", { "Cdn-Host": "mirror.example.net", Referer: "https://evil.example/" })).status, 302);
  const shop = await edgeGet("/");
  assert.equal(shop.headers["set-cookie"], undefined);
  const [, challenge, ticket] = shop.html.match(/name="visit-challenge" content="([a-f0-9]{64})\.([^"]+)"/);
  const proof = createHash("sha256").update(challenge).digest("hex");
  const path = `/catalog/view/${ticket}/${proof}`;
  assert.equal((await edgeGet(path)).status, 425);
  assert.equal((await fetch(base + path)).status, 403);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const shell = await edgeGet(path);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers["cache-control"], "no-store");
  assert.match(shell.html, /id="mainframe"/);
  assert.equal((await edgeGet("/catalog/view")).status, 403);
  for (const path of ["/js/site-core.js?v=2", "/v/t1/index.js?v=2", "/api/tmdb/search/test?query=fixture"]) {
    const response = await edgeGet(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers["cache-control"], /private|no-store/, path);
    assert.equal(response.headers["cdn-cache-control"], "no-store", path);
  }
});

test("password recovery requires the code and answer, consumes the code, and revokes sessions", async () => {
  const username = "RecoveryTest";
  const password = "original-test-password";
  const question = "What was my first dog's name?";
  const answer = "Billy Bob";
  const post = (route, body) => api("/api/accounts/" + route, {
    method: "POST",
    headers: { ...headers(), "X-Forwarded-For": "198.51.100.83" },
    body: JSON.stringify(body),
  });
  const registered = await post("register", {
    username, password, deviceId: device(), recoveryQuestion: question, recoveryAnswer: answer,
  });
  assert.equal(registered.status, 200);
  const { recoveryCode, token } = registered.data;
  assert.match(recoveryCode, /^[a-f0-9]{32}$/);
  const stored = readFileSync(join(runtime, "database", "recoverytest.json"), "utf8");
  assert.ok(!stored.includes(recoveryCode) && !stored.includes(answer));
  const credentials = { username, recoveryCode };
  assert.equal((await post("recovery-question", { ...credentials, recoveryCode: "1".repeat(32) })).status, 403);
  assert.equal((await post("recovery-question", credentials)).data.question, question);

  const reset = { ...credentials, recoveryAnswer: " billy bob ", password: "new-test-password" };
  assert.equal((await post("reset-password", { ...reset, recoveryAnswer: "wrong" })).status, 403);
  const results = await Promise.all([post("reset-password", reset), post("reset-password", reset)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 403]);
  const replacement = results.find((result) => result.status === 200).data.recoveryCode;
  assert.match(replacement, /^[a-f0-9]{32}$/);
  assert.notEqual(replacement, recoveryCode);
  assert.equal((await post("recovery-question", { username, recoveryCode: replacement })).data.question, question);
  assert.equal((await api("/api/accounts/me", { headers: headers(token) })).status, 401);
  assert.equal((await post("login", { username, password })).status, 401);
  assert.equal((await post("login", { username, password: reset.password })).status, 200);
});

test("DM blocks are private, persistent, and prevent sends in both directions", async () => {
  const a = await register("BlockTestA", device(), "198.51.100.82");
  const b = await register("BlockTestB", device(), "198.51.100.82");
  const aHeaders = headers(a.data.token);
  const bHeaders = headers(b.data.token);
  const blockPath = "/api/dm/BlockTestB/block";
  const post = (path, requestHeaders, body) =>
    api(path, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });

  assert.equal((await api(blockPath)).status, 401);
  assert.equal((await api(blockPath, { headers: aHeaders })).data.blocked, false);
  assert.equal((await post(blockPath, aHeaders, { blocked: "true" })).status, 400);
  assert.equal((await post("/api/dm/BlockTestB", aHeaders, { message: "Earlier message" })).status, 200);
  assert.equal((await post(blockPath, aHeaders, { blocked: true })).data.blocked, true);
  const stored = JSON.parse(readFileSync(join(runtime, "database", "blocktesta.json")));
  assert.deepEqual(stored.blockedUsers, ["blocktestb"]);
  assert.equal((await api(blockPath, { headers: aHeaders })).data.blocked, true);
  assert.equal((await api("/api/dm/BlockTestA/block", { headers: bHeaders })).data.blocked, false);
  assert.equal((await post("/api/dm/BlockTestB", aHeaders, { message: "Blocked send" })).status, 403);
  assert.equal((await post("/api/dm/BlockTestA", bHeaders, { message: "Blocked reply" })).status, 403);
  const history = await api("/api/dm/BlockTestA", { headers: bHeaders });
  assert.deepEqual(history.data.map((message) => message.message), ["Earlier message"]);
  assert.equal((await post(blockPath, aHeaders, { blocked: false })).data.blocked, false);
  assert.equal((await post("/api/dm/BlockTestA", bHeaders, { message: "After unblock" })).status, 200);
});

test("concurrent DMs are retained and timestamps are strictly increasing", async () => {
  const results = await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      api("/api/dm/" + (i % 2 ? "TestAlice" : "TestBob"), {
        method: "POST",
        headers: headers(i % 2 ? bob.data.token : alice.data.token),
        body: JSON.stringify({ message: "message " + i }),
      }),
    ),
  );
  results.forEach((result) => assert.equal(result.status, 200));
  const messages = await api("/api/dm/TestBob", {
    headers: headers(alice.data.token),
  });
  assert.equal(messages.data.length, 16);
  for (let i = 1; i < messages.data.length; i++)
    assert.ok(messages.data[i].time > messages.data[i - 1].time);
  const cursor = messages.data[7].time;
  const remaining = await api("/api/dm/TestBob?after=" + cursor, {
    headers: headers(alice.data.token),
  });
  assert.equal(remaining.data.length, 8);
  assert.match(messages.headers.get("cache-control"), /no-store/);
});

test("invalid DM bodies fail cleanly and read cursors do not mark later messages", async () => {
  for (const message of [null, 42, {}, "   "]) {
    const result = await api("/api/dm/TestBob", {
      method: "POST",
      headers: headers(alice.data.token),
      body: JSON.stringify({ message }),
    });
    assert.equal(result.status, 400);
  }
  await api("/api/dm-inbox/read/TestBob", {
    method: "POST",
    headers: headers(alice.data.token),
    body: JSON.stringify({ through: 0 }),
  });
  const inbox = await api("/api/dm-inbox", {
    headers: headers(alice.data.token),
  });
  assert.equal(inbox.data.conversations[0].unread, 8);
});

test("expired sessions cannot delete an account", async () => {
  const result = await register("ExpiredSession");
  const path = join(runtime, "database", "expiredsession.json");
  const user = JSON.parse(readFileSync(path, "utf8"));
  // sessions are keyed by sha256(token) server-side — edit whatever key
  // exists rather than assuming the raw token
  const sessionKey = Object.keys(user.sessions)[0];
  user.sessions[sessionKey].createdAt = Date.now() - 31 * 86400000;
  writeFileSync(path, JSON.stringify(user));
  const deleted = await api("/api/accounts/delete", {
    method: "DELETE",
    headers: headers(result.data.token),
    body: "{}",
  });
  assert.equal(deleted.status, 401);
  assert.equal(existsSync(path), true);
});

test("a stored session key cannot be replayed as a bearer token", async () => {
  const result = await register("StoredKeyReplay");
  assert.equal(result.status, 200);

  const path = join(runtime, "database", "storedkeyreplay.json");
  const storedKey = Object.keys(
    JSON.parse(readFileSync(path, "utf8")).sessions,
  )[0];
  assert.match(storedKey, /^[a-f0-9]{64}$/);

  const replay = await api("/api/accounts/me", {
    headers: headers(storedKey),
  });
  assert.equal(replay.status, 401);

  // a rejected replay must not evict the real session from the index
  const me = await api("/api/accounts/me", {
    headers: headers(result.data.token),
  });
  assert.equal(me.status, 200);
  assert.equal(me.data.username, "StoredKeyReplay");
});

test("legacy raw-token sessions migrate to hashed keys and keep working", async () => {
  const path = join(runtime, "database", "legacyuser.json");
  // startup migration re-keyed the session
  const keys = Object.keys(JSON.parse(readFileSync(path, "utf8")).sessions);
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  assert.notEqual(keys[0], legacyToken);

  // the raw token still authenticates...
  const me = await api("/api/accounts/me", {
    headers: headers(legacyToken),
  });
  assert.equal(me.status, 200);
  assert.equal(me.data.username, "LegacyUser");

  // ...but the migrated stored key does not
  const replay = await api("/api/accounts/me", {
    headers: headers(keys[0]),
  });
  assert.equal(replay.status, 401);
});

test("reports do not falsely succeed when the webhook is not configured", async () => {
  const result = await api("/api/report", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      issue: "Game not loading",
      steps: "Local QA test",
      deviceId: device(),
    }),
  });
  assert.equal(result.status, 503);
  assert.equal(result.data.ok, false);
});

test("movie relay rejects private targets and malformed referers", async () => {
  for (const url of [
    "http://127.0.0.1/",
    "http://[::ffff:7f00:1]/",
    "http://169.254.169.254/",
  ]) {
    const res = await fetch(
      base + "/movie-proxy?url=" + encodeURIComponent(url),
    );
    assert.equal(res.status, 403);
  }
  const res = await fetch(
    base + "/movie-proxy?url=https%3A%2F%2Fexample.com&referer=bad",
  );
  assert.equal(res.status, 400);
});

test("movie-ping is rate limited", async () => {
  let limited = false;
  for (let i = 0; i < 65; i++) {
    const res = await fetch(base + "/movie-ping?v=test&origin=test");
    if (res.status === 429) {
      limited = true;
      break;
    }
    assert.equal(res.status, 204);
  }
  assert.equal(limited, true);
});

test("TMDB passthrough injects the server key and forwards queries", async () => {
  const res = await api(
    "/api/tmdb/search/test?query=hello&page=2&api_key=client-fake",
  );
  assert.equal(res.status, 200);
  assert.equal(
    res.data.seen,
    "/3/search/test?query=hello&page=2&api_key=local-test-only",
  );
});

test("movie metadata is coalesced, compressed and revalidated through the real API", async () => {
  const path = "/api/tmdb/trending/all/week?language=en&page=1";
  const responses = await Promise.all(Array.from({ length: 20 }, () => fetch(base + path, {
    headers: { "accept-encoding": "br" },
  })));
  assert.equal(metadataRequests, 1);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), "br");
    assert.match(response.headers.get("cache-control"), /public, max-age=300/);
    assert.equal((await response.json()).results.length, 100);
  }
  const etag = responses[0].headers.get("etag");
  const repeat = await fetch(base + path, { headers: { "if-none-match": etag } });
  assert.equal(repeat.status, 304);
  assert.equal(repeat.headers.get("x-tmdb-cache"), "hit");
  assert.equal(await repeat.text(), "");
  assert.equal(metadataRequests, 1);
});

test("AI model lookup rejects invalid lists and preserves provider retry times", async () => {
  const models = () => api("/api/ai/models", { headers: headers(alice.data.token) });
  const date = new Date(Date.now() + 60_000).toUTCString();
  try {
    modelFailure = res => res.writeHead(200, { "content-type": "text/html" }).end("maintenance");
    assert.equal((await models()).status, 502);
    for (const [status, retry, expected] of [[429, date, date], [503, "8", "8"], [429, "later", null]]) {
      modelFailure = res => res.writeHead(status, { "Retry-After": retry }).end();
      const result = await models();
      assert.equal(result.status, status === 503 ? 502 : 429);
      assert.equal(result.headers.get("retry-after"), expected);
    }
  } finally {
    modelFailure = null;
  }
});

test("AI login option, model defaults, and streaming work with a local provider fixture", async () => {
  let res = await api("/api/ai/chat", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ messages: [{ role: "user", content: "test" }] }),
  });
  assert.equal(res.status, 401);
  res = await api("/api/ai/models", { headers: headers(alice.data.token) });
  assert.equal(res.data.default_model, "fixture-custom");
  assert.deepEqual(res.data.data.map(({ id }) => id), ["fixture-custom", "gpt-6-luna"]);
  const guest = await api("/api/ai/chat", {
    method: "POST",
    headers: headers(alice.data.token),
    body: JSON.stringify({ model: "ask-gpt-6-luna", messages: [{ role: "user", content: "test" }] }),
  });
  assert.equal(guest.status, 400);
  const stream = await fetch(base + "/api/ai/chat", {
    method: "POST",
    headers: headers(alice.data.token),
    body: JSON.stringify({
      messages: [{ role: "user", content: "test" }],
      stream: true,
    }),
  });
  assert.equal(stream.status, 200);
  assert.match(await stream.text(), /Local stream works/);
  assert.equal(stream.headers.get("x-accel-buffering"), "no");
  const invalid = await api("/api/ai/images", {
    method: "POST",
    headers: headers(alice.data.token),
    body: JSON.stringify({ prompt: "test", n: 999 }),
  });
  assert.equal(invalid.status, 400);

  // anonymous AI is allowed by default, but oversized text is rejected
  // before any upstream spend
  const oversized = await api("/api/ai/chat", {
    method: "POST",
    headers: headers(alice.data.token),
    body: JSON.stringify({
      messages: [{ role: "user", content: "x".repeat(200_001) }],
    }),
  });
  assert.equal(oversized.status, 413);
});

test("AI busy responses do not consume the shared generation allowance", { timeout: 10000 }, async () => {
  const ask = content => api("/api/ai/chat", {
    method: "POST", headers: { ...headers(alice.data.token), "X-Forwarded-For": "198.51.100.215" },
    body: JSON.stringify({ model: "fixture-custom", messages: [{ role: "user", content }] }),
  });
  const full = new Promise(resolve => provider.once("chatSlotsFull", resolve));
  const running = Promise.all(Array.from({ length: 3 }, () => ask("hold-chat-fixture")));
  try {
    await full;
    for (let i = 0; i < 28; i++) {
      const busy = await ask("busy");
      assert.equal(busy.status, 429);
      assert.equal(busy.headers.get("retry-after"), "1");
    }
  } finally {
    for (const held of heldChats.splice(0)) held.end("{}");
    await running;
  }
  assert.equal((await ask("recovered")).status, 200);
});

test("a malformed WebSocket upstream cannot crash the server", async () => {
  await new Promise((resolve) => {
    const ws = new WebSocket(
      base.replace("http:", "ws:") + "/wsproxy/growden.io:invalid",
    );
    ws.on("error", resolve);
    ws.on("close", resolve);
  });
  assert.equal((await api("/online-count")).status, 200);
});

test("image relay rejects missing and non-public targets", async () => {
  let res = await fetch(base + "/img");
  assert.equal(res.status, 400);

  res = await fetch(
    base + "/img?url=" + encodeURIComponent("http://127.0.0.1/cover.png"),
  );
  assert.equal(res.status, 403);

  res = await fetch(
    base + "/img?url=" + encodeURIComponent("file:///etc/passwd"),
  );
  assert.equal(res.status, 403);

  res = await fetch(base + "/img?url=" + "x".repeat(9000));
  assert.equal(res.status, 400);

  // the server stays healthy after the rejected requests
  assert.equal((await api("/online-count")).status, 200);
});

test("cached movie pages receive the current scripts at both legacy URLs", async () => {
  for (const name of ["movie-proxy-client", "movie-sources"]) {
    const url = `${base}/js/${name}.js`;
    const [old, current] = await Promise.all([fetch(url + "?v=1"), fetch(url + ".v2.js")]);
    assert.equal(old.status, 200);
    assert.equal(current.status, 200);
    assert.match(old.headers.get("content-type"), /javascript/);
    assert.equal(await old.text(), await current.text());
  }
});

test("every proxy compatibility patch still matches the installed bundles", async () => {
  for (const path of ["/v/c/core.js", "/v/r/api.js", "/v/t1/index.js", "/v/t2/index.js"]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    const source = await response.text();
    if (path === "/v/c/core.js") assert.equal(source.split('e.Proxy("HTMLAnchorElement.prototype.toString"').length, 2);
  }
  assert.deepEqual(logs.match(/\[scramjet-patch\].*/g) || [], []);
});

test("served proxy bundles carry the legacy-Safari compat prefix", async () => {
  const prefix = '(()=>{if(typeof Object.hasOwn!=="function")';

  const core = await fetch(base + "/v/c/core.js");
  assert.equal(core.status, 200);
  assert.match(core.headers.get("content-type") || "", /javascript/);
  const coretext = await core.text();
  assert.ok(coretext.startsWith(prefix));
  assert.match(coretext, /BroadcastChannel/);
  class LegacyURL extends URL {}
  Object.defineProperty(LegacyURL, "canParse", { value: undefined, configurable: true });
  vm.runInNewContext(coretext.split("\n", 1)[0], { URL: LegacyURL });
  assert.equal(LegacyURL.canParse("https://fixture.test/x"), true);
  assert.equal(LegacyURL.canParse("/x", "https://fixture.test/"), true);
  assert.equal(LegacyURL.canParse("/x"), false);
  assert.equal(LegacyURL.canParse("https://["), false);
  const startHook = coretext.indexOf('e.Proxy(["Node.prototype.appendChild"');
  const endHook = coretext.indexOf("});let w=", startHook);
  assert.ok(startHook > 0 && endHook > startHook);
  const hooks = {};
  function register(paths, handler) {
    for (const path of paths) hooks[path] = handler;
  }
  const rewrite = (source) => source.replace("/piece.png", "/proxy/piece.png");
  vm.runInNewContext(coretext.slice(startHook, endHook + 2), {
    e: { Proxy: register, Trap: register, box: { instanceof: (el, type) => el === type }, url: {} },
    o: { s: rewrite }, a: { Qs: rewrite }, n: { Qf: String }, u: () => "html",
  });
  const css = ".piece{background:url(/piece.png)}";
  for (const parent of ["HTMLStyleElement", "HTMLDivElement"]) {
    const node = { nodeType: 3, data: css };
    hooks["Node.prototype.appendChild"].apply({
      this: parent, args: [node], call: () => node, return: (result) => assert.equal(result, node),
    });
    assert.equal(node.data, parent === "HTMLStyleElement" ? rewrite(css) : css);
  }
  hooks["ShadowRoot.prototype.innerHTML"].set(
    { this: "ShadowRoot", set: (html) => assert.equal(html, "<style>" + rewrite(css) + "</style>") },
    "<style>" + css + "</style>",
  );
  // aetheris-served games are proxied too, so the guard that aborts a fetch
  // to the proxy's own origin must be gone (see public/js/scramjet-init.js).
  assert.doesNotMatch(coretext, /attempted to fetch from same origin/);
  // a relative <base href> must resolve against the document URL at runtime,
  // not the origin: a proxied game at /assets/games/2v2io/ builds its loader
  // URL from "./Build", which used to land on the site root (404).
  assert.match(coretext, /new g\.xP\(t,r\.url\)/);
  assert.doesNotMatch(coretext, /new g\.xP\(t,r\.url\.origin\)/);
  // 1games' GM SDK fetches its verification signature with a sync XHR. The
  // pinned bundle called a non-existent client.getFlag() there, so send()
  // threw and the game locked ("Get Veryfied Signature is not called"). Every
  // sync request must resolve its real URL and go native; a remote proxied
  // page must still not reach our own origin.
  assert.doesNotMatch(coretext, /getFlag\("syncxhr"\)/);
  assert.match(coretext, /flagEnabled\("syncxhr"\)/);
  assert.match(coretext, /e\.unrewriteUrl\(e\.rewriteUrl\(/);
  assert.match(coretext, /e\.url\.origin!==self\.location\.origin/);

  function engineModule(id, next, imports) {
    const start = coretext.indexOf(id + "(e,t,r){");
    const end = coretext.indexOf("}," + next + "(e,t,r){", start);
    assert.ok(start > 0 && end > start, "pinned engine module must exist");
    const factory = vm.runInNewContext(
      "(function" + coretext.slice(start + String(id).length, end + 1) + ")",
    );
    const exports = {};
    const require = (key) => imports[key];
    require.r = () => {};
    require.d = (target, definitions) => {
      for (const [key, get] of Object.entries(definitions))
        Object.defineProperty(target, key, { get });
    };
    factory({}, exports, require);
    return exports;
  }
  {
    const getter = coretext.match(/get url\(\)\{return new g\.xP\(this\.unrewriteUrl\(this\.global\.location\.href\).*?\}/)[0];
    const frame = vm.runInNewContext("({" + getter + "})", { g: { xP: URL } });
    frame.global = { location: { href: "" } };
    frame.unrewriteUrl = value => value;
    assert.equal(frame.url.href, "about:blank");
    frame.global.location.href = "https://example.test/actual";
    assert.equal(frame.url.href, frame.global.location.href);
    const imports = engineModule(8201, 7309, {
      5994: { xP: URL, Qf: String, pS: Object.defineProperty },
    });
    const scope = {};
    const dynamicPrefix = "https://proxy.test/~/sj/tab/frame/";
    imports.default({
      natives: { call: () => value => value },
      config: { globals: { importfn: "load", metafn: "meta" } },
      meta: { base: new URL("https://site.test/app/") },
      unrewriteUrl: value => value.startsWith(dynamicPrefix) ? decodeURIComponent(value.slice(dynamicPrefix.length)) : value,
      rewriteUrl: (value, opts) => opts.isModule && dynamicPrefix + encodeURIComponent(value),
    }, scope);
    const chunk = "https://cdn.test/vite/shared.js?x=1";
    const encoded = dynamicPrefix + encodeURIComponent(chunk);
    assert.equal(await scope.load("", new URL(chunk)), encoded);
    assert.equal(await scope.load("", encoded), encoded);
    assert.equal(await scope.load("", "package/subpath"), "package/subpath");
    assert.equal(await scope.load("", "./a.js"), dynamicPrefix + encodeURIComponent("https://site.test/app/a.js"));
    assert.equal(await scope.load(dynamicPrefix + encodeURIComponent("https://cdn.test/vite/index.js"), "./shared.js?x=1"), encoded);
  }
  // Exercise the actual WASM rewriter, including its string and byte paths.
  const wasmStart = coretext.indexOf("5469(e,t,r){");
  const wasmEnd = coretext.indexOf("},l={}", wasmStart);
  assert.ok(wasmStart > 0 && wasmEnd > wasmStart);
  const wasmFactory = vm.runInNewContext(
    "(function" + coretext.slice(wasmStart + 4, wasmEnd) + ")",
    { TextEncoder, TextDecoder, WebAssembly, URL, console, Object },
  );
  const wasm = {};
  const wasmRequire = () => ({ N: () => "test" });
  wasmRequire.d = (target, definitions) => {
    for (const [key, get] of Object.entries(definitions))
      Object.defineProperty(target, key, { get });
  };
  wasmFactory({}, wasm, wasmRequire);
  const wasmResponse = await fetch(base + "/v/c/core.wasm");
  wasm.QR({ module: new WebAssembly.Module(await wasmResponse.arrayBuffer()) });
  const rewriter = new wasm.LW();
  const javascript = engineModule(6549, 5657, {
    4000: { U5: () => false },
    3430: { n: () => [rewriter, () => {}] },
    5994: { BR: Object.keys, wU: () => 0, hS: bytes => new TextDecoder().decode(bytes) },
    7742: { A: console },
  });
  const proxyPrefix = new URL("https://proxy.test/~/sj/controller/frame/");
  const rewriteContext = {
    prefix: proxyPrefix,
    config: { globals: vm.runInNewContext("(" + coretext.match(/globals:(\{wrapfn:[^}]+\})/)[1] + ")"), flags: vm.runInNewContext("(" + coretext.match(/flags:(\{syncxhr:[^}]+\})/)[1] + ")") },
    interface: { codecEncode: encodeURIComponent },
  };
  for (const baseUrl of ["https://cdn.jsdelivr.net/game/", "https://other.test/subdir/"]) {
    const input = 'import "https://www.gstatic.com/firebasejs/test.js";';
    for (const code of [input, new TextEncoder().encode(input)]) {
      const result = javascript.g(code, "module.js", rewriteContext, { base: new URL(baseUrl) }, true);
      const output = typeof result.js === "string" ? result.js : new TextDecoder().decode(result.js);
      assert.ok(output.includes(proxyPrefix.href + encodeURIComponent("https://www.gstatic.com/firebasejs/test.js")), output);
      assert.ok(!output.includes('"/~/sj/'), "imports must use an absolute proxy URL");
    }
  }
  rewriter.free();
  const errors = [];
  const urls = engineModule(5657, 3430, {
    6549: {}, 7492: {},
    5994: { Qf: String, xP: URL, Yl: (value, prefix) => value.startsWith(prefix) },
    7742: { A: { error: (...args) => errors.push(args) } },
  });
  const urlContext = { prefix: proxyPrefix, interface: { codecDecode: decodeURIComponent } };
  for (const invalid of ["", "undefined", "blob:", "blob:invalid", "https://site.test/a"]) {
    assert.equal(urls.$n(invalid, urlContext), invalid);
  }
  assert.equal(urls.IP("blob:null/id", urlContext), "blob:null/id");
  assert.equal(urls.$n("blob:null/id", urlContext), "blob:https://proxy.test/id");
  assert.equal(urls.$n("blob:https://site.test/id", urlContext), "blob:https://proxy.test/id");
  for (const url of ["/relative/file.js", "https://cdn.test/file.js", "https://proxy.test/load.html?game=test"]) {
    for (let i = 0; i < 50; i++) assert.equal(urls.v2(url, urlContext), url);
  }
  const original = "https://cdn.test/module.js?q=1";
  assert.equal(urls.v2(proxyPrefix.href + encodeURIComponent(original), urlContext), original);
  assert.deepEqual(errors, [], "ordinary URL reads must not spam error stacks");

  const constructors = engineModule(2284, 8201, { 6549: { o: (s) => s } });
  let functionProxy;
  const fakeClient = {
    context: {},
    meta: {},
    Proxy(_, proxy) {
      functionProxy = proxy;
    },
    RawProxy() {},
    natives: {
      call(name, receiver, ...args) {
        return Reflect.apply(name === "eval" ? eval : Function, receiver, args);
      },
    },
  };
  constructors.default(fakeClient, {});
  for (const Constructor of [
    Function,
    (async () => {}).constructor,
    function* () {}.constructor,
    async function* () {}.constructor,
  ]) {
    let result;
    functionProxy.apply({
      call: () => Constructor("return 42"),
      fn: Constructor,
      return(value) {
        result = value;
      },
    });
    assert.equal(typeof result, "function", Constructor.name);
    const value = result();
    if (Constructor.name.includes("Generator"))
      assert.equal((await value.next()).value, 42);
    else assert.equal(await value, 42);
  }

  const handlers = {};
  const events = engineModule(1762, 2284, {
    7530: { iswindow: false },
    1171: {},
    5994: { Rq: Symbol, lK: Reflect.ownKeys, pS: Object.defineProperty, z$: Reflect.apply },
  });
  events.default(
    {
      eventcallbacks: new WeakMap(),
      Proxy(name, handler) {
        handlers[name] = handler;
      },
    },
    {
      self: {},
      MessagePort: { prototype: {} },
      BroadcastChannel: { prototype: {} },
    },
  );
  const target = new EventTarget();
  let calls = 0;
  const callback = () => calls++;
  function listen(action, capture) {
    const ctx = { this: target, args: ["probe", callback, capture] };
    handlers["EventTarget.prototype." + action].apply(ctx);
    target[action](...ctx.args);
  }
  listen("addEventListener", false);
  listen("addEventListener", false);
  target.dispatchEvent(new Event("probe"));
  assert.equal(calls, 1, "duplicate listeners run once");
  listen("addEventListener", true);
  listen("removeEventListener", { capture: true });
  target.dispatchEvent(new Event("probe"));
  assert.equal(calls, 2, "capture removal leaves the bubbling listener");
  listen("removeEventListener", false);
  target.dispatchEvent(new Event("probe"));
  assert.equal(calls, 2, "both listeners can be removed");

  const controller = await fetch(base + "/v/r/api.js");
  assert.equal(controller.status, 200);
  assert.match(controller.headers.get("content-type") || "", /javascript/);
  const controllertext = await controller.text();
  assert.ok(controllertext.startsWith(prefix));
  assert.match(controllertext, /BroadcastChannel/);
  const workerStart =
    controllertext.indexOf("getWorkerInjectScripts:") +
    "getWorkerInjectScripts:".length;
  const workerEnd = controllertext.indexOf("},codecEncode:", workerStart) + 1;
  assert.ok(
    workerStart > "getWorkerInjectScripts:".length && workerEnd > workerStart,
  );
  const workerScripts = vm.runInNewContext(
    "(" +
      controllertext
        .slice(workerStart, workerEnd)
        .replace("(e,t,r)=>", "function(e,t,r)") +
      ")",
    { btoa, TextEncoder },
  );
  const frame = {
    prefix: "/~/sj/controller/frame/",
    controller: {
      config: {
        scramjetPath: "/scramjet/scramjet.js",
        virtualWasmPath: "scramjet.wasm.js",
        codec: { encode: encodeURIComponent, decode: decodeURIComponent },
      },
      scramjetConfig: { flags: { encapsulateWorkers: false } },
      wasmPayload: "self.WASM = 'AA==';",
    },
  };
  const imports = [];
  workerScripts.call(frame, {}, false, (url) => {
    imports.push(url);
    return "";
  });
  assert.equal(imports[0], "/scramjet/scramjet.js");
  assert.equal(
    Buffer.from(imports[1].split(",")[1], "base64").toString(),
    frame.controller.wasmPayload,
  );
  assert.ok(
    !imports.some((url) => url.includes("/~/sj/")),
    "worker startup must not synchronously fetch its WASM through the controller",
  );
  frame.controller.wasmPayload = null;
  const fallback = [];
  workerScripts.call(frame, {}, false, (url) => {
    fallback.push(url);
    return "";
  });
  assert.equal(fallback[1], frame.prefix + "scramjet.wasm.js");
});

test("lc-relay accepts any origin (open relay) and same-origin hosts", async () => {
  const wsBase = base.replace("http:", "ws:");
  // OPEN RELAY (operator decision 2026-10-03): cross-origin upgrades must be
  // accepted so other sites can use the relay.
  const crossId = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + "/lc-relay", {
      headers: { origin: "https://evil.example" },
    });
    const timer = setTimeout(
      () => reject(new Error("cross-origin upgrade hung")),
      5000,
    );
    ws.on("open", () => {
      const room = Buffer.from("XORIGIN");
      const version = Buffer.from("1.0");
      const frame = Buffer.concat([
        Buffer.from([1, 0, room.length]),
        room,
        Buffer.from([version.length]),
        version,
      ]);
      ws.send(frame);
    });
    ws.on("message", (data) => {
      const buf = Buffer.from(data);
      if (buf[0] !== 2) return;
      clearTimeout(timer);
      ws.close();
      resolve(buf[1]);
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.equal(crossId, 0);

  // A same-origin host can create a room and receives JOINED (opcode 2, id 0).
  const joinedId = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + "/lc-relay", {
      headers: { origin: base },
    });
    const timer = setTimeout(
      () => reject(new Error("same-origin join timed out")),
      5000,
    );
    ws.on("open", () => {
      const room = Buffer.from("TESTROOM");
      const version = Buffer.from("1.0");
      const frame = Buffer.concat([
        Buffer.from([1, 0, room.length]),
        room,
        Buffer.from([version.length]),
        version,
      ]);
      ws.send(frame);
    });
    ws.on("message", (data) => {
      const buf = Buffer.from(data);
      if (buf[0] !== 2) return;
      clearTimeout(timer);
      ws.close();
      resolve(buf[1]);
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.equal(joinedId, 0);

  // Crafted control characters in a room code are rejected instead of
  // reaching the server log.
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + "/lc-relay", {
      headers: { origin: base },
    });
    const timer = setTimeout(
      () => reject(new Error("crafted join hung")),
      5000,
    );
    ws.on("open", () => {
      const room = Buffer.from("bad\r\nroom");
      const version = Buffer.from("1.0");
      ws.send(
        Buffer.concat([
          Buffer.from([1, 0, room.length]),
          room,
          Buffer.from([version.length]),
          version,
        ]),
      );
    });
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.on("close", finish);
    ws.on("error", finish);
  });
  assert.equal((await api("/online-count")).status, 200);
});

test("wisp rejects cross-origin WebSocket upgrades and accepts same-origin ones", async () => {
  const wsBase = base.replace("http:", "ws:");

  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + "/rt/", {
      headers: { origin: "https://evil.example" },
    });
    const timer = setTimeout(
      () => reject(new Error("cross-origin wisp upgrade hung")),
      5000,
    );
    ws.on("open", () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error("cross-origin wisp upgrade was accepted"));
    });
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.on("error", finish);
    ws.on("close", finish);
  });

  // same-origin clients still complete the upgrade
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + "/rt/", {
      headers: { origin: base },
    });
    const timer = setTimeout(
      () => reject(new Error("same-origin wisp upgrade timed out")),
      5000,
    );
    ws.on("open", () => {
      clearTimeout(timer);
      ws.close();
      resolve();
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.equal((await api("/online-count")).status, 200);
});

test("a mirror WebSocket upgrade must match the visitor-facing CDN host", async () => {
  const host = "even-vista.b-cdn.net";
  const upgrade = (origin, mirror = host, delivery = "bunny") => new Promise((resolve, reject) => {
    const socket = new WebSocket(base.replace("http:", "ws:") + "/rt/", {
      headers: { host: "144.91.64.65", "x-aetheris-delivery": delivery, ...(mirror ? { "cdn-host": mirror } : {}), origin },
      handshakeTimeout: 3000,
    });
    socket.on("error", reject);
    socket.on("open", () => { socket.close(); resolve(101); });
    socket.on("unexpected-response", (_, res) => { res.resume(); resolve(res.statusCode); socket.terminate(); });
  });
  assert.equal(await upgrade(`https://${host}`), 101);
  // Fresh BYOD / b-cdn.net pull zones work without a hardcoded host allowlist.
  assert.equal(await upgrade("https://fresh-byod.b-cdn.net", "fresh-byod.b-cdn.net"), 101);
  assert.equal(await upgrade("https://east-nexus.b-cdn.net"), 403);
  assert.equal(await upgrade("https://evil.example", host), 403);
  assert.equal(await upgrade(`https://${host}`, ""), 403);
  assert.equal(await upgrade("https://144.91.64.65", "144.91.64.65"), 403);
  assert.equal(await upgrade(`https://${host}`, host, ""), 403);
  assert.equal(await upgrade(`http://${host}`), 403);
});

test("the online counter caps SSE connections per IP", async () => {
  const open = () =>
    new Promise((resolve, reject) => {
      const req = httpGet(base + "/online", (res) => resolve({ req, res }));
      req.on("error", reject);
    });
  const streams = [];
  try {
    for (let i = 0; i < 3; i++) {
      const { req, res } = await open();
      assert.equal(res.statusCode, 200);
      streams.push(req);
    }
    const { req, res } = await open();
    assert.equal(res.statusCode, 503);
    req.destroy();
  } finally {
    for (const req of streams) req.destroy();
  }
});

test("startup resumes interrupted account deletion", () => {
  assert.equal(existsSync(join(runtime, "database", "interrupted.json")), false);
  const remaining = JSON.parse(readFileSync(join(runtime, "database", "legacyuser.json"), "utf8"));
  assert.equal(Object.hasOwn(remaining.dms, "interrupted"), false);
  assert.equal(Object.hasOwn(remaining.lastRead, "interrupted"), false);
});

test("account deletion removes counterpart conversations", async () => {
  const result = await api("/api/accounts/delete", {
    method: "DELETE",
    headers: headers(bob.data.token),
    body: "{}",
  });
  assert.equal(result.status, 200);
  const inbox = await api("/api/dm-inbox", {
    headers: headers(alice.data.token),
  });
  assert.equal(inbox.data.conversations.length, 0);
  assert.equal(existsSync(join(runtime, "database", "testbob.json")), false);
});

test("authenticated API GETs are rate limited per account", async () => {
  const account = await register("GetLimitUser");
  assert.equal(account.status, 200);

  let limited = false;
  for (let i = 0; i < 320; i++) {
    const res = await api("/api/accounts/me", {
      headers: headers(account.data.token),
    });
    if (res.status === 429) {
      limited = true;
      break;
    }
    assert.equal(res.status, 200);
  }
  assert.equal(limited, true);

  // the limit is per account: another session is unaffected
  const other = await api("/api/accounts/me", {
    headers: headers(alice.data.token),
  });
  assert.equal(other.status, 200);
});

test("polling a DM thread does not use up the send limit", async () => {
  const a = await register("PollerA");
  const b = await register("PollerB");
  for (let i = 0; i < 125; i++) {
    const res = await api("/api/dm/PollerB", {
      headers: headers(a.data.token),
    });
    assert.equal(res.status, 200);
  }
  const sent = await api("/api/dm/PollerB", {
    method: "POST",
    headers: headers(a.data.token),
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(sent.status, 200);
  assert.equal(b.status, 200);
});

test("marking an unknown conversation read does not grow the user file", async () => {
  for (const other of ["NobodyOne", "NobodyTwo"]) {
    const res = await api("/api/dm-inbox/read/" + other, {
      method: "POST",
      headers: headers(alice.data.token),
      body: "{}",
    });
    assert.equal(res.status, 200);
  }
  const stored = JSON.parse(
    readFileSync(join(runtime, "database", "testalice.json"), "utf8"),
  );
  assert.equal(Object.hasOwn(stored.lastRead || {}, "nobodyone"), false);
  assert.equal(Object.hasOwn(stored.lastRead || {}, "nobodytwo"), false);
});

test("TMDB passthrough cannot climb out of the API base path", async () => {
  const res = await fetch(base + "/api/tmdb/x%2F..%2F..%2Fv1%2Fmodels");
  assert.equal(res.status, 400);
});

test("TMDB rejecting the server key is a 502, not a 401", async () => {
  const res = await api("/api/tmdb/search/badkey?query=x");
  assert.equal(res.status, 502);
  assert.match(res.data.error, /misconfigured/);
});

test("AI upstream auth errors are reported as server misconfiguration", async () => {
  for (const stream of [false, true]) {
    const res = await api("/api/ai/chat", {
      method: "POST",
      headers: headers(alice.data.token),
      body: JSON.stringify({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "upstream-401" }],
        stream,
      }),
    });
    assert.equal(res.status, 502);
    assert.match(res.data.error, /AI service misconfigured/);
  }
  const busy = await api("/api/ai/chat", {
    method: "POST",
    headers: headers(alice.data.token),
    body: JSON.stringify({
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "upstream-429" }],
    }),
  });
  assert.equal(busy.status, 429);
  assert.match(busy.data.error, /busy/);
});

test("DM sends are limited per account, not per shared IP", async () => {
  const noisy = await register("DmNoisy");
  const quiet = await register("DmQuiet");
  const send = (from, to, message) =>
    api("/api/dm/" + to, {
      method: "POST",
      headers: headers(from.data.token),
      body: JSON.stringify({ message }),
    });
  let limited = false;
  for (let i = 0; i < 65; i++) {
    const res = await send(noisy, "DmQuiet", "msg " + i);
    if (res.status === 429) {
      limited = true;
      break;
    }
    assert.equal(res.status, 200);
  }
  assert.equal(limited, true);
  // another account behind the same IP is unaffected
  assert.equal((await send(quiet, "DmNoisy", "hi")).status, 200);
});

function login(username, password, ip) {
  return api("/api/accounts/login", {
    method: "POST",
    headers: { ...headers(), "X-Forwarded-For": ip },
    body: JSON.stringify({ username, password }),
  });
}

test("failed logins from one IP cannot lock the account out elsewhere", async () => {
  let limited = false;
  for (let i = 0; i < 12; i++) {
    const res = await login("TestAlice", "wrong-password", "203.0.113.7");
    if (res.status === 429) {
      limited = true;
      break;
    }
    assert.equal(res.status, 401);
  }
  assert.equal(limited, true);
  // even the right password is refused from the attacking IP
  const blocked = await login(
    "TestAlice",
    "local-test-password",
    "203.0.113.7",
  );
  assert.equal(blocked.status, 429);
  const victim = await login(
    "TestAlice",
    "local-test-password",
    "198.51.100.20",
  );
  assert.equal(victim.status, 200);
});

test("one IP cannot spray failed logins across many usernames", async () => {
  let limited = false;
  for (let i = 0; i < 55; i++) {
    const res = await login("Spray" + i, "wrong-password", "203.0.113.8");
    if (res.status === 429) {
      limited = true;
      break;
    }
    assert.equal(res.status, 401);
  }
  assert.equal(limited, true);
  const other = await login("Spray0", "wrong-password", "198.51.100.21");
  assert.equal(other.status, 401);
});

test("new passwords need 6 characters but old short ones can still log in", async () => {
  const res = await api("/api/accounts/register", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      username: "ShortPassword",
      password: "12345",
      deviceId: device(),
    }),
  });
  assert.equal(res.status, 400);
  // a 4-character password is a valid login format (wrong, not malformed)
  const old = await login("TestAlice", "abcd", "198.51.100.22");
  assert.equal(old.status, 401);
});

test("presence reports online accounts and clears on logout", async () => {
  const a = await register("PresenceA");
  const b = await register("PresenceB");
  const beat = await api("/api/presence", {
    method: "POST",
    headers: { Authorization: "Bearer " + a.data.token },
  });
  assert.equal(beat.status, 200);

  const ask = () =>
    api("/api/presence?users=PresenceA,NoSuchPerson", {
      headers: headers(b.data.token),
    });
  let res = await ask();
  assert.equal(res.status, 200);
  assert.equal(res.data.users.presencea.online, true);
  assert.equal(typeof res.data.users.presencea.lastSeen, "number");
  assert.equal(Object.hasOwn(res.data.users, "nosuchperson"), false);

  const inbox = await api("/api/dm/PresenceA", {
    method: "POST",
    headers: headers(b.data.token),
    body: JSON.stringify({ message: "you there?" }),
  });
  assert.equal(inbox.status, 200);
  const convos = await api("/api/dm-inbox", { headers: headers(b.data.token) });
  assert.equal(convos.data.conversations[0].online, true);

  await api("/api/accounts/logout", {
    method: "POST",
    headers: { Authorization: "Bearer " + a.data.token },
  });
  res = await ask();
  assert.equal(res.data.users.presencea.online, false);

  const anon = await api("/api/presence?users=PresenceA");
  assert.equal(anon.status, 401);
});

test("group chats: create, message, unread, add, leave and account deletion", async () => {
  const a = await register("GroupA");
  const b = await register("GroupB");
  const c = await register("GroupC");
  const d = await register("GroupD");
  const post = (who, path, body) =>
    api(path, {
      method: "POST",
      headers: headers(who.data.token),
      body: JSON.stringify(body || {}),
    });

  assert.equal((await post(a, "/api/groups", { members: [] })).status, 400);
  assert.equal(
    (await post(a, "/api/groups", { members: ["GroupB", "NoSuchUser"] }))
      .status,
    404,
  );

  const created = await post(a, "/api/groups", {
    name: "  squad   chat ",
    members: ["GroupB", "groupc", "GroupA"],
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.name, "squad chat");
  const path = "/api/groups/" + created.data.id;

  const info = await api(path + "/info", { headers: headers(b.data.token) });
  assert.deepEqual(
    info.data.members.map((m) => m.username),
    ["GroupA", "GroupB", "GroupC"],
  );

  assert.equal((await post(a, path, { message: "hi all" })).status, 200);
  assert.equal((await post(a, path, { message: "  " })).status, 400);

  let inbox = await api("/api/dm-inbox", { headers: headers(b.data.token) });
  let entry = inbox.data.conversations.find((x) => x.group === created.data.id);
  assert.equal(entry.with, "squad chat");
  assert.equal(entry.members, 3);
  assert.equal(entry.unread, 1);
  assert.equal(entry.lastMessage, "GroupA: hi all");

  const msgs = await api(path, { headers: headers(b.data.token) });
  assert.equal(msgs.data.at(-1).message, "hi all");
  assert.equal(msgs.data[0].system, true);
  await post(b, path + "/read", { through: msgs.data.at(-1).time });
  inbox = await api("/api/dm-inbox", { headers: headers(b.data.token) });
  entry = inbox.data.conversations.find((x) => x.group === created.data.id);
  assert.equal(entry.unread, 0);

  // outsiders can't read, post or add themselves
  assert.equal(
    (await api(path, { headers: headers(d.data.token) })).status,
    404,
  );
  assert.equal((await post(d, path, { message: "let me in" })).status, 404);
  assert.equal(
    (await post(d, path + "/members", { username: "GroupD" })).status,
    404,
  );

  assert.equal(
    (await post(b, path + "/members", { username: "GroupD" })).status,
    200,
  );
  assert.equal(
    (await post(b, path + "/members", { username: "GroupD" })).status,
    400,
  );
  assert.equal(
    (await api(path, { headers: headers(d.data.token) })).status,
    200,
  );

  assert.equal((await post(d, path + "/leave")).status, 200);
  assert.equal(
    (await api(path, { headers: headers(d.data.token) })).status,
    404,
  );
  assert.equal((await post(d, path + "/leave")).status, 404);

  // deleting an account removes it from its groups and hands over ownership
  const deleted = await api("/api/accounts/delete", {
    method: "DELETE",
    headers: headers(a.data.token),
    body: "{}",
  });
  assert.equal(deleted.status, 200);
  const after = await api(path + "/info", { headers: headers(c.data.token) });
  assert.deepEqual(
    after.data.members.map((m) => m.username),
    ["GroupB", "GroupC"],
  );
  assert.equal(after.data.owner, "GroupB");
  const log = await api(path, { headers: headers(c.data.token) });
  assert.equal(log.data.at(-1).message, "deleted their account");

  // the last member leaving removes the group file
  await post(b, path + "/leave");
  await post(c, path + "/leave");
  assert.equal(
    existsSync(join(runtime, "database", "groups", created.data.id + ".json")),
    false,
  );
});

test("stamped css/js are cached for a year, everything else briefly", async () => {
  const cache = async (path) => {
    const res = await fetch(base + path);
    await res.arrayBuffer();
    return [res.status, res.headers.get("cache-control")];
  };
  const year = "public, max-age=31536000, immutable";
  const short = "public, max-age=600, stale-while-revalidate=604800";
  assert.deepEqual(await cache("/js/site-core.js?v=20261101.1"), [200, year]);
  assert.deepEqual(await cache("/css/themes.css?v=1"), [200, year]);
  assert.deepEqual(await cache("/js/site-core.js"), [200, short]);
  // a 404 must not stick for a year if the file shows up later
  const [status, missing] = await cache("/js/no-such-file.js?v=1");
  assert.equal(status, 404);
  assert.notEqual(missing, year);
  for (const path of ["/v/r/no-file.js?v=1", "/assets/games/no-file.html", "/assets/games/Build/no-file.wasm.br"]) {
    assert.deepEqual(await cache(path), [404, "no-store"], path);
  }
});

test("async account writes preserve sessions while DMs and authentication run concurrently", { timeout: 10000 }, async () => {
  const [a, b, c] = await Promise.all(["AsyncAccountA", "AsyncAccountB", "AsyncAccountC"].map((name) => register(name, device(), "198.51.100.80")));
  for (const account of [a, b, c]) assert.equal(account.status, 200);
  const signins = Array.from({ length: 4 }, () => api("/api/accounts/login", {
    method: "POST", headers: { ...headers(), "X-Forwarded-For": "198.51.100.80" },
    body: JSON.stringify({ username: "AsyncAccountA", password: "local-test-password" }),
  }));
  const sends = Array.from({ length: 12 }, (_, i) => api("/api/dm/" + (i % 2 ? "AsyncAccountB" : "AsyncAccountC"), {
    method: "POST", headers: headers(a.data.token), body: JSON.stringify({ message: `concurrent-${i}` }),
  }));
  const polls = Array.from({ length: 12 }, () => api("/api/accounts/me", { headers: headers(a.data.token) }));
  const results = await Promise.all([...signins, ...sends, ...polls]);
  for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.data));
  const record = JSON.parse(readFileSync(join(runtime, "database", "asyncaccounta.json"), "utf8"));
  assert.equal(Object.keys(record.sessions).length, 5);
  assert.equal(record.dms.asyncaccountb.length, 6);
  assert.equal(record.dms.asyncaccountc.length, 6);
  for (const account of [b, c]) {
    const thread = await api("/api/dm/AsyncAccountA", { headers: headers(account.data.token) });
    assert.equal(thread.data.length, 6);
  }
  assert.equal((await api("/api/accounts/logout-others", { method: "POST", headers: headers(a.data.token), body: "{}" })).status, 200);
  for (const result of results.slice(0, 4)) {
    assert.equal((await api("/api/accounts/me", { headers: headers(result.data.token) })).status, 401);
  }
  assert.equal(readdirSync(join(runtime, "database")).some((name) => name.endsWith(".tmp")), false);
});

test("async stale-device cleanup still permits only one replacement registration", async () => {
  const fingerprint = device();
  const ip = "198.51.100.82";
  const original = await register("AsyncStaleDevice", fingerprint, ip);
  assert.equal(original.status, 200);
  rmSync(join(runtime, "database", "asyncstaledevice.json"));
  const replacements = await Promise.all([
    register("AsyncReplacementA", fingerprint, ip),
    register("AsyncReplacementB", fingerprint, ip),
  ]);
  assert.deepEqual(replacements.map((result) => result.status).sort(), [200, 403]);
  const winner = replacements.find((result) => result.status === 200);
  const me = await api("/api/accounts/me", { headers: headers(winner.data.token) });
  assert.equal(me.status, 200);
  assert.equal(me.data.username, winner.data.username);
});

test("async group writes retain concurrent messages and cannot resurrect a deleted member", { timeout: 10000 }, async () => {
  const [a, b, victim] = await Promise.all(["AsyncGroupA", "AsyncGroupB", "AsyncGroupGone"].map((name) => register(name, device(), "198.51.100.81")));
  for (const account of [a, b, victim]) assert.equal(account.status, 200);
  const post = (who, path, body) => api(path, { method: "POST", headers: headers(who.data.token), body: JSON.stringify(body) });
  const created = await post(a, "/api/groups", { members: ["AsyncGroupB"] });
  assert.equal(created.status, 200);
  const path = "/api/groups/" + created.data.id;
  assert.equal((await post(a, path + "/members", { username: "AsyncGroupA" })).status, 400);
  const sends = Array.from({ length: 16 }, (_, i) => post(i % 2 ? a : b, path, { message: `group-${i}` }));
  const polls = Array.from({ length: 8 }, () => api("/api/dm-inbox", { headers: headers(b.data.token) }));
  for (const result of await Promise.all([...sends, ...polls])) assert.equal(result.status, 200, JSON.stringify(result.data));
  const messages = (await api(path, { headers: headers(b.data.token) })).data;
  assert.equal(messages.length, 17);
  for (let i = 1; i < messages.length; i++) assert.ok(messages[i].time > messages[i - 1].time);
  assert.equal((await api(path + "?after=" + messages[8].time, { headers: headers(b.data.token) })).data.length, 8);
  const [added, another, dm, deleted] = await Promise.all([
    post(a, path + "/members", { username: "AsyncGroupGone" }),
    post(a, "/api/groups", { members: ["AsyncGroupGone"] }),
    post(a, "/api/dm/AsyncGroupGone", { message: "racing deletion" }),
    api("/api/accounts/delete", { method: "DELETE", headers: headers(victim.data.token), body: "{}" }),
  ]);
  assert.ok([200, 404].includes(added.status));
  assert.ok([200, 404].includes(another.status));
  assert.ok([200, 404, 409].includes(dm.status));
  assert.equal(deleted.status, 200);
  assert.equal(existsSync(join(runtime, "database", "asyncgroupgone.json")), false);
  const owner = JSON.parse(readFileSync(join(runtime, "database", "asyncgroupa.json"), "utf8"));
  assert.equal(owner.dms.asyncgroupgone, undefined);
  const groupdir = join(runtime, "database", "groups");
  for (const file of readdirSync(groupdir).filter((name) => name.endsWith(".json"))) {
    const group = JSON.parse(readFileSync(join(groupdir, file), "utf8"));
    assert.equal(group.members.includes("asyncgroupgone"), false);
  }
  assert.equal(readdirSync(groupdir).some((name) => name.endsWith(".tmp")), false);
});


test("shared-memory player headers are opt-in", async () => {
  const isolated = await fetch(base + "/load.html?game=casual&isolated=1");
  assert.equal(isolated.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(isolated.headers.get("cross-origin-embedder-policy"), "require-corp");
  const normal = await fetch(base + "/load.html?game=casual");
  assert.equal(normal.headers.get("cross-origin-embedder-policy"), null);
});
