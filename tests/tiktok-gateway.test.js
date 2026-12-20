import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import {
  COOKIE_PATH,
  CookieJar,
  RedirectCookies,
  toBrowserSetCookie,
} from "../lib/tiktok-cookies.js";
import {
  createTikTokGateway,
  handleTikTokRequest,
  injectClient,
  isTikTokNavPath,
  isTikTokRequest,
  rewriteAbsoluteUrls,
  rewriteRootRelativeAttributes,
  TIKTOK_BASE,
  TIKTOK_NAV_COOKIE,
} from "../lib/tiktok-gateway.js";

const site = (file) =>
  readFileSync(new URL("../public/" + file, import.meta.url), "utf8");

// Native fetch replaces Host in current Node releases; use raw HTTP to test
// virtual-host routing without changing DNS or contacting a public hostname.
function fetchHost(url, { headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: new Headers(res.headers), text: async () => Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function gatewayFixture(t, handler, options = {}) {
  const upstream = createServer(handler);
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const port = upstream.address().port;
  const gateway = createTikTokGateway({
    ...options,
    resolveTarget: async raw => {
      const url = new URL(raw);
      if (url.protocol !== "http:" || !url.hostname.endsWith(".test") || url.port !== String(port))
        throw new Error("Unexpected fixture URL");
      return { url, addresses: [{ address: "127.0.0.1", family: 4 }] };
    },
  });
  const server = createServer((req, res) => {
    if (!gateway.handleRequest(req, res)) res.end("primary site");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`, gateway, port,
    pathFor: path => "/tiktok/tt?url=" + encodeURIComponent(`http://fixture.test:${port}${path}`),
  };
}

test("TikTok runs same-origin on mirrors, remaps Bunny self-targets, and strips Bunny headers", async t => {
  let seenHeaders = null;
  let seenUrl = null;
  const upstream = createServer((req, res) => {
    seenHeaders = req.headers;
    seenUrl = req.url;
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const port = upstream.address().port;
  const gateway = createTikTokGateway({
    resolveTarget: async raw => {
      const url = new URL(raw);
      if (url.hostname !== "www.tiktok.com") throw new Error("host not allowed");
      return {
        url: new URL(`http://127.0.0.1:${port}${url.pathname}${url.search}`),
        addresses: [{ address: "127.0.0.1", family: 4 }],
      };
    },
  });
  const server = createServer((req, res) => {
    if (!gateway.handleRequest(req, res)) res.end("primary site");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const bunny = {
    host: "144.91.64.65",
    "x-aetheris-delivery": "bunny",
    "cdn-host": "fresh-byod.b-cdn.net",
    "cdn-requestcountrycode": "US",
    "x-forwarded-proto": "https",
  };
  const res = await fetchHost(
    base + "/tiktok/tt?url=" + encodeURIComponent("https://fresh-byod.b-cdn.net/ttwid/check/?a=1"),
    { headers: bunny },
  );
  assert.equal(res.status, 200);
  assert.equal(seenUrl, "/ttwid/check/?a=1");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("cdn-cache-control"), "no-store");
  assert.equal(seenHeaders["x-aetheris-delivery"], undefined);
  assert.equal(seenHeaders["cdn-host"], undefined);
  assert.equal(seenHeaders["cdn-requestcountrycode"], undefined);

  const client = await fetchHost(base + "/tiktok/tt-client.js", { headers: bunny });
  assert.equal(client.status, 200);
  assert.equal(client.headers.get("cdn-cache-control"), "no-store");
  assert.doesNotMatch(site("tiktok.html"), /tiktok-config\.js|TIKTOK_RELAY_ORIGIN/);
});

test("redirects apply scoped cookie changes only within the current request", async t => {
  const seen = [];
  const { base, port, pathFor } = await gatewayFixture(t, (req, res) => {
    seen.push([req.url, req.headers.cookie?.split("; ").sort() || []]);
    if (req.url === "/start") {
      res.writeHead(302, { location: "/stage/one", "set-cookie": [
        "pref=fresh; Path=/; HttpOnly", "gone=; Path=/; Max-Age=0",
        "family=shared; Domain=.fixture.test; Path=/", "narrow=stage; Path=/stage", "short=1; Path=/",
      ] });
    } else if (req.url === "/stage/one") {
      res.writeHead(302, { location: "/stage-two", "set-cookie": "short=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT" });
    } else if (req.url === "/stage-two") {
      res.writeHead(302, { location: `http://child.fixture.test:${port}/child` });
    } else if (req.url === "/child") {
      res.writeHead(302, { location: `http://other.test:${port}/finish` });
    } else res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  const response = await fetch(base + pathFor("/start"), {
    headers: { cookie: "site=private; aetheris_tt=1; aetheris_tt_pref=old; aetheris_tt_gone=old" },
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(response.headers.getSetCookie().map(value => value.split(";")[0]), [
    "aetheris_tt_pref=fresh", "aetheris_tt_gone=", "aetheris_tt_family=shared",
    "aetheris_tt_narrow=stage", "aetheris_tt_short=1", "aetheris_tt_short=",
  ]);
  await (await fetch(base + pathFor("/independent"))).text();
  assert.deepEqual(seen, [
    ["/start", ["gone=old", "pref=old"]],
    ["/stage/one", ["family=shared", "narrow=stage", "pref=fresh", "short=1"]],
    ["/stage-two", ["family=shared", "pref=fresh"]],
    ["/child", ["family=shared"]], ["/finish", []], ["/independent", []],
  ]);
});

test("redirect cookies respect default paths, Secure and the setting host", () => {
  const changes = new RedirectCookies();
  changes.record([
    "pref=fresh; Secure; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "foreign=x; Domain=.other.test; Path=/", "suffix=x; Domain=.test; Path=/",
  ], new URL("https://fixture.test/area/start"));
  const header = href => changes.apply("kept=1", new URL(href));
  assert.equal(header("https://fixture.test/area/next"), "kept=1; pref=fresh");
  assert.equal(header("http://fixture.test/area/next"), "kept=1");
  assert.equal(header("https://fixture.test/elsewhere"), "kept=1");
  assert.equal(header("https://other.test/area/next"), "kept=1");
});

test("redirect replacements and deletions respect paths and prefer more specific cookies", () => {
  const changes = new RedirectCookies();
  const source = new URL("https://fixture.test/login/start");
  const header = path => changes.apply("sid=initial", new URL(path, source));
  changes.record(["sid=step; Path=/login"], source);
  assert.equal(header("/feed"), "sid=initial");
  assert.equal(header("/login/check"), "sid=step");
  changes.record(["sid=; Max-Age=0; Path=/login"], source);
  assert.equal(header("/feed"), "sid=initial");
  assert.equal(header("/login/check"), "");
  changes.record(["sid=root; Path=/", "sid=step; Path=/login"], source);
  assert.equal(header("/login/check"), "sid=step; sid=root");
  assert.equal(header("/feed"), "sid=root");
  assert.equal(header("https://other.test/login"), "");
});

test("query responses stay out of CDN caches while the gateway reuses JS by full URL", async t => {
  const hits = [];
  const { base, pathFor } = await gatewayFixture(t, (req, res) => {
    hits.push(req.url);
    for (const key of ["cache-control", "cdn-cache-control", "cloudflare-cdn-cache-control", "surrogate-control"])
      res.setHeader(key, "public, max-age=3600");
    res.setHeader("expires", "Thu, 01 Jan 2037 00:00:00 GMT");
    if (req.headers.range) {
      res.writeHead(206, { "content-type": "video/mp4", "content-range": "bytes 1-2/4" });
      res.end("bc");
    } else if (req.url === "/sniff") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("a\0b");
    } else {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end(JSON.stringify(req.url));
    }
  });
  async function get(path, options) {
    const response = await fetch(base + path, options);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("cdn-cache-control"), "no-store");
    for (const key of ["expires", "cloudflare-cdn-cache-control", "surrogate-control"])
      assert.equal(response.headers.has(key), false);
    return response;
  }
  const js = pathFor("/bundle.js?v=1");
  assert.equal(await (await get(js)).json(), "/bundle.js?v=1");
  const cached = await get(js + "&referer=" + encodeURIComponent("http://fixture.test/elsewhere"));
  assert.equal(cached.headers.get("x-tt-cache"), "hit");
  assert.equal(await cached.json(), "/bundle.js?v=1");
  assert.equal(await (await get(pathFor("/bundle.js?v=2"))).json(), "/bundle.js?v=2");
  const range = await get(pathFor("/movie"), { headers: { range: "bytes=1-2" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), "bytes 1-2/4");
  assert.equal(await range.text(), "bc");
  assert.equal(await (await get(pathFor("/sniff"))).text(), "a\0b");
  assert.deepEqual(hits, ["/bundle.js?v=1", "/bundle.js?v=2", "/movie", "/sniff"]);
});

// Run the injected hook against synthetic DOM events, cookies and media state.
function clientFixture({ cookies = new Map(), BroadcastChannel, origin = "https://site.example" } = {}) {
  const events = {}, timers = {};
  let mutations;
  class Document {
    get cookie() { return [...cookies].map(([key, value]) => `${key}=${value}`).join("; "); }
    set cookie(raw) {
      const [key, value] = raw.split(";")[0].split("=");
      if (raw.includes("Max-Age=0")) cookies.delete(key);
      else cookies.set(key, value);
    }
    addEventListener(type, fn) { events[type] = fn; }
    querySelector(selector) { return selector === "video" ? this.video : null; }
  }
  const location = new URL(origin + "/foryou");
  const window = {
    location, BroadcastChannel, __TT_TARGET__: "https://www.tiktok.com/foryou?lang=en",
    addEventListener: (type, fn) => { events[type] = fn; },
  };
  window.parent = window;
  const document = Object.assign(new Document(), { defaultView: window, readyState: "complete", body: { innerText: "" } });
  vm.runInNewContext(site("js/tiktok-client.js"), {
    window, location, document, Document, URL, navigator: {}, history: {}, XMLHttpRequest: class {},
    MutationObserver: class { constructor(fn) { mutations = fn; } observe() {} },
    setInterval: (fn, ms) => { timers[ms] = fn; },
  });
  return { window, document, timers, events, mutations };
}

function feedFixture() {
  const timers = {};
  const storage = new Map();
  const child = clientFixture({ origin: "https://site.example" });
  const frame = { contentWindow: child.window, contentDocument: child.document };
  let reloads = 0;
  child.window.location.reload = () => { reloads++; };
  Object.defineProperty(frame, "src", { get: () => "", set: () => { reloads++; } });
  const context = {
    window: {},
    document: { getElementById: () => frame },
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    location: { origin: "https://site.example" }, setInterval: (fn, ms) => { timers[ms] = fn; }, URL,
  };
  const scripts = [...site("tiktok.html").matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
  vm.runInNewContext(scripts.at(-1)[1], context);
  return {
    child, storage, tick: timers[3000],
    get reloads() { return reloads; },
  };
}

test("a pending same-origin feed retains its retry budget until video is ready", () => {
  const feed = feedFixture();
  const doc = feed.child.document;
  function fail() {
    doc.video = null;
    doc.body.innerText = "Something went wrong";
    feed.tick();
  }
  for (let i = 0; i < 4; i++) {
    fail();
    doc.readyState = "loading";
    feed.tick();
    doc.readyState = "complete";
    doc.body.innerText = "";
    feed.tick();
    doc.video = { readyState: 1 };
    feed.tick();
  }
  assert.equal(feed.reloads, 3, "initial navigation plus two retries");
  assert.equal(feed.storage.get("tiktok-feed-retries"), "2");
  doc.video.readyState = 2;
  feed.tick();
  assert.equal(feed.storage.has("tiktok-feed-retries"), false);
  fail();
  assert.equal(feed.reloads, 4, "a later failure can retry again");
});

test("the marker survives another tab closing and is restored on back navigation", () => {
  const cookies = new Map(), channels = new Set();
  class BroadcastChannel {
    constructor() { channels.add(this); }
    postMessage(data) {
      for (const peer of channels) if (peer !== this) peer.onmessage({ data });
    }
    close() { channels.delete(this); }
  }
  const first = clientFixture({ cookies, BroadcastChannel });
  const second = clientFixture({ cookies, BroadcastChannel });
  second.events.pagehide({ persisted: false });
  assert.equal(cookies.get(TIKTOK_NAV_COOKIE), "1");
  first.events.pagehide({ persisted: true });
  assert.equal(cookies.has(TIKTOK_NAV_COOKIE), false);
  assert.equal(channels.size, 0);
  first.events.pageshow({ persisted: true });
  assert.equal(cookies.get(TIKTOK_NAV_COOKIE), "1");
  assert.equal(first.document.cookie, "", "the hook keeps the marker private");
  cookies.clear();
  first.events.visibilitychange();
  assert.equal(cookies.get(TIKTOK_NAV_COOKIE), "1");
  cookies.clear();
  first.events.submit({ target: { action: "/search", getAttribute: () => "/search" } });
  assert.equal(cookies.get(TIKTOK_NAV_COOKIE), "1");
});

test("the gateway only claims its /tiktok subtree", () => {
  assert.equal(TIKTOK_BASE, "/tiktok");
  assert.equal(isTikTokRequest("/tiktok"), true);
  assert.equal(isTikTokRequest("/tiktok/"), true);
  assert.equal(isTikTokRequest("/tiktok/tt?url=x"), true);
  assert.equal(isTikTokRequest("/tiktok/foryou"), true);
  assert.equal(isTikTokRequest("/tiktok.html"), false);
  assert.equal(isTikTokRequest("/tiktokish/tt"), false);
  assert.equal(isTikTokRequest("/api/accounts/me"), false);
});

test("TikTok navigation paths are recognized without swallowing site routes", () => {
  for (const path of [
    "/foryou",
    "/following",
    "/@user",
    "/video/123",
    "/search?q=cats",
    "/live",
    "/404?fromUrl=/foryou",
  ])
    assert.equal(isTikTokNavPath(path), true, path);
  for (const path of [
    "/",
    "/index.html",
    "/movies.html",
    "/api/accounts/me",
    "/tiktok.html",
    "/tiktok/tt",
    "/assets/images/icon.png",
  ])
    assert.equal(isTikTokNavPath(path), false, path);
  assert.equal(TIKTOK_NAV_COOKIE, "aetheris_tt");
});

test("absolute TikTok URLs are mapped under /tiktok, external URLs are not", () => {
  const referer = "https://www.tiktok.com/foryou";
  const out = rewriteAbsoluteUrls(
    "a https://www.tiktok.com/api/post/?a=1 b https://example.com/z c //www.tiktok.com/@user",
    referer,
  );
  assert.equal(out.includes("/tiktok/tt?url="), true);
  assert.equal(out.includes("https://example.com/z"), true);
  assert.equal(
    out.includes(
      "/tiktok/tt?url=" +
        encodeURIComponent("https://www.tiktok.com/@user") +
        "&referer=" +
        encodeURIComponent(referer) +
        "&tt=1",
    ),
    true,
  );
});

test("JS API paths keep their upstream form so signatures stay valid", () => {
  const source = 'fetch("https://www.tiktok.com/api/recommend/item_list/?a=1")';
  const out = rewriteAbsoluteUrls(source, "https://www.tiktok.com/foryou", true);
  assert.equal(out, source);
});

test("root-relative assets stay inside the gateway subtree", () => {
  const out = rewriteRootRelativeAttributes(
    '<script src="/static/app.js"></script><link rel="stylesheet" href="/app.css"><a href="/@user">u</a><form action="/login"></form><img data-src="/img/a.png"><a href="https://example.com/x">e</a>',
  );
  assert.match(out, /src="\/tiktok\/static\/app\.js"/);
  assert.match(out, /href="\/tiktok\/app\.css"/);
  // Anchors and forms are mapped by the client hook, not rewritten here; the
  // SPA router must keep seeing /@user and /login in location.pathname.
  assert.match(out, /<a href="\/@user">/);
  assert.match(out, /action="\/login"/);
  assert.match(out, /data-src="\/tiktok\/img\/a\.png"/);
  assert.match(out, /href="https:\/\/example\.com\/x"/);
  // Already-gateway URLs are left alone.
  assert.equal(
    rewriteRootRelativeAttributes('src="/tiktok/tt?url=x"'),
    'src="/tiktok/tt?url=x"',
  );
});

test("the client observer keeps server-prefixed assets on the masked route", () => {
  const { mutations, window } = clientFixture();
  for (const [tag, attr, path] of [
    ["link", "href", "/app.css"], ["img", "src", "/image.png"], ["video", "src", "/clip.mp4?v=1"],
  ]) {
    const html = rewriteRootRelativeAttributes(`<${tag} ${attr}="${path}">`);
    const value = html.split('"')[1];
    const node = { nodeType: 1, tagName: tag.toUpperCase(), getAttribute: () => value };
    let writes = 0;
    Object.defineProperty(node, attr, { get: () => value, set: () => { writes++; } });
    mutations([{ addedNodes: [node] }]);
    assert.equal(writes, 0, `do not restart ${tag} loads`);
    assert.equal(node[attr], "/tiktok" + path);
    assert.equal(window.__ttProxify(node[attr]), node[attr]);
  }
  const base = rewriteAbsoluteUrls("https://sf16.ttwstatic.com/static/", window.__TT_TARGET__);
  const chunk = new URL(window.__ttProxify(base + "app.js"), window.location);
  assert.equal(chunk.searchParams.get("url"), "https://sf16.ttwstatic.com/static/app.js");
});

test("HTML injection loads the client from /tiktok and sets the upstream target", () => {
  const html = injectClient(
    "<html><head><link rel=\"preconnect\" href=\"https://sf16.ttwstatic.com\"><title>x</title></head><body></body></html>",
    "https://www.tiktok.com/foryou",
  );
  assert.match(html, /src="\/tiktok\/tt-client\.js"/);
  assert.match(html, /window\.__TT_TARGET__="https:\/\/www\.tiktok\.com\/foryou"/);
  assert.equal(html.includes("preconnect"), false);
});

test("TikTok cookies are namespaced and downgraded for plain HTTP", () => {
  const plain = toBrowserSetCookie(
    "sid=1; Domain=.tiktok.com; Path=/; Secure; SameSite=None; HttpOnly",
    { secure: false },
  );
  assert.match(plain, /^aetheris_tt_sid=1/);
  assert.equal(plain.includes("Domain="), false);
  assert.match(plain, /Path=\//);
  assert.equal(plain.includes("Secure"), false);
  assert.match(plain, /SameSite=Lax/);
  assert.match(plain, /HttpOnly/);

  const tls = toBrowserSetCookie("sid=1; Path=/api; SameSite=None", {
    secure: true,
  });
  assert.match(tls, /^aetheris_tt_sid=1/);
  assert.match(tls, /Path=\//);
  assert.match(tls, /SameSite=None/);
  assert.match(tls, /Secure/);
});

test("the server-side jar withholds cookies from hosts they were not minted for", () => {
  const jar = new CookieJar();
  jar.record(
    ["sid=secret; Domain=.tiktok.com; Path=/", "ttwid=cdn; Domain=.tiktokcdn.com; Path=/"],
    "www.tiktok.com",
  );
  assert.equal(
    jar.filter("aetheris_tt_sid=secret; aetheris_tt_ttwid=cdn", "www.tiktok.com"),
    "sid=secret",
  );
  assert.equal(
    jar.filter(
      "aetheris_tt_sid=secret; aetheris_tt_ttwid=cdn",
      "v16-webapp-prime.tiktok.com",
    ),
    "sid=secret",
  );
  assert.equal(
    jar.filter(
      "aetheris_tt_sid=secret; aetheris_tt_ttwid=cdn",
      "sf16-website-login.tiktokcdn.com",
    ),
    "ttwid=cdn",
  );
  // Unprefixed site cookies (and the navigation marker) never go upstream.
  assert.equal(
    jar.filter("site_session=1; aetheris_tt=1; other=1", "example.com"),
    "",
  );
  // An unknown prefixed cookie is a JS-written TikTok cookie; strip the prefix.
  assert.equal(
    jar.filter("aetheris_tt_newcookie=1", "www.tiktok.com"),
    "newcookie=1",
  );
});

test("cookie deletion removes the learned scope", () => {
  const jar = new CookieJar();
  jar.record(["sid=1; Domain=.tiktok.com; Path=/"], "www.tiktok.com");
  jar.record(["sid=; Domain=.tiktok.com; Path=/; Max-Age=0"], "www.tiktok.com");
  // Deleted means "unknown", so the prefixed value still passes through.
  assert.equal(jar.filter("aetheris_tt_sid=1", "www.tiktok.com"), "sid=1");
});

async function withGateway(fn) {
  const server = createServer((req, res) => {
    if (handleTikTokRequest(req, res)) return;
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not the gateway");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the gateway serves its client hook and points its root at the area", async () => {
  await withGateway(async (base) => {
    const root = await fetch(base + "/tiktok/", { redirect: "manual" });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/tiktok.html");

    const client = await fetch(base + "/tiktok/tt-client.js");
    assert.equal(client.status, 200);
    assert.match(client.headers.get("content-type"), /javascript/);
    const source = await client.text();
    assert.match(source, /var BASE = "\/tiktok"/);
    assert.match(source, /COOKIE_PATH/);
  });
});

test("the gateway rejects non-TikTok targets before any network call", async () => {
  await withGateway(async (base) => {
    const blocked = await fetch(
      base + "/tiktok/tt?url=" + encodeURIComponent("https://example.com/"),
    );
    assert.equal(blocked.status, 403);
    assert.match(await blocked.text(), /host not allowed/);

    const port = await fetch(
      base +
        "/tiktok/tt?url=" +
        encodeURIComponent("https://www.tiktok.com:8080/"),
    );
    assert.equal(port.status, 403);
    assert.match(await port.text(), /port not allowed/);

    const options = await fetch(base + "/tiktok/tt", { method: "OPTIONS" });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get("access-control-allow-origin"), "*");
  });
});

test("root navigation redirects into /tiktok only while the marker is set", async () => {
  await withGateway(async (base) => {
    const noMarker = await fetch(base + "/foryou", { redirect: "manual" });
    assert.equal(noMarker.status, 404);

    const marked = await fetch(base + "/foryou?lang=en", {
      redirect: "manual",
      headers: { Cookie: TIKTOK_NAV_COOKIE + "=1" },
    });
    assert.equal(marked.status, 302);
    const location = marked.headers.get("location");
    assert.match(location, /^\/tiktok\/tt\?url=/);
    assert.equal(
      new URL(location, base).searchParams.get("url"),
      "https://www.tiktok.com/foryou?lang=en",
    );

    // A real site page is never claimed just because the marker is present.
    const sitePage = await fetch(base + "/movies.html", {
      redirect: "manual",
      headers: { Cookie: TIKTOK_NAV_COOKIE + "=1" },
    });
    assert.equal(sitePage.status, 404);
  });
});

test("the site exposes TikTok as a nav page and a catalog card", () => {
  const nav = readFileSync(new URL("../views/app-shell.html", import.meta.url), "utf8");
  assert.match(nav, /data-page="tiktok"/);
  assert.match(nav, /assets\/images\/tiktok\.webp/);

  const sitejs = site("js/site-core.js");
  assert.match(sitejs, /tiktok: "tiktok\.html"/);

  const page = site("tiktok.html");
  assert.match(page, /\/tiktok\/tt\?url=/);
  assert.match(page, /id="tiktok-frame"/);
  assert.match(page, /Something went wrong/);

  const apps = JSON.parse(site("assets/data/apps.json"));
  const tiktok = apps.find((app) => app.id === "tiktok");
  assert.equal(tiktok.href, "/tiktok.html");
  assert.equal(tiktok.url, undefined);
  // Old /load.html?app=tiktok bookmarks hand off to the dedicated page.
  assert.match(site("js/load.js"), /location\.replace\(entry\.href\)/);
});

test("the gateway client masks navigations to real upstream paths", () => {
  const source = site("js/tiktok-client.js");
  assert.match(source, /var BASE = "\/tiktok"/);
  assert.match(source, /u\.pathname === "\/" \? "\/foryou" : u\.pathname/);
  assert.match(source, /GATE_RE/);
  assert.match(source, /attributes\.push\("Path=" \+ COOKIE_PATH\)/);
  assert.match(source, /var COOKIE_PATH = "\/"/);
  assert.match(source, /var COOKIE_PREFIX = "aetheris_tt_"/);
});

test("the injected client sets and clears the navigation marker", () => {
  const source = site("js/tiktok-client.js");
  assert.match(source, /var NAV_MARKER = "aetheris_tt"/);
  assert.match(source, /setnavmarker\(true\)/);
  assert.match(source, /pagehide/);
  assert.match(source, /Max-Age=0/);
  assert.match(source, /Path=\/; SameSite=Lax/);
});

test("the TikTok area is only the frame", () => {
  const page = site("tiktok.html");
  assert.match(page, /SITEPAGE_RE/);
  assert.match(page, /current\.pathname === "\/"/);
  assert.match(page, /id="tiktok-frame"/);
  assert.doesNotMatch(page, /tiktok-bar|tiktok-url|tiktok-reload|tiktok-open/);
});

test("the cookie path constant is root so masked paths can see the jar", () => {
  assert.equal(COOKIE_PATH, "/");
});
