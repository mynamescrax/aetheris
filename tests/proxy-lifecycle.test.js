import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { MessageChannel } from "node:worker_threads";

const source = fs.readFileSync(
  new URL("../public/js/scramjet-init.js", import.meta.url),
  "utf8",
);

test("CSS URL regex works without scoped modifiers and keeps other tokens case-sensitive", () => {
  const expression = /[uU][rR][lL]\(([^)]+)\)/g;
  for (const value of ["url(asset.png)", "URL(asset.png)", "uRl(asset.png)"]) {
    assert.equal([...value.matchAll(expression)][0][1], "asset.png");
  }
  const server = fs.readFileSync(
    new URL("../index.js", import.meta.url),
    "utf8",
  );
  assert.ok(server.includes('patchsource(raw, "(?i:url)", "[uU][rR][lL]"'));
});
test("new proxied iframes retain their embedding referrer without exposing cross-origin paths", () => {
  const server = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const core = fs.readFileSync(new URL("../node_modules/@mercuryworkshop/scramjet/dist/scramjet.js", import.meta.url), "utf8");
  const start = server.indexOf('    // A new iframe has no previous navigation');
  const patchStart = server.indexOf('    raw = patchsource(', start);
  const patchEnd = server.indexOf('\n    );', patchStart) + '\n    );'.length;
  assert.ok(start > 0 && patchEnd > patchStart);
  const trapStart = core.indexOf('e.Trap("Document.prototype.referrer"');
  const trapEnd = core.indexOf(',e.Proxy(', trapStart);
  assert.ok(trapStart >= 0 && trapEnd > trapStart);
  let getter;
  const context = {
    raw: core.slice(trapStart, trapEnd),
    patchsource(raw, old, replacement) { assert.ok(raw.includes(old)); return raw.replace(old, replacement); },
    e: {
      history: [], url: new URL("https://game.azgame.io/escape-road-city-2/"),
      unrewriteUrl: () => "https://aetheris.win/assets/games/erc2.html",
      Trap(_name, descriptor) { getter = descriptor.get; },
    },
    n: { xP: URL },
    o: { tV(url, target, policy) {
      assert.equal(policy, "strict-origin-when-cross-origin");
      return url.origin === target.origin ? url.href : url.origin + "/";
    } },
  };
  vm.runInNewContext(server.slice(patchStart, patchEnd), context);
  vm.runInNewContext(context.raw, context);
  assert.equal(getter({ get: () => "" }), "");
  assert.equal(getter({ get: () => "https://aetheris.win/~/sj/session/encoded" }), "https://aetheris.win/");
  context.e.history = [{ url: "https://game.azgame.io/previous", refererPolicy: "strict-origin-when-cross-origin" }, {}];
  assert.equal(getter({ get: () => { throw new Error("History should win"); } }), "https://game.azgame.io/previous");
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function bootstrap() {
  const worker = {};
  const context = {
    window: { isSecureContext: true },
    navigator: {
      userAgent: "Firefox",
      serviceWorker: {
        register: async () => {},
        controller: worker,
        ready: Promise.resolve({ active: worker }),
      },
    },
    document: new EventTarget(),
    location: {
      protocol: "https:",
      host: "example.com",
      origin: "https://example.com",
    },
    Aetheris: {
      storage: {
        getItem() {
          return null;
        },
      },
    },
    console: { warn() {} },
    AbortController,
    URL,
    setTimeout,
    clearTimeout,
    $scramjet: {},
    $scramjetController: {
      Controller: class {
        wait() {
          return Promise.resolve();
        }
        createFrame() {}
      },
    },
  };
  vm.runInNewContext(
    source.replace("import(path +", "mockImport(path +").replace(
      "window.aetherisProxy = {",
      `window.internals = {
    create: createtransport,
    setFactory: function(factory) { createtransport = factory; },
    setActive: function(transport) { activetransport = transport; },
    active: function() { return activetransport; },
    install: installtransportfailover,
    wait: waitforserviceworker,
    installSaves: installlocalsaves,
    installLocalFetch: servelocally,
    probe: probetransport
  }; window.aetherisProxy = {`,
    ),
    context,
  );
  return context;
}

test("a loaded script missing its runtime is replaced on retry", async () => {
  const c = bootstrap();
  delete c.$scramjet;
  let tag, attempts = 0;
  Object.assign(c.document, {
    readyState: "complete",
    querySelector: () => tag,
    createElement: () => ({ setAttribute() {}, remove() { tag = null; } }),
    head: { appendChild(script) {
      tag = script;
      if (++attempts === 2) c.$scramjet = {};
      script.onload();
    } },
  });
  await assert.rejects(c.window.aetherisProxy.ensureLoaded(), /missing after script load/);
  await c.window.aetherisProxy.ensureLoaded();
  assert.equal(attempts, 2);
});

test("worker replacement rebinds the pinned controller during startup and in live frames", async (t) => {
  const c = bootstrap();
  const bundle = (name) => fs.readFileSync(new URL(
    `../node_modules/@mercuryworkshop/scramjet-controller/dist/controller.${name}.js`, import.meta.url,
  ), "utf8");
  const bindings = [];
  function worker(name) {
    const messages = [];
    const scope = {
      URL, setTimeout() {},
      addEventListener(type, fn) { if (type === "message") messages.push(fn); },
    };
    vm.runInNewContext(bundle("sw"), scope);
    return {
      postMessage(data, ports) {
        bindings.push([name, data.$controller$init.prefix]);
        t.after(() => ports[0].close());
        for (const notify of messages) notify({ data, ports });
      },
      shouldRoute: scope.$scramjetController.shouldRoute,
    };
  }
  const first = worker("first");
  const sw = Object.assign(new EventTarget(), {
    controller: null, register: async () => new EventTarget(), ready: Promise.resolve({ active: first }),
  });
  c.navigator.serviceWorker = sw;
  const wasm = deferred();
  const notices = [];
  c.window.parent = { dispatchEvent(e) { notices.push(e.type); } };
  c.window.dispatchEvent = () => {};
  c.console.error = () => {};
  Object.assign(c, {
    Event, EventTarget, MessageChannel, Response, WebSocket: {}, BroadcastChannel: EventTarget,
    fetch: () => wasm.promise, setInterval() {},
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    $scramjet: {
      defaultConfig: { flags: {} }, versionInfo: { version: "2.1.0" },
      Plugin: class {}, CookieJar: class {}, setWasm() {},
    },
  });
  vm.runInNewContext(bundle("api"), c);
  vm.runInNewContext(fs.readFileSync(new URL("../public/register-sw.js", import.meta.url), "utf8"), c);
  let closed = 0;
  c.window.internals.setFactory(async () => ({
    name: "libcurl", transport: { async request() {}, close() { closed++; } },
  }));
  function replace(next) {
    sw.controller = next;
    sw.dispatchEvent(new Event("controllerchange"));
  }
  replace(first);
  assert.deepEqual(notices, [], "first activation is silent");
  const api = c.window.aetherisProxy;
  const pending = api.getController();
  await new Promise(setImmediate);
  assert.equal(bindings.length, 1);
  replace(worker("during wait"));
  wasm.resolve(new Response("fixture"));
  const controller = await pending;
  const prefix = controller.prefix;
  assert.equal(controller.serviceWorkerController, sw.controller);
  const frame = { element: { isConnected: true } };
  controller.frames.push(frame);
  controller.guardServiceWorkerRevive = false;
  const next = worker("live");
  replace(next);
  replace(next);
  sw.dispatchEvent(new MessageEvent("message", { data: { $controller$swrevive: {} } }));
  assert.deepEqual(bindings, [["first", prefix], ["during wait", prefix], ["live", prefix]]);
  assert.deepEqual(notices, ["aetheris-update-ready", "aetheris-update-ready"]);
  assert.equal(next.shouldRoute({ request: { url: "https://example.com" + prefix + "f/page" } }), true);
  assert.equal(api.getController(), pending);
  assert.equal(controller.frames[0], frame);
  assert.equal(closed, 0);
  api.reset();
  controller.guardServiceWorkerRevive = false;
  sw.dispatchEvent(new MessageEvent("message", { data: { $controller$swrevive: {} } }));
  assert.equal(bindings.length, 3, "a retired controller cannot re-register");
  assert.equal(closed, 1);
});

test("a hung transport download falls back without waiting for the network", async () => {
  const c = bootstrap();
  const urls = [];
  const timers = new Set();
  c.setTimeout = (fn) => { timers.add(fn); return fn; };
  c.clearTimeout = (fn) => timers.delete(fn);
  c.mockImport = (url) => {
    urls.push(url);
    if (urls.length === 1) return new Promise(() => {});
    return Promise.resolve({ default: class { async init() {} } });
  };
  const pending = c.window.internals.create("wss://example.com/rt/");
  assert.equal(timers.size, 1);
  timers.values().next().value();
  assert.equal((await pending).name, "epoxy");
  assert.match(urls[0], /^\/v\/t2\/index\.js\?v=/);
  assert.match(urls[1], /^\/v\/t1\/index\.js\?v=/);
  assert.equal(timers.size, 0);
});

test("auxiliary download and initialization share a budget within the player's blank-frame deadline", async () => {
  for (const stall of ["download", "init"]) {
    const c = bootstrap();
    const main = { request: async () => "active" };
    c.window.internals.setFactory(async () => ({ name: "epoxy", transport: main }));
    await c.window.aetherisProxy.getController();
    const mod = deferred();
    const timers = new Map();
    let now = 0, imports = 0, closed = 0;
    c.Date = { now: () => now };
    c.setTimeout = (fn, ms) => { timers.set(fn, now + ms); return fn; };
    c.clearTimeout = fn => timers.delete(fn);
    c.mockImport = () => { imports++; return mod.promise; };
    const request = () => main.request(new URL("https://www.youtube.com/"), "GET", null, []);
    const pending = [request(), request()];
    const deadline = [...timers.values()][0];
    assert.ok(deadline > 0 && deadline < 15000);
    if (stall === "init") {
      now = deadline - 100;
      mod.resolve({ default: class { init() { return new Promise(() => {}); } close() { closed++; } } });
      await new Promise(setImmediate);
    }
    assert.deepEqual([...timers.values()], [deadline]);
    now = deadline;
    timers.keys().next().value();
    assert.deepEqual(await Promise.all(pending), ["active", "active"]);
    assert.equal(await request(), "active");
    assert.equal(imports, 1);
    assert.equal(closed, stall === "init" ? 1 : 0);
    assert.equal(timers.size, 0);
  }
});

test("local game assets use visitor CORS access and retain the proxy fallback", async () => {
  const c = bootstrap();
  c.Headers = Headers;
  c.Response = Response;
  c.AbortController = AbortController;
  let hook;
  c.$scramjet.Tap = {
    tap(_, callback) {
      hook = callback;
    },
  };
  const frame = { aetherisLocal: true, hooks: { fetch: { request: {} } } };
  c.window.internals.installLocalFetch(frame);
  const url = new URL("https://static.example.org/media/scenes/game.babylon");
  const request = {
    method: "GET",
    initialHeaders: {
      toRawHeaders: () => [
        ["Range", "bytes=10-"],
        ["Cookie", "private"],
      ],
    },
  };
  const context = { request, parsed: { url, destination: "" } };
  const calls = [];
  c.fetch = async (target, init) => {
    calls.push({ target, init });
    return new Response("asset");
  };
  const props = {};
  await hook(context, props);
  assert.equal(await props.earlyResponse.text(), "asset");
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.headers.Range, "bytes=10-");
  assert.equal(calls[0].init.headers.Cookie, undefined);
  for (const fetcher of [
    async () => {
      throw new TypeError("CORS denied");
    },
    async () => new Response("blocked", { status: 403 }),
  ]) {
    c.fetch = fetcher;
    const fallback = {};
    await hook(context, fallback);
    assert.equal(fallback.earlyResponse, undefined);
  }
  c.fetch = async () => {
    throw new Error("must stay on transport");
  };
  assert.equal(
    hook({ request, parsed: { url, destination: "iframe" } }, {}),
    undefined,
  );
  for (const target of [
    "https://api.azgames.io/ajax/infov3?params=encoded",
    "https://other.example/api/config.json",
    "https://other.example/v1/session",
  ]) assert.equal(hook({ request, parsed: { url: new URL(target), destination: "" } }, {}), undefined);
  frame.aetherisLocal = false;
  assert.equal(hook(context, {}), undefined);
});

test("the game embed wrapper serves the original local document from an isolated virtual origin", async () => {
  const c = bootstrap();
  let navigated;
  const frame = { go(url) { navigated = url; }, hooks: { fetch: { request: {} } } };
  c.window.aetherisProxy.go(frame, "https://example.com/assets/games/erc2.html");
  assert.equal(new URL(navigated).pathname, "/assets/game-embed.html");
  assert.equal(new URL(navigated).searchParams.get("game"), "/assets/games/erc2.html");
  let hook;
  c.$scramjet.Tap = { tap(_, callback) { hook = callback; } };
  c.window.internals.installLocalFetch(frame);
  const calls = [];
  c.fetch = async url => { calls.push(url); return { headers: null }; };
  const request = { method: "GET", initialHeaders: { toRawHeaders: () => [] } };
  const props = {};
  await hook({ request, parsed: { url: new URL("https://aetheris-games.invalid/assets/games/erc2.html"), destination: "iframe" } }, props);
  assert.ok(props.earlyResponse);
  assert.deepEqual(calls, ["https://example.com/assets/games/erc2.html"]);
  assert.equal(hook({ request, parsed: { url: new URL("https://aetheris-games.invalid/api/accounts/me"), destination: "" } }, {}), undefined);
  c.window.aetherisProxy.go(frame, "https://example.com/assets/games/other.html");
  assert.equal(navigated, "https://example.com/assets/games/other.html");
});

test("remote game CDN assets use mirrors without granting access to site APIs", async () => {
  const c = bootstrap();
  let hook;
  c.$scramjet.Tap = { tap(_, callback) { hook = callback; } };
  const frame = { aetherisLocal: false, hooks: { fetch: { request: {} } } };
  c.window.internals.installLocalFetch(frame);
  const calls = [];
  c.fetch = async (url, init) => { calls.push({ url, init }); return { headers: null }; };
  const request = { method: "HEAD", initialHeaders: { toRawHeaders: () => [["Range", "bytes=0-1023"], ["Cookie", "private"]] } };
  const url = new URL("https://bbcdn.githack.com/user/repo/raw/main/game.zip");
  const props = {};
  await hook({ request, parsed: { url, destination: "" } }, props);
  assert.ok(props.earlyResponse);
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.headers.Range, "bytes=0-1023");
  assert.equal(calls[0].init.headers.Cookie, undefined);
  for (const target of ["https://example.com/api/private", "https://example.com/assets/game.js", "https://other.example/game.js"]) {
    assert.equal(hook({ request, parsed: { url: new URL(target), destination: "" } }, {}), undefined);
  }
  for (const destination of ["iframe", "document"]) {
    const props = {};
    await hook({ request, parsed: { url, destination } }, props);
    assert.ok(props.earlyResponse);
  }
  assert.equal(hook({ request, parsed: { url: new URL("https://other.example/game.html"), destination: "iframe" } }, {}), undefined);
  assert.equal(calls.length, 3);
});

test("worker bodies run after bootstrap without another synchronous proxy import", async () => {
  const c = bootstrap();
  let init;
  c.$scramjetController.Controller = class {
    constructor(options) {
      init = options;
    }
    wait() {
      return Promise.resolve();
    }
    createFrame() {}
  };
  c.window.internals.setFactory(async () => ({
    transport: {},
    name: "libcurl",
  }));
  await c.window.aetherisProxy.getController();
  assert.equal(init.scramjetConfig.flags.encapsulateWorkers, false);
  assert.equal(init.scramjetConfig.flags.debugSourceURL, true);
});

test("creating another frame releases controller references to removed game iframes", async () => {
  const c = bootstrap();
  const active = { element: { isConnected: true } };
  const removed = { element: { isConnected: false } };
  c.$scramjetController.Controller = class {
    constructor() { this.frames = [active, removed]; }
    wait() { return Promise.resolve(); }
    createFrame(element) {
      const frame = { element };
      this.frames.push(frame);
      return frame;
    }
  };
  c.window.internals.setFactory(async () => ({ transport: {}, name: "libcurl" }));
  const controller = await c.window.aetherisProxy.getController();
  const first = controller.createFrame({ isConnected: true });
  assert.equal(controller.frames.includes(active), true);
  assert.equal(controller.frames.includes(removed), false);
  first.element.isConnected = false;
  const next = controller.createFrame({ isConnected: true });
  assert.equal(controller.frames.includes(first), false);
  assert.equal(controller.frames.includes(next), true);
  assert.equal(controller.frames.length, 2);
});

test("only local game documents wait for saves; blocked, late and quota failures are retryable", async () => {
  const c = bootstrap();
  const opens = [];
  c.window.indexedDB = { open() { const req = {}; opens.push(req); return req; } };
  c.$scramjet.Tap = { tap: (hook, fn) => hook.push(fn) };
  c.$scramjetController.Controller = class {
    async wait() {}
    createFrame(element) {
      return { element, go() {}, hooks: { fetch: { request: [] }, init: { pre: [], post: [] } } };
    }
  };
  c.window.internals.setFactory(async () => ({ name: "libcurl", transport: {} }));
  const api = c.window.aetherisProxy;
  const backend = await api.getController();
  const frame = backend.createFrame({ isConnected: true });
  const timers = new Map();
  c.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
  c.clearTimeout = fn => timers.delete(fn);
  c.fetch = async () => new Response("local");
  const game = "https://example.com/assets/games/test.html";
  function request(url, destination = "iframe") {
    const ctx = { request: { method: "GET" }, parsed: { url: new URL(url), destination } };
    return Promise.all(frame.hooks.fetch.request.map(fn => fn(ctx, {})));
  }
  api.go(frame, "https://remote.example/");
  await request("https://remote.example/assets/games/test.html");
  await request(game);
  api.go(frame, game);
  await request(game, "script");
  await request("https://example.com/api/accounts/me");
  assert.equal(opens.length, 0);
  assert.equal(frame.hooks.init.post.length, 0);

  const pending = assert.rejects(request(game), /timed out/);
  const [[expire, delay]] = timers;
  assert.ok(delay > 0 && delay < 15000);
  expire();
  await pending;
  let closed = 0;
  opens[0].result = { close() { closed++; } };
  opens[0].onsuccess();
  assert.equal(closed, 1);
  const blocked = assert.rejects(request(game), /in use/);
  opens[1].onblocked();
  await blocked;
  assert.equal(await api.getController(), backend);

  delete c.window.indexedDB;
  c.window.localStorage = {
    "example.com@score": "saved",
    getItem(key) { return this[key] ?? null; },
    setItem() { throw new Error("QuotaExceededError"); },
  };
  await assert.rejects(request(game), /QuotaExceededError/);
  assert.equal(c.window.localStorage["example.com@score"], "saved");
  assert.equal(frame.hooks.init.post.length, 0);
  c.window.localStorage.setItem = function (key, value) { this[key] = value; };
  await Promise.all([request(game), request(game)]);
  assert.equal(c.window.localStorage.score, "saved");
  assert.equal(frame.hooks.init.post.length, 1, "concurrent documents share preparation");
  assert.equal(timers.size, 0);
});

test("local games reopen legacy saves and keep proxy-only database names", () => {
  const c = bootstrap();
  const calls = [];
  const data = {
    score: "old-progress",
    "example.com@score": "reset-progress",
    "example.com@newSave": "new-progress",
  };
  const storage = { ...data };
  Object.defineProperties(storage, {
    getItem: {
      value(key) {
        return Object.hasOwn(this, key) ? this[key] : null;
      },
    },
    setItem: {
      value(key, value) {
        this[key] = value;
      },
    },
  });
  c.window.localStorage = storage;
  c.window.sessionStorage = storage;
  c.window.indexedDB = {
    open(...args) {
      calls.push(args);
      return "request";
    },
    deleteDatabase(name) {
      calls.push(["delete", name]);
    },
  };
  c.location.host = "example.com";
  const installs = [];
  c.$scramjet.Tap = {
    tap(hook, callback) {
      installs.push(callback);
    },
  };
  const frame = { aetherisLocal: true, hooks: { init: { pre: {}, post: {} } } };
  c.window.internals.installSaves(frame, {
    names: [
      "/idbfs",
      "https://example.com@/idbfs",
      "https://example.com@new-game",
    ],
    prefix: "https://example.com@",
  });
  const win = { indexedDB: {}, localStorage: storage, sessionStorage: storage };
  const context = {
    window: win,
    client: {
      url: new URL("https://example.com/assets/games/trackdash.html"),
      Proxy(name, handler) {
        win.indexedDB[name.split(".").pop()] = function (...args) {
          let result;
          handler.apply({
            args,
            this: win.indexedDB,
            return(value) {
              result = value;
            },
          });
          return result;
        };
      },
      natives: {
        call(name, receiver, ...args) {
          return c.window.indexedDB[name.split(".").pop()](...args);
        },
      },
    },
  };
  installs[0](context);
  win.localStorage = {};
  win.sessionStorage = {};
  installs[1](context);
  assert.equal(win.indexedDB.open("/idbfs", 21), "request");
  win.indexedDB.open("new-game");
  assert.deepEqual(calls, [["/idbfs", 21], ["https://example.com@new-game"]]);
  assert.equal(win.localStorage.getItem("score"), "old-progress");
  assert.equal(win.localStorage.getItem("newSave"), "new-progress");
  assert.equal(storage["example.com@score"], "reset-progress");
  assert.equal(storage["example.com@newSave"], "new-progress");
});

test("remote pages and non-game local pages retain proxy storage isolation", () => {
  const c = bootstrap();
  let install;
  c.$scramjet.Tap = {
    tap(hook, callback) {
      install = callback;
    },
  };
  const frame = { aetherisLocal: true, hooks: { init: { pre: {}, post: {} } } };
  c.window.internals.installSaves(frame, {
    names: [],
    prefix: "https://example.com@",
  });
  for (const url of [
    "https://remote.example/assets/games/test.html",
    "https://example.com/api/private",
  ]) {
    const win = { indexedDB: {} };
    install({ window: win, client: { url: new URL(url) } });
    assert.equal(win.indexedDB.open, undefined);
    assert.equal(win.localStorage, undefined);
  }
});

test("reset during controller.wait cannot clear or replace the next startup", async () => {
  const c = bootstrap();
  const waits = [deferred(), deferred()];
  const transports = [];
  c.$scramjetController.Controller = class {
    constructor() {
      this.index = transports.length - 1;
    }
    wait() {
      return waits[this.index].promise;
    }
    createFrame() {}
  };
  c.window.internals.setFactory(async () => {
    const transport = {
      closed: false,
      close() {
        this.closed = true;
      },
    };
    transports.push(transport);
    return { transport, name: "libcurl" };
  });
  const api = c.window.aetherisProxy;
  const old = api.getController();
  const rejected = assert.rejects(old, /reset/);
  while (transports.length < 1) await new Promise(setImmediate);
  api.reset();
  const fresh = api.getController();
  while (transports.length < 2) await new Promise(setImmediate);
  waits[0].resolve();
  await rejected;
  assert.equal(api.getController(), fresh);
  waits[1].resolve();
  await fresh;
  assert.equal(transports[0].closed, true);
  assert.equal(transports[1].closed, false);
});

test("TLS failover completing after reset closes its replacement", async () => {
  const c = bootstrap();
  const next = deferred();
  const transport = {
    request: async () => {
      throw new Error("TLS certificate rejected");
    },
  };
  const replacement = {
    closed: false,
    close() {
      this.closed = true;
    },
  };
  let swaps = 0;
  c.window.internals.setActive(transport);
  c.window.internals.setFactory(() => next.promise);
  c.window.internals.install(
    {
      setTransport() {
        swaps++;
      },
    },
    transport,
    "wss://example.com/rt/",
    "libcurl",
  );
  const request = transport.request(
    new URL("https://upstream.example/"),
    "GET",
    null,
    [],
  );
  const rejected = assert.rejects(request, /TLS/);
  await new Promise(setImmediate);
  c.window.aetherisProxy.reset();
  next.resolve({ transport: replacement, name: "epoxy" });
  await rejected;
  assert.equal(swaps, 0);
  assert.equal(replacement.closed, true);
  assert.equal(c.window.internals.active(), null);
});

test("concurrent TLS failures share a replacement and replay every download", async () => {
  const c = bootstrap();
  const next = deferred();
  let starts = 0;
  const transport = {
    request: async () => {
      throw new Error("TLS rejected");
    },
    close() {},
  };
  const replacement = { request: async (url) => url.href };
  c.window.internals.setActive(transport);
  c.window.internals.setFactory(() => {
    starts++;
    return next.promise;
  });
  c.window.internals.install(
    { setTransport() {} },
    transport,
    "wss://example.com/rt/",
    "libcurl",
  );
  const urls = [
    new URL("https://cdn.example/a"),
    new URL("https://cdn.example/b"),
  ];
  const requests = urls.map((url) => transport.request(url, "GET", null, []));
  await new Promise(setImmediate);
  assert.equal(starts, 1);
  next.resolve({ transport: replacement, name: "epoxy" });
  assert.deepEqual(
    await Promise.all(requests),
    urls.map((url) => url.href),
  );
});

test("a failed replacement startup does not permanently disable TLS recovery", async () => {
  const c = bootstrap();
  let starts = 0;
  const transport = {
    request: async () => {
      throw new Error("TLS rejected");
    },
    close() {},
  };
  const replacement = { request: async () => "asset" };
  c.window.internals.setActive(transport);
  c.window.internals.setFactory(async () => {
    if (++starts === 1) throw new Error("temporarily offline");
    return { transport: replacement, name: "epoxy" };
  });
  c.window.internals.install(
    { setTransport() {} },
    transport,
    "wss://example.com/rt/",
    "libcurl",
  );
  const url = new URL("https://cdn.example/a");
  await assert.rejects(transport.request(url, "GET", null, []), /offline/);
  assert.equal(await transport.request(url, "GET", null, []), "asset");
  assert.equal(starts, 2);
});

test("a reset permits one fresh TLS fallback for the same site", async () => {
  const c = bootstrap();
  const api = c.window.aetherisProxy;
  const site = new URL("https://site.example/");
  let starts = 0;
  c.window.internals.setFactory(async () => {
    starts++;
    return { name: "epoxy", transport: { request: async () => "ok" } };
  });
  for (let i = 0; i < 2; i++) {
    const transport = { async request() { throw new Error("TLS rejected"); } };
    c.window.internals.setActive(transport);
    c.window.internals.install({ setTransport() {} }, transport, "wss://example.com/rt/", "libcurl");
    assert.equal(await transport.request(site, "GET", null, []), "ok");
    api.reset();
  }
  assert.equal(starts, 2);
});

test("resuming a live frame closes stale transports only after two failed probes", async () => {
  const c = bootstrap();
  let now = 1000, closed = 0, extraClosed = 0;
  const results = [false, true, false, false];
  c.Date = { now: () => now };
  c.AbortSignal = { timeout: () => ({}) };
  const main = {
    async request() { if (!results.shift()) throw new Error("connection lost"); },
    close() { closed++; },
  };
  c.mockImport = async () => ({ default: class {
    async init() {}
    async request() { return "video"; }
    close() { extraClosed++; }
  } });
  c.$scramjetController.Controller.prototype.createFrame = element => ({ element });
  c.window.internals.setFactory(async () => ({ transport: main, name: "epoxy" }));
  const api = c.window.aetherisProxy;
  const backend = await api.getController();
  backend.createFrame({ isConnected: true });
  assert.equal(await main.request(new URL("https://www.youtube.com/"), "GET", null, []), "video");
  async function resume() {
    c.document.visibilityState = "hidden";
    c.document.dispatchEvent(new Event("visibilitychange"));
    now += 61000;
    c.document.visibilityState = "visible";
    c.document.dispatchEvent(new Event("visibilitychange"));
    await new Promise(setImmediate);
  }
  await resume();
  assert.equal(await api.getController(), backend);
  assert.deepEqual([closed, extraClosed], [0, 0]);
  await resume();
  assert.equal(c.window.internals.active(), null);
  assert.deepEqual([closed, extraClosed], [1, 1]);
  assert.equal(results.length, 0);
});

test("a transport ignoring abort signals cannot hang the resume probe", async () => {
  const c = bootstrap();
  c.AbortSignal = AbortSignal;
  c.location.origin = "https://example.com";
  c.window.internals.setActive({ request: () => new Promise(() => {}) });
  let timer;
  c.setTimeout = callback => { timer = callback; return 1; };
  c.clearTimeout = () => {};
  const probe = c.window.internals.probe();
  await new Promise(setImmediate);
  assert.equal(typeof timer, "function");
  timer();
  assert.equal(await probe, false);
});

test("an active worker without page control is rejected before opening a frame", async () => {
  const c = bootstrap();
  c.navigator.serviceWorker.controller = null;
  c.navigator.serviceWorker.register = async () => {};
  c.navigator.serviceWorker.addEventListener = () => {
    throw new Error("unavailable");
  };
  await assert.rejects(c.window.internals.wait(), /not controlling/);
});

test("stream transfer probe detects both supported and Safari-style rejected transfers", () => {
  const server = fs.readFileSync(
    new URL("../index.js", import.meta.url),
    "utf8",
  );
  const start = server.indexOf("function cantransferstream()");
  const end = server.indexOf(
    'fastify.get("/v/r/api.js"',
    start,
  );
  const probe = server.slice(start, end) + "cantransferstream()";
  assert.equal(
    vm.runInNewContext(probe, { MessageChannel, ReadableStream }),
    true,
  );
  let closed = 0;
  class SafariChannel {
    constructor() {
      this.port1 = {
        postMessage() {
          throw new Error("DataCloneError");
        },
        close() {
          closed++;
        },
      };
      this.port2 = {
        close() {
          closed++;
        },
      };
    }
  }
  assert.equal(
    vm.runInNewContext(probe, {
      MessageChannel: SafariChannel,
      ReadableStream,
    }),
    false,
  );
  assert.equal(closed, 2);
});
