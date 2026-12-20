import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createHash } from "node:crypto";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("Black Hole serves assembled Godot assets for absolute URLs and Request objects", async () => {
  const html = read("../public/assets/games/agameaboutfeedingablackhole.html");
  const start = html.indexOf("(async function () {");
  const script = html.slice(start, html.indexOf("</script>", start));
  const baseURI = "https://cdn.example/game/";
  const loadingText = { remove() {} };
  let started;
  const window = {
    fetch: async part => new Response(Uint8Array.of(Number(part.at(-1)))),
    godotRunStart() {
      started = Promise.all([
        window.fetch(baseURI + "index.pck?v=1"),
        window.fetch(new Request(baseURI + "index.wasm")),
      ]);
    },
  };
  await vm.runInNewContext(script, {
    window, document: { baseURI, getElementById: () => loadingText },
    URL, Blob, Response,
  });
  const [pack, wasm] = await started;
  assert.deepEqual([...new Uint8Array(await pack.arrayBuffer())], [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual([...new Uint8Array(await wasm.arrayBuffer())], [1, 2]);
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
});

test("Plague Inc retries an unavailable part and reports a missing part by name", async () => {
  const html = read("../public/assets/games/plagueincevolved.html");
  const script = html.slice(html.indexOf("    async function fetchPart("), html.indexOf("    /* CONFIG ONLY */"));
  const responses = [
    new Response(null, { status: 502 }),
    new Response(Uint8Array.of(7)),
    new Response(null, { status: 404 }),
  ];
  const context = {
    fetch: async () => responses.shift(),
    setTimeout: resolve => resolve(),
    loaded: 0,
    update() {},
  };
  vm.runInNewContext(script, context);
  assert.deepEqual([...await context.fetchPart("https://cdn.example/engine.part01")], [7]);
  assert.equal(context.loaded, 1);
  await assert.rejects(context.fetchPart("https://cdn.example/game.part02"), /game\.part02 \(HTTP 404\)/);
  responses.push({ ok: true, arrayBuffer: async () => { throw new Error("Connection dropped"); } }, new Response(Uint8Array.of(9)));
  assert.deepEqual([...await context.fetchPart("https://cdn.example/game.part03")], [9]);
  assert.equal(context.loaded, 2, "only completed bodies advance progress");
});

test("A Date with Death retries interrupted downloads without accepting error pages", async () => {
  const html = read("../public/assets/games/adatewithdeath.html");
  const script = html.slice(html.indexOf("    async function fetchPart("), html.indexOf("    async function fetchAndMerge("));
  const responses = [
    new Response(null, { status: 503 }),
    { ok: true, arrayBuffer: async () => { throw new Error("Connection dropped"); } },
    new Response(Uint8Array.of(42)),
  ];
  const context = {
    fetch: async () => responses.shift(),
    setTimeout: resolve => resolve(),
  };
  vm.runInNewContext(script, context);
  assert.deepEqual([...new Uint8Array(await context.fetchPart("asset", "Engine part 1"))], [42]);
  assert.equal(responses.length, 0);

  responses.push(new Response("Not found", { status: 404 }), new Response("Unneeded retry"));
  await assert.rejects(context.fetchPart("asset", "Game Files part 7"), /Game Files part 7 \(HTTP 404\)/);
  assert.equal(responses.length, 1);
});

test("Amanda assembles asset parts in order and rejects failed downloads", async () => {
  const html = read("../public/assets/games/amandatheadventurer.html");
  const script = html.slice(html.indexOf("        async function mergeFiles("), html.indexOf("        function getParts("));
  const calls = [];
  const context = {
    Blob, URL, loadingText: {}, setTimeout: resolve => resolve(),
    fetch: async part => {
      calls.push(part);
      if (part === "missing") return new Response("Not found", { status: 404 });
      if (part === "a" && calls.filter(value => value === part).length === 1) {
        return new Response(null, { status: 503 });
      }
      if (part === "b" && calls.filter(value => value === part).length === 1) {
        return { ok: true, arrayBuffer: async () => { throw new Error("Connection dropped"); } };
      }
      return new Response(part);
    },
  };
  vm.runInNewContext(script, context);
  const url = await context.mergeFiles(["a", "b", "c", "d", "e"]);
  try {
    assert.equal(await (await fetch(url)).text(), "abcde");
  assert.ok(calls.lastIndexOf("a") < calls.indexOf("e"));
  assert.equal(calls.filter(part => part === "b").length, 2);
  } finally {
    URL.revokeObjectURL(url);
  }
  await assert.rejects(context.mergeFiles(["missing"]), /HTTP 404/);
});

test("Assessment Examination mounts the complete split pack before starting Godot", async () => {
  const html = read("../public/assets/games/AssessmentExamination.html");
  const script = html.slice(
    html.indexOf("async function startGame()"),
    html.indexOf("startGame().then"),
  );
  const calls = [];
  const context = {
    GODOT_CONFIG: { executable: "index", fileSizes: { "index.pck": 8 } },
    fetch: async (file) => {
      calls.push(file);
      return {
        ok: true,
        arrayBuffer: async () => Uint8Array.of(calls.length).buffer,
      };
    },
    engine: {
      async init(name) {
        calls.push(name);
      },
      async preloadFile(pack, path) {
        assert.deepEqual([...pack], [1, 2, 3, 4, 5, 6, 7, 8]);
        calls.push(path);
      },
      async start() {
        calls.push("start");
      },
    },
    statusProgressInner: { style: {} },
    setStatusMode() {},
  };
  await vm.runInNewContext(script + "startGame()", context);
  assert.deepEqual(calls, [
    ...Array.from({ length: 8 }, (_, index) => "index.pck.part" + (index + 1)),
    "index",
    "index.pck",
    "start",
  ]);
  context.fetch = async () => ({ ok: false });
  await assert.rejects(
    vm.runInNewContext(script + "startGame()", context),
    /index\.pck\.part1/,
  );
  assert.equal(calls.filter((call) => call === "start").length, 1);
});

test("Bridge Race uses its own Unity build and Crossy Road lets its bootstrap load the game once", () => {
  const bridge = read("../public/assets/games/bridgerace.html");
  const crossy = read("../public/assets/games/crossyroad.html");
  assert.match(bridge, /\/bridge-race\//);
  assert.match(bridge, /BridgeRace\.loader\.js/);
  assert.match(crossy, /IN_PLAYABLES_ENV: false/);
  assert.match(crossy, /src="scripts\/bootstrap\.min\.js"/);
  assert.doesNotMatch(crossy, /src="scripts\/game\.min\.js"/);
});

test("Escape Road City 2 retains the supplied HTML and original Unity build", () => {
  const html = read("../public/assets/games/erc2.html");
  // The game is user-supplied. Fix the player, not its source or build version.
  assert.equal(
    createHash("sha256").update(html.replace(/\r\n/g, "\n")).digest("hex"),
    "d9e8e6b22fb8afa3885ba83138a2c01564b3293ec9cc6881a0c6026a497922ed",
  );
  assert.match(html, /escape-road-city-2-v25022604\.loader\.js/);
  assert.doesNotMatch(html, /<iframe/i);
  const catalog = JSON.parse(read("../public/assets/data/aetheris.json"));
  const entry = catalog.find((item) => item.id === "escaperoadcity2");
  assert.equal(entry.html, "assets/games/erc2.html");
  assert.notEqual(entry.noProxy, true);
});

test("repaired provider bookmarks resolve locally even when the provider catalog is unavailable", () => {
  const source = read("../public/js/load.js");
  const repairs = [
    ["https://truffled.lol/games/gta/index.html", "gta"],
    ["https://truffled.lol/games/vicecity/index.html", "vicecity"],
    ["https://gn-math.github.io/html/33-fix2.html", "retrobowl"],
    ["https://gn-math.github.io/html/341-fix2.html", "learn2fly2"],
    ["https://gn-math.github.io/html/342-fix.html", "learn2fly3"],
    ["https://gn-math.github.io/html/34-fix2.html", "retrobowlcollege"],
    [
      "https://selenite.cc/resources/semag/60sburgerrun/index.html",
      "60sburgerrun",
    ],
    ["https://gn-math.github.io/html/410-fix.html", "telekinesisdrive"],
    ["https://gn-math.github.io/html/805-fix.html", "plagueincevolved"],
    [
      "https://velara.my/assets/games/onepiecefighting.html",
      "onepiecefighting",
    ],
    ["https://velara.my/assets/games/1on1tennis.html", "1on1tennis"],
  ];
  const ctx = vm.createContext({
    appid: null,
    srcsource: null,
    srctitle: null,
    Aetheris: {
      httpUrl(value) {
        try {
          const u = new URL(value, "https://aetheris.win/");
          return /^https?:$/.test(u.protocol) ? u.href : null;
        } catch {
          return null;
        }
      },
    },
    window: {
      games: repairs.map(([, id]) => ({
        id,
        html: "assets/games/" + id + ".html",
      })),
    },
  });
  vm.runInContext(
    source.slice(
      source.indexOf("  function sourceurl("),
      source.indexOf("  function withtimeout("),
    ) +
      source.slice(
        source.indexOf("  function slugify("),
        source.indexOf("  function setgameinfo("),
      ),
    ctx,
  );
  for (const [url, id] of repairs) {
    ctx.gameid = url;
    assert.equal(vm.runInContext("finditem().id", ctx), id);
    assert.equal(
      vm.runInContext("sourceurl({url: gameid})", ctx),
      "https://aetheris.win/assets/games/" + id + ".html",
    );
  }
  ctx.gameid = "https://example.com/unknown";
  assert.equal(vm.runInContext("finditem()", ctx), null);
});

test("reported game wrappers are hosted locally with their real media URLs", () => {
  const retro = read("../public/assets/games/retrobowlcollege.html");
  assert.match(
    retro,
    /<base href="https:\/\/cdn\.jsdelivr\.net\/gh\/SenpaiX1\/ghdfhres@latest\/"\s*\/>/,
  );
  assert.match(
    retro,
    /UGS-Assets@[0-9a-f]+\/retro%20bowl\/html5game\/RetroBowl\.js/,
  );
  assert.match(retro, /window\.onload = GameMaker_Init/);

  const burger = read("../public/assets/games/60sburgerrun.html");
  assert.match(burger, /@ruffle-rs\/ruffle@0\.2\.0-nightly\.2025\.10\.2/);
  assert.match(burger, /60secondsburgerrun\.swf/);
  assert.doesNotMatch(burger, /\$1/);
  assert.doesNotMatch(burger, /\]\]><\/Content>/);

  const catalog = JSON.parse(read("../public/assets/data/aetheris.json"));
  for (const id of ["retrobowlcollege", "60sburgerrun"]) {
    const entry = catalog.find((item) => item.id === id);
    assert.ok(entry, id + " must be in the local catalog");
    assert.equal(entry.html, "assets/games/" + id + ".html");
    assert.equal(entry.source, "aetheris");
  }
});

test("Yandere passes a JSON URL to UnityLoader and resolves build files outside the blob URL", async () => {
  const html = read("../public/assets/games/yanderesimulator.html");
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  let config, instantiated;
  const text = { textContent: "" };
  class GameURL extends URL {
    static createObjectURL(blob) {
      if (blob.type === "application/json") config = blob;
      return "blob:test";
    }
  }
  vm.runInNewContext(script, {
    URL: GameURL,
    Blob,
    console,
    fetch: async () => new Response(new Uint8Array([1])),
    document: {
      baseURI:
        "https://cdn.jsdelivr.net/gh/bubblfan/web-port@master/yandere-simulator/",
      querySelector: () => text,
      getElementById: () => ({ style: {} }),
    },
    window: { addEventListener() {}, innerWidth: 800, innerHeight: 600 },
    UnityLoader: {
      instantiate(...args) {
        instantiated = args;
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(instantiated[1], "blob:test");
  assert.equal(
    instantiated[2].Module.resolveBuildUrl("blob:game-data"),
    "blob:game-data",
  );
  assert.match(
    instantiated[2].Module.streamingAssetsUrl(),
    /\/yandere-simulator\/StreamingAssets$/,
  );
  const json = JSON.parse(await config.text());
  assert.match(json.wasmCodeUrl, /\/Build\/YandereSim\.wasm\.code\.unityweb$/);
  assert.match(
    json.wasmFrameworkUrl,
    /\/Build\/YandereSim\.wasm\.framework\.unityweb$/,
  );
});


test("Vice City preserves blob URL case when forwarding assembled files", async () => {
  const html = read("../public/assets/games/vicecity.html");
  const script = html.slice(html.indexOf("    const originalFetch ="), html.indexOf("    // Similarly override XHR"));
  const seen = [];
  const context = { window: { fetch: async (url) => seen.push(url) }, Request,
    indexdataurl: "blob:https://aetheris.win/AbCd-EfGh" };
  vm.runInNewContext(script, context);
  await context.window.fetch("https://truffled.lol/games/vicecity/index.data");
  assert.equal(seen[0], context.indexdataurl);
  assert.match(html, /if \(!response.ok\) throw new Error/);
});

test("shared-memory games leave the shell for an isolated player in the same tab", async () => {
  const source = read("../public/js/load.js");
  const loaditem = source.slice(source.indexOf("  async function loaditem("), source.indexOf("  function setupfavoritebutton("));
  for (const game of ["casual", "castle", "tbc"]) {
    const url = "https://aetheris.win/load.html?game=" + game;
    const context = { window: { top: { location: {} }, crossOriginIsolated: false },
      location: { href: url },
      params: new URLSearchParams("game=" + game), URL,
      itemsources: () => [{ url: "https://truffled.lol/games/" + game + "/index.html" }],
      sourceurl: source => source.url };
    vm.runInNewContext(loaditem, context);
    await context.loaditem({});
    assert.equal(context.window.top.location.href, url + "&isolated=1");
    context.window.top = context.window;
    context.params.set("isolated", "1");
    await assert.rejects(context.loaditem({}), /needs shared memory/);
  }
});


test("Baby Sniper rejects failed downloads before passing bytes to Unity", async () => {
  const html = read("../public/assets/games/babysniperinvietnam.html");
  const script = html.slice(html.indexOf("    async function fetchPart("), html.indexOf("    async function mergeParts("));
  const context = { fetch: async () => ({ ok: false, status: 503 }) };
  vm.runInNewContext(script, context);
  await assert.rejects(context.fetchPart("Build/game.data.part1"), /Game file failed:.*503/);
});
