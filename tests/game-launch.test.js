import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const turn = () => new Promise(resolve => setImmediate(resolve));
const stalled = signal => new Promise((_, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason));
});

// Run the shipped loaders and player together. Only the DOM, clock, catalog
// responses and frame navigation are simulated; no provider is contacted.
async function player(query, overrides) {
  const data = {
    aetheris: [{ id: "local", title: "Local", html: "local.html" }],
    gnmath: [{ name: "Gn", url: "{HTML_URL}/1.html" }],
    truffled: [{ name: "Truffled", url: "/games/other/" }],
    velara: [{ title: "Velara", location: "other.html" }],
    selenite: { other: { name: "Selenite", directory: "other" } },
    ...overrides,
  };
  const timers = new Map();
  const requests = [], urls = [], frames = [];
  const events = new EventTarget();
  const location = new URL("https://site.test/load.html?" + new URLSearchParams(query));
  function element() {
    return Object.assign(new EventTarget(), {
      children: [], style: {}, focus() {},
      setAttribute(key, value) { this[key] = value; },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
    });
  }
  const root = element(), swap = element();
  const ctx = vm.createContext({
    location, URL, URLSearchParams, AbortController, Event,
    console: { warn() {}, error() {} },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    setInterval() { return 1; }, clearInterval() {},
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    document: {
      addEventListener() {},
      documentElement: { style: { setProperty() {} }, classList: { add() {} } },
      head: { appendChild(script) { run(script.src.split("?")[0]); script.onload(); } },
      createElement: element,
      getElementById(id) { return { "game-frame": root, "swap-source-btn": swap }[id]; },
      querySelector: () => null,
    },
    async fetch(url, { signal }) {
      const path = new URL(url, location).pathname;
      if (path.startsWith("/api/plays/")) return { ok: true };
      const name = path.split("/").at(-1).replace(/\.json$/, "");
      requests.push(name);
      const rows = data[name];
      if (!rows) return { ok: false, status: 503 };
      return { ok: true, json: () => typeof rows === "function" ? rows(signal) : rows };
    },
    aetherisProxy: {
      reset() {},
      async getController() { return { createFrame: frame => frame }; },
      go(frame, url) { urls.push(url); frames.push(frame); },
    },
  });
  ctx.window = ctx;
  function run(path) {
    const source = readFileSync(new URL("../public" + path, import.meta.url), "utf8");
    vm.runInContext(source, ctx, { filename: path });
  }
  run("/js/site-core.js");
  run("/js/player-data.js");
  run("/js/load.js");
  await turn();

  async function expire(ms) {
    const due = [...timers].filter(([, delay]) => delay === ms);
    assert.ok(due.length, `missing ${ms}ms deadline`);
    for (const [fn] of due) if (timers.delete(fn)) fn();
    await turn();
  }
  return {
    ctx, data, requests, urls, swap, expire,
    get panel() { return root.children[0]; },
    async fail() {
      const frame = frames.at(-1);
      frame.contentDocument = { URL: urls.at(-1), querySelector: s => s.includes('content="404"') };
      frame.dispatchEvent(new Event("load"));
      await expire(2000);
    },
    async retry() {
      assert.equal(this.panel.role, "alert");
      const button = this.panel.children.find(child => child.textContent === "Try again");
      button.dispatchEvent(new Event("click"));
      await turn();
    },
  };
}

test("repaired URLs are attempted once; explicit swap and retry can revisit them", async () => {
  const local = "https://site.test/assets/games/retrobowl.html";
  const alternate = "https://truffled.lol/games/retro/";
  const p = await player({ game: "retrobowl" }, {
    aetheris: [{ id: "retrobowl", title: "Retro Bowl", html: "assets/games/retrobowl.html" }],
    gnmath: [{ name: "Retro Bowl", url: "{HTML_URL}/33-fix2.html" }],
    truffled: [{ name: "Retro Bowl", url: "/games/retro/" }],
  });
  assert.deepEqual(p.urls, [local]);
  assert.match(p.swap.title, /switch to Truffled/);
  await p.fail();
  assert.deepEqual(p.urls, [local, alternate]);
  await p.fail();
  assert.equal(p.urls.length, 2);
  await p.retry();
  await p.fail();
  assert.deepEqual(p.urls, [local, alternate, local, alternate]);
  assert.equal(p.ctx.swapsource(), true);
  await turn();
  assert.equal(p.urls.at(-1), local);
});

for (const early of [true, false]) {
  test(`higher-priority copy arriving ${early ? "before" : "after"} failure still gets tried`, async () => {
    let release;
    const gn = "https://gn-math.github.io/html/1-fix2.html";
    const p = await player({ game: gn }, {
      gnmath: [{ name: "OvO", url: "{HTML_URL}/1-fix2.html" }],
      aetheris: new Promise(resolve => { release = resolve; }),
    });
    assert.deepEqual(p.urls, [gn]);
    if (!early) {
      await p.fail();
      assert.equal(p.panel.role, "status");
    }
    release([{ id: "ovo", title: "OVO", html: "assets/games/ovo.html" }]);
    await turn();
    if (early) {
      assert.deepEqual(p.urls, [gn], "the playing frame must stay put");
      await p.fail();
    }
    assert.deepEqual(p.urls, [gn, "https://site.test/assets/games/ovo.html"]);
    await p.fail();
    assert.equal(p.panel.role, "alert");
    assert.equal(p.urls.length, 2);
  });
}

test("Try again refetches only failed catalogs and launches the missing game", async () => {
  const p = await player({ game: "missing" }, { aetheris: null });
  assert.equal(p.urls.length, 0);
  const initial = p.requests.length;
  p.data.aetheris = [{ id: "missing", title: "Found", html: "found.html" }];
  await p.retry();
  assert.deepEqual(p.requests.slice(initial), ["aetheris"]);
  assert.deepEqual(p.urls, ["https://site.test/found.html"]);
  assert.ok(p.ctx.games.some(game => game.title === "Velara"));
});

test("a source/title link still matches after its provider becomes an alternate", async () => {
  const p = await player({ source: "gnmath", title: "local" }, {
    gnmath: [{ name: "Local", url: "{HTML_URL}/1.html" }],
  });
  assert.deepEqual(p.urls, ["https://site.test/local.html"]);
  await p.fail();
  assert.equal(p.urls.at(-1), "https://gn-math.github.io/html/1.html");
});

test("the last catalog timing out releases the player; retry can add a recovered copy", async () => {
  const p = await player({ game: "local" }, { velara: stalled });
  await p.fail();
  assert.equal(p.panel.role, "status");
  await p.expire(20000);
  assert.equal(p.panel.role, "alert");
  const initial = p.requests.length;
  p.data.velara = [{ title: "Local", location: "backup.html" }];
  await p.retry();
  assert.deepEqual(p.requests.slice(initial), ["velara"]);
  await p.fail();
  assert.deepEqual(p.urls, [
    "https://site.test/local.html", "https://site.test/local.html", "https://velara.my/backup.html",
  ]);
});

test("a missing game can retry even when the previous catalog was complete", async () => {
  const p = await player({ game: "new" });
  p.data.aetheris = [{ id: "new", title: "New", html: "new.html" }];
  await p.retry();
  assert.deepEqual(p.urls, ["https://site.test/new.html"]);
});

test("Try again recovers an app after a catalog timeout and another outage", async () => {
  const p = await player({ app: "chess" }, { apps: stalled });
  await p.expire(8000);
  assert.equal(p.ctx.appsLoadError, true);
  p.data.apps = null;
  await p.retry();
  p.data.apps = [{ id: "chess", title: "Chess", url: "https://chess.test/" }];
  await p.retry();
  assert.equal(p.ctx.appsLoadError, false);
  assert.deepEqual(p.requests, ["apps", "apps", "apps"]);
  assert.deepEqual(p.urls, ["https://chess.test/"]);
});
