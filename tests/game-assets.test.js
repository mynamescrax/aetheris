import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import vm from "node:vm";
import http from "node:http";
import { readFileSync, mkdtempSync, rmSync, readdirSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import {
  registerGameAssets,
  validGameAsset,
  decodeAssetSegment,
  assetToken,
  opaqueAssetUrl,
  assetCacheControl,
  GAME_ASSET_REVISION,
  MIRRORS,
} from "../lib/game-assets.js";
import { rewriteAssetUrls } from "../lib/asset-urls.js";

const path = "/game-assets/1games-rips/trackdash/game.data.unityweb";
const binary = Buffer.concat([Buffer.from("UnityWebData1.0\0"), Buffer.alloc(1024)]);
function fixture(options = {}) {
  const app = Fastify();
  // Every fixture gets its own cache directory: the disk cache outlives the
  // process, so a shared one would let one test serve another's bytes.
  const dir = mkdtempSync(join(tmpdir(), "aetheris-assets-"));
  registerGameAssets(app, { cacheDir: dir, ...options });
  app.addHook("onClose", async () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return app;
}

function bodyOf(result) {
  return Buffer.from(result.rawPayload);
}

test("mirrored HTML is served as a document even when GitHub labels it plain text", async () => {
  const html = "<!doctype html><html><title>Game</title></html>";
  const app = fixture({ fetchimpl: async () => new Response(html, { headers: { "content-type": "text/plain" } }) });
  try {
    const result = await app.inject("/game-assets/m/githack/user/repo/main/index.html");
    assert.equal(result.statusCode, 200);
    assert.match(result.headers["content-type"], /text\/html/);
    assert.equal(result.body, html);
  } finally { await app.close(); }
});

test("mirror MIME types support module scripts, streaming WASM, and JSON imports", async () => {
  const app = fixture({ fetchimpl: async url => new Response(
    url.endsWith(".WASM") ? Buffer.concat([Buffer.from([0,97,115,109]), Buffer.alloc(1024)]) : "{}",
    { headers: { "content-type": "text/plain" } },
  ) });
  try {
    for (const [name, type] of [["engine.mjs", "application/javascript"], ["game.WASM", "application/wasm"], ["config.json", "application/json"]]) {
      const result = await app.inject("/game-assets/m/githack/user/repo/main/" + name);
      assert.equal(result.statusCode, 200);
      assert.ok(result.headers["content-type"].startsWith(type));
    }
  } finally { await app.close(); }
});

test("game CDN rejects HTTP-200 errors and falls back only within jsDelivr", async () => {
  const urls = [];
  const app = fixture({ fetchimpl: async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, "error");
    assert.deepEqual(options.headers, { "accept-encoding": "identity" }, "only an identity hint is sent upstream; visitor credentials never are");
    return urls.length === 1
      ? new Response("429: Too Many Requests", { status: 200 })
      : new Response(binary, { headers: { "Content-Encoding": "br", "Set-Cookie": "bad=1" } });
  }});
  try {
    const result = await app.inject(path);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(await bodyOf(result), binary);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].includes("@" + GAME_ASSET_REVISION));
    assert.ok(urls[1].includes("@main/"));
    assert.ok(urls.every(url => url.startsWith("https://cdn.jsdelivr.net/gh/mynamescrax/1games-rips@")));
    assert.equal(result.headers["content-encoding"], undefined);
    assert.equal(result.headers["set-cookie"], undefined);
    await app.inject(path);
    assert.equal(urls.length, 2, "valid bytes are cached");
  } finally { await app.close(); }
});

test("failed assets return non-cacheable errors, not fake Unity data", async () => {
  let calls = 0;
  const app = fixture({ fetchimpl: async () => {
    calls++;
    return new Response("Failed to fetch repository", { status: 404 });
  }});
  try {
    const result = await app.inject(path);
    assert.equal(result.statusCode, 502);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(calls, 2);
    assert.equal(result.headers["retry-after"], "300");
    const retry = await app.inject(path);
    assert.equal(retry.statusCode, 503);
    assert.ok(Number(retry.headers["retry-after"]) > 290);
    assert.equal(calls, 2, "a cooldown prevents retry storms");
  } finally { await app.close(); }
});

test("split loaders wait out the relay cooldown and stop on a long missing-file delay", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const [page, start, end] of [
    ["adatewithdeath", "async function fetchPart(", "async function fetchAndMerge("],
    ["amandatheadventurer", "async function mergeFiles(", "function getParts("],
    ["plagueincevolved", "async function fetchPart(", "/* CONFIG ONLY */"],
  ]) {
    const html = readFileSync(new URL(`../public/assets/games/${page}.html`, import.meta.url), "utf8");
    const times = [], answers = [];
    const outage = now;
    const app = fixture({ fetchimpl: async url => {
      if (url.endsWith("missing.part1")) return new Response(null, { status: 404 });
      if (now === outage) return new Response(null, { status: 503 });
      return new Response(Uint8Array.of(42));
    } });
    try {
      const context = {
        Blob, URL: { createObjectURL: blob => blob }, loaded: 0, loadingText: {}, update() {},
        setTimeout(resolve, delay) { times.push(delay); now += delay; resolve(); },
        fetch: async file => {
          const res = await app.inject(opaqueAssetUrl("jsdelivr", `gh/u/r@main/${file}`));
          answers.push(res.statusCode);
          return new Response(res.rawPayload, { status: res.statusCode, headers: res.headers });
        },
      };
      vm.runInNewContext(html.slice(html.indexOf(start), html.indexOf(end)), context);
      const load = file => context.mergeFiles ? context.mergeFiles([file]) : context.fetchPart(file, file);
      const data = await load("game.zip.part1");
      assert.deepEqual([...new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data)], [42], page);
      await assert.rejects(load("missing.part1"), /HTTP 502/);
      assert.deepEqual(times, [10000], page);
      assert.deepEqual(answers, [502, 200, 502], page);
    } finally { await app.close(); }
  }
});

test("concurrent callers share an in-flight asset download", async () => {
  let calls = 0;
  const app = fixture({ fetchimpl: async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return new Response(binary);
  }});
  try {
    const results = await Promise.all([app.inject(path), app.inject(path)]);
    assert.ok(results.every(result => result.statusCode === 200));
    assert.equal(calls, 1);
  } finally { await app.close(); }
});

test("sixteen split downloads queue without rejecting a normal large game", async () => {
  let active = 0, maximum = 0;
  const app = fixture({ fetchimpl: async () => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return new Response(binary);
  }});
  try {
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => app.inject(path + ".part" + (i + 1))));
    assert.ok(results.every(result => result.statusCode === 200));
    assert.ok(maximum <= 4);
  } finally { await app.close(); }
});

test("binary validation distinguishes first and later split chunks", () => {
  const document = Buffer.from("<!doctype html><html><title>Game</title></html>");
  assert.equal(validGameAsset("index.html", document), true);
  assert.equal(validGameAsset("index.htm", document), true);
  assert.equal(validGameAsset("game.js", document), false);
  assert.equal(validGameAsset("game.data", document), false);
  assert.equal(validGameAsset("index.html", Buffer.from("429: Too Many Requests")), false);
  assert.equal(validGameAsset("x.data.unityweb", Buffer.from("429: Too Many Requests")), false);
  assert.equal(validGameAsset("x.data.unityweb", Buffer.alloc(1024)), false);
  assert.equal(validGameAsset("x.data.unityweb.part1", binary), true);
  assert.equal(validGameAsset("x.data.unityweb.part2", Buffer.alloc(1024)), true);
  assert.equal(validGameAsset("x.wasm.unityweb", Buffer.concat([Buffer.from([0,97,115,109]), Buffer.alloc(1024)])), true);
  const continuation = Buffer.alloc(1024, 0x94);
  assert.equal(validGameAsset("6b69ec426bff8a6bd4e760a1d5f507b9.wasm.part01", continuation), true);
  assert.equal(validGameAsset("6b69ec426bff8a6bd4e760a1d5f507b9.wasm.part00", continuation), false);
  assert.equal(validGameAsset("other.wasm.part01", continuation), false);
  // Nonzero byte ranges start inside a file and can begin with text like "404:" or "<html".
  assert.equal(validGameAsset("game.bin", Buffer.from("404: table entry"), { start: 64, end: 79, size: 1024 }), true);
  assert.equal(validGameAsset("game.bin", Buffer.from("<html>embedded string"), { start: 64, end: 84, size: 1024 }), true);
  assert.equal(validGameAsset("game.bin", Buffer.from("404: Not Found"), { start: 0, end: 13, size: 1024 }), false);
});

test("zero-based game manifests validate the header on part zero only", async () => {
  const wasm = Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 128, 16, 0]), Buffer.alloc(2047, 65)]);
  assert.ok(WebAssembly.validate(wasm));
  const continuation = wasm.subarray(1024);
  const app = fixture({ fetchimpl: async url => new Response(
    url.endsWith("1") ? continuation : url.includes("index2.wasm") ? wasm.subarray(0, 1024) : binary,
  ) });
  try {
    for (const [mirror, second] of [
      ["ghraw", "ParrrotVR/ultrapoolwebport/main/index2.wasm.part001"],
      ["jsdelivr", "gh/wasmdotrip/Peak-Port@main/Build/WebGL.data.unityweb.part001"],
      ["jsdelivr", "gh/dashiellbenton/ports@eba8ce5c67b504f01f3c536ffdbd4275e18d78b6/tmfds/Build/b70.data.unityweb.part001"],
      ["jsdelivr", "gh/docs-g-classroommyflies/rte@main/Build/Build.data.unityweb.part1"],
      ["jsdelivr", "gh/googleuserclassroomcontent/wassat@main/Build/FNaF_Shooter_GD.data.unityweb.part1"],
    ]) {
      const first = second.slice(0, -1) + "0";
      const a = await app.inject(opaqueAssetUrl(mirror, first));
      const b = await app.inject(opaqueAssetUrl(mirror, second));
      assert.equal(a.statusCode, 200, first);
      assert.equal(b.statusCode, 200, second);
      assert.deepEqual(b.rawPayload, continuation);
      if (second.includes(".wasm")) assert.ok(WebAssembly.validate(Buffer.concat([a.rawPayload, b.rawPayload])));
      assert.equal(validGameAsset(first, continuation), false);
      assert.equal(validGameAsset("other/" + second.split("/").pop(), continuation), false);
      assert.equal(validGameAsset(second, Buffer.alloc(32)), false);
      for (const error of ["<!DOCTYPE html>", "429: Too many requests", "Failed to fetch"]) {
        assert.equal(validGameAsset(second, Buffer.from(error.padEnd(1024))), false);
      }
    }
  } finally { await app.close(); }
});

test("the CDN relay rejects encoded traversal and enforces its cache budget", async () => {
  let calls = 0;
  const app = fixture({ maxCacheBytes: 1, fetchimpl: async () => {
    calls++;
    return new Response(binary);
  }});
  try {
    const invalid = await app.inject("/game-assets/1games-rips/game/%2e%2e%2fsecret");
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls, 0);
    await app.inject(path);
    await app.inject(path);
    assert.equal(calls, 2, "oversized entries are not retained");
  } finally { await app.close(); }
});

test("mirror relay serves any allowlisted static CDN through our origin", async () => {
  const urls = [];
  const js = "console.log('game');";
  const app = fixture({ fetchimpl: async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, "error");
    if (url.includes("NG.asm.js")) return new Response(binary);
    return new Response(js);
  }});
  try {
    const asm = await app.inject("/game-assets/m/jsdelivr/gh/bubbls/clusterarchive@b7c6a3b/Release/NG.asm.js");
    assert.equal(asm.statusCode, 200);
    assert.deepEqual(await bodyOf(asm), binary);
    assert.equal(urls[0], "https://cdn.jsdelivr.net/gh/bubbls/clusterarchive@b7c6a3b/Release/NG.asm.js");
    const script = await app.inject("/game-assets/m/fastly/gh/bubbls/clusterarchive@b7c6a3b/Release/UnityLoader.js");
    assert.equal(script.statusCode, 200);
    assert.equal(script.headers["content-type"], "application/javascript; charset=utf-8");
    assert.equal(urls[1], "https://fastly.jsdelivr.net/gh/bubbls/clusterarchive@b7c6a3b/Release/UnityLoader.js");
    await app.inject("/game-assets/m/jsdelivr/gh/bubbls/clusterarchive@b7c6a3b/Release/NG.asm.js");
    assert.equal(urls.length, 2, "mirror bytes are cached");
    const cors = await app.inject({ url: "/game-assets/m/fastly/gh/bubbls/clusterarchive@b7c6a3b/Release/UnityLoader.js", headers: { origin: "http://localhost:8080" } });
    assert.equal(cors.statusCode, 200);
    assert.equal(cors.headers["access-control-allow-origin"], "http://localhost:8080");
  } finally { await app.close(); }
});

test("mirror relay rejects unknown hosts, traversal and poisoned bodies", async () => {
  let calls = 0;
  const app = fixture({ fetchimpl: async (url) => {
    calls++;
    assert.ok(/^https:\/\/(?:cdn|fastly|gcore)\.jsdelivr\.net\/|^https:\/\/raw\.githubusercontent\.com\//.test(url), "never fetches outside the allowlist");
    return new Response("429: Too Many Requests", { status: 200 });
  }});
  try {
    assert.equal((await app.inject("/game-assets/m/evil/gh/x/y.js")).statusCode, 400);
    assert.equal((await app.inject("/game-assets/m/jsdelivr/gh/x/%2e%2e%2fsecret")).statusCode, 400);
    assert.equal((await app.inject("/game-assets/m/jsdelivr/")).statusCode, 400);
    assert.equal(calls, 0);
    const poisoned = await app.inject("/game-assets/m/jsdelivr/gh/bubbls/clusterarchive@b7c6a3b/Release/NG.asm.js");
    assert.equal(poisoned.statusCode, 502);
    assert.equal(poisoned.headers["cache-control"], "no-store");
    assert.equal((await app.inject("/game-assets/m/jsdelivr/gh/bubbls/clusterarchive@b7c6a3b/Release/NG.asm.js")).statusCode, 503);
    assert.equal(calls, 4, "each jsDelivr upstream plus the GitHub raw fallback is tried once; a cooldown then stops retries");
  } finally { await app.close(); }
});

test("the relay forwards the exact path the visitor asked for", async () => {
  const urls = [];
  const app = fixture({ fetchimpl: async (url) => {
    urls.push(url);
    return new Response("ok");
  }});
  try {
    // A jsDelivr path can carry an encoded space ("fruit%20ninja/"). The CDN
    // has to see the same path the browser would have sent directly, so the
    // raw request target is forwarded and never re-encoded.
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubbls/UGS-Assets@main/fruit%20ninja/Build/x.js");
    assert.equal(result.statusCode, 200);
    assert.equal(urls[0], "https://cdn.jsdelivr.net/gh/bubbls/UGS-Assets@main/fruit%20ninja/Build/x.js");
    // the decoded name still decides the content type
    const script = await app.inject("/game-assets/m/jsdelivr/gh/bubbls/UGS-Assets@main/x%2Ejs");
    assert.equal(script.headers["content-type"], "application/javascript; charset=utf-8");
  } finally { await app.close(); }
});

test("the relay refuses paths that could name another file", async () => {
  let calls = 0;
  const app = fixture({ fetchimpl: async () => {
    calls++;
    return new Response("ok");
  }});
  try {
    // encoded traversal, an encoded separator, a malformed escape and an
    // empty segment all name a different file than the visitor asked for
    assert.equal((await app.inject("/game-assets/m/jsdelivr/gh/x/%2e%2e%2fsecret")).statusCode, 400);
    assert.equal((await app.inject("/game-assets/m/jsdelivr/gh/x/a%2Fb")).statusCode, 400);
    assert.equal((await app.inject("/game-assets/m/jsdelivr/gh/x/%zz")).statusCode, 400);
    assert.equal((await app.inject("/game-assets/m/jsdelivr/gh/x//y")).statusCode, 400);
    assert.equal((await app.inject("/game-assets/m/jsdelivr/gh/x/y/")).statusCode, 400);
    assert.equal(calls, 0, "nothing is fetched for a refused path");
  } finally { await app.close(); }
});

test("Unity's compressed build type is a valid asset, not a poisoned body", () => {
  // A "Compressed" Unity build wraps its data in its own container, and the
  // WebGL framework file is the loader module itself. Neither is gzip, and
  // refusing them 502'd 3dash, BitLife and 10 Minutes Till Dawn.
  const compressed = Buffer.concat([
    Buffer.from([0x6b, 0x8d, 0x00]),
    Buffer.from("UnityWeb Compressed"),
    Buffer.alloc(1024, 0x41),
  ]);
  const module = Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from("var UnityModule = (function() {"),
    Buffer.alloc(1024, 0x41),
  ]);
  assert.equal(validGameAsset("x.data.unityweb", compressed), true);
  assert.equal(validGameAsset("x.wasm.unityweb", compressed), true);
  assert.equal(validGameAsset("x.wasm.framework.unityweb", module), true);
  assert.equal(validGameAsset("x.wasm.framework.unityweb.part1", module), true);
  const legacyFramework = Buffer.from("(function(Module) {\n" + " ".repeat(1024) + "});");
  assert.equal(validGameAsset("x.wasm.framework.unityweb", legacyFramework), true);
  assert.equal(validGameAsset("x.wasm.unityweb", legacyFramework), false);
  // the error bodies the check exists for are still refused
  assert.equal(validGameAsset("x.data.unityweb", Buffer.from("<!DOCTYPE html><html>")), false);
  assert.equal(validGameAsset("x.data.unityweb", Buffer.from("429: Too Many Requests")), false);
});

test("an empty script is a real file, an empty build is not", async () => {
  // The Construct 3 exports ship empty script stubs (fall-guys/redblackset.js
  // is an empty blob in the repository). The browser loads those without
  // trouble, so the relay must not turn them into a 502.
  assert.equal(validGameAsset("redblackset.js", Buffer.alloc(0)), true);
  assert.equal(validGameAsset("data.json", Buffer.alloc(0)), true);
  assert.equal(validGameAsset("x.data.unityweb", Buffer.alloc(0)), false);
  assert.equal(validGameAsset("x.wasm.unityweb", Buffer.alloc(0)), false);
  const app = fixture({ fetchimpl: async () => new Response(Buffer.alloc(0), {
    headers: { "content-type": "application/javascript" },
  }) });
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/x/y/fall-guys/redblackset.js");
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.length, 0);
  } finally { await app.close(); }
});

test("a blocked jsDelivr user still serves the file from GitHub", async () => {
  // jsDelivr answers 403 "User <name> is blocked" for abusive users, and the
  // file is still on GitHub. The path has no @ref, so the fallback has to
  // resolve the default branch.
  const urls = [];
  const app = fixture({ fetchimpl: async (url) => {
    urls.push(url);
    if (url.includes("jsdelivr")) {
      return new Response("User genizy is blocked.", { status: 403 });
    }
    return new Response(Buffer.alloc(1024, 0x42));
  }});
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/genizy/google-class/nova-craft/assets/pinwheel.png");
    assert.equal(result.statusCode, 200);
    assert.equal(
      urls.at(-1),
      "https://raw.githubusercontent.com/genizy/google-class/HEAD/nova-craft/assets/pinwheel.png",
    );
  } finally { await app.close(); }
});

test("the githack mirror is served from GitHub, not its dead redirect", async () => {
  // raw.githack.com is a 301 to raw.githubusercontent.com these days and the
  // relay refuses upstream redirects, so the mirror points at GitHub.
  const urls = [];
  const app = fixture({ fetchimpl: async (url) => {
    urls.push(url);
    return new Response("ok");
  }});
  try {
    const result = await app.inject("/game-assets/m/githack/gn-math/assets/main/198/TemplateData/progressFull.Dark.png");
    assert.equal(result.statusCode, 200);
    assert.equal(
      urls[0],
      "https://raw.githubusercontent.com/gn-math/assets/main/198/TemplateData/progressFull.Dark.png",
    );
    assert.ok(!urls.some((url) => url.includes("githack")), "no request goes to the redirecting host");
  } finally { await app.close(); }
});

test("bbcdn.githack is served from Bitbucket with the same path", async () => {
  // bbcdn is githack's Bitbucket front end: the path keeps Bitbucket's raw
  // shape ("user/repo/raw/ref/file"), so bitbucket.org serves it directly.
  const urls = [];
  const app = fixture({ fetchimpl: async (url) => {
    urls.push(url);
    return new Response("ok");
  }});
  try {
    const result = await app.inject("/game-assets/m/bbgithack/johnbones/john/raw/main/README.md");
    assert.equal(result.statusCode, 200);
    assert.equal(urls[0], "https://bitbucket.org/johnbones/john/raw/main/README.md");
  } finally { await app.close(); }
});

test("the worker only redirects hosts the relay has a mirror for", () => {
  // Absolute CDN URLs in game pages are redirected by the worker to the relay.
  // A host in the worker's map without a relay mirror would 400, and a host
  // missing from the map is fetched from the CDN directly, so keep them equal.
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("var MIRROR_HOSTS =");
  const to = source.indexOf("// One path segment of a relayed asset path");
  assert.ok(from !== -1 && to > from, "the worker host map is where we expect it");
  const context = {};
  vm.runInNewContext(source.slice(from, to) + "\nthis.hosts = MIRROR_HOSTS;", context);
  for (const [host, mirror] of Object.entries(context.hosts)) {
    assert.equal(host, host.toLowerCase(), `${host} is not lowercase`);
    assert.ok(MIRRORS[mirror], `${host} maps to unknown mirror "${mirror}"`);
  }
  // Every githack front end that appears in game pages is relayed.
  for (const host of ["raw.githack.com", "rawcdn.githack.com", "bbcdn.githack.com"])
    assert.ok(context.hosts[host], `${host} is not relayed`);
});

test("proxied aetheris games relay every host the worker mirrors", () => {
  // A proxied game fetches its CDN files from the page so the worker can
  // redirect them into /s/ (see scramjet-init.js). That only happens for the
  // hosts in RELAYED_HOSTS, so it must cover the worker's map.
  const swsource = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const swfrom = swsource.indexOf("var MIRROR_HOSTS =");
  const swto = swsource.indexOf("// One path segment of a relayed asset path");
  assert.ok(swfrom !== -1 && swto > swfrom, "the worker host map is where we expect it");
  const swcontext = {};
  vm.runInNewContext(
    swsource.slice(swfrom, swto) + "\nthis.hosts = MIRROR_HOSTS;",
    swcontext,
  );

  const source = readFileSync(
    new URL("../public/js/scramjet-init.js", import.meta.url),
    "utf8",
  );
  const from = source.indexOf("var RELAYED_HOSTS =");
  const to = source.indexOf("function relayedhost");
  assert.ok(from !== -1 && to > from, "the client host map is where we expect it");
  const context = {};
  vm.runInNewContext(
    source.slice(from, to) + "\nthis.hosts = RELAYED_HOSTS;",
    context,
  );
  for (const host of Object.keys(swcontext.hosts))
    assert.ok(context.hosts[host], `${host} is missing from RELAYED_HOSTS`);
});

test("every GitHub user-content host and GitHub raw link is relayed", () => {
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("function isproxiedurl");
  const to = source.indexOf("function mirrorfetchresponse");
  assert.ok(from !== -1 && to > from, "the worker redirect helpers are where we expect them");
  const context = {
    SITE_ORIGIN: "https://aetheris.test",
    URL,
    btoa,
    decodeURIComponent,
  };
  vm.runInNewContext(
    source.slice(from, to) + "\nthis.redirect = mirrorredirecturl;",
    context,
  );
  const redirect = context.redirect;
  const tokenof = (value) => {
    const match = /^https:\/\/aetheris\.test\/s\/([^/]+)\//.exec(value || "");
    assert.ok(match, `${value} is not an opaque relay URL`);
    return Buffer.from(match[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  };

  const raw = redirect("https://raw.githubusercontent.com/u/r/main/a/file.js", "GET");
  assert.equal(tokenof(raw), "ghraw:u/r/main/a");
  assert.ok(raw.endsWith("/file.js"));

  const object = redirect(
    "https://objects.githubusercontent.com/prod/a/b/chunk.1?X-Amz-Signature=abc%2Fdef",
    "GET",
  );
  assert.equal(tokenof(object), "ghuc:objects.githubusercontent.com/prod/a/b");
  assert.ok(object.endsWith("/chunk.1?X-Amz-Signature=abc%2Fdef"));

  const media = redirect("https://media.githubusercontent.com/u/r/main/big.bin", "GET");
  assert.equal(tokenof(media), "ghuc:media.githubusercontent.com/u/r/main");

  const images = redirect("https://user-images.githubusercontent.com/1/2.png", "GET");
  assert.equal(tokenof(images), "ghuc:user-images.githubusercontent.com/1");

  const github = redirect("https://github.com/u/r/raw/main/a/file.js", "GET");
  assert.equal(tokenof(github), "ghraw:u/r/main/a");

  const blob = redirect("https://github.com/u/r/blob/main/a/file.js?raw=true", "GET");
  assert.equal(tokenof(blob), "ghraw:u/r/main/a");

  const gist = redirect("https://gist.githubusercontent.com/u/1/raw/file.txt", "GET");
  assert.equal(tokenof(gist), "ghuc:gist.githubusercontent.com/u/1/raw");

  const jsdelivr = redirect("https://cdn.jsdelivr.net/gh/u/r@main/file.js?v=2", "GET");
  assert.ok(jsdelivr && !jsdelivr.includes("?v=2"), "other mirrors keep dropping the query");

  assert.equal(redirect("https://example.com/a/b/file.js", "GET"), null);
  assert.equal(redirect("https://raw.githubusercontent.com/u/r/main/f", "POST"), null);
});

test("the relay forwards signed GitHub queries and rejects other hosts", async () => {
  const urls = [];
  const app = fixture({ fetchimpl: async (url) => {
    urls.push(url);
    return new Response("ok");
  }});
  try {
    const signed =
      "https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/2?X-Amz-Signature=abc%2Fdef&response-content-type=application%2Foctet-stream";
    const mirror = await app.inject(
      "/game-assets/m/ghuc/objects.githubusercontent.com/github-production-release-asset-2e65be/1/2?X-Amz-Signature=abc%2Fdef&response-content-type=application%2Foctet-stream",
    );
    assert.equal(mirror.statusCode, 200);
    assert.equal(urls.at(-1), signed);

    const opaque =
      "/s/" + assetToken("ghuc", "media.githubusercontent.com/user/repo/main") + "/file.bin?X-Amz-Signature=1";
    assert.equal((await app.inject(opaque)).statusCode, 200);
    assert.equal(
      urls.at(-1),
      "https://media.githubusercontent.com/user/repo/main/file.bin?X-Amz-Signature=1",
    );

    const gist =
      "/s/" + assetToken("ghuc", "gist.githubusercontent.com/u/1/raw") + "/file.txt";
    assert.equal((await app.inject(gist)).statusCode, 200);
    assert.equal(urls.at(-1), "https://gist.githubusercontent.com/u/1/raw/file.txt");

    const before = urls.length;
    assert.equal((await app.inject("/game-assets/m/ghuc/evil.com/a/file")).statusCode, 400);
    assert.equal(
      (await app.inject("/game-assets/m/ghuc/objects.githubusercontent.com/a/b/c?x=" + "a".repeat(4200))).statusCode,
      400,
    );
    assert.equal(urls.length, before, "nothing is fetched for a refused host or query");
  } finally { await app.close(); }
});

test("an opaque URL carries the mirror and the directory, not the CDN layout", async () => {
  const urls = [];
  const app = fixture({ fetchimpl: async (url) => {
    urls.push(url);
    return new Response("ok");
  }});
  try {
    const opaque = opaqueAssetUrl("jsdelivr", "gh/bubbls/UGS-Assets@ac5cdfc0042aca584e72619375b4aca948a9243c/merge.js");
    assert.ok(opaque.startsWith("/s/"), "the opaque URL hides the mirror and the repo");
    assert.ok(opaque.endsWith("/merge.js"), "the file name stays readable");
    assert.ok(!opaque.includes("jsdelivr"), "the mirror is not in the URL");
    assert.ok(!opaque.includes("UGS-Assets"), "the repo is not in the URL");

    const result = await app.inject(opaque);
    assert.equal(result.statusCode, 200);
    assert.equal(
      urls[0],
      "https://cdn.jsdelivr.net/gh/bubbls/UGS-Assets@ac5cdfc0042aca584e72619375b4aca948a9243c/merge.js",
      "the opaque URL fetches the same file",
    );
  } finally { await app.close(); }
});

test("an opaque URL is refused when the token does not decode", async () => {
  let calls = 0;
  const app = fixture({ fetchimpl: async () => {
    calls++;
    return new Response("ok");
  }});
  try {
    assert.equal((await app.inject("/s/not-base64!!/x.js")).statusCode, 400);
    assert.equal((await app.inject("/s/" + Buffer.from("evil:gh/x").toString("base64url") + "/x.js")).statusCode, 400);
    assert.equal((await app.inject("/s/" + Buffer.from("jsdelivr:gh/x/%2e%2e%2fsecret").toString("base64url") + "/x.js")).statusCode, 400);
    assert.equal((await app.inject("/s/" + Buffer.from("jsdelivr:gh/x").toString("base64url") + "/%2e%2e%2fsecret")).statusCode, 400);
    assert.equal(calls, 0, "nothing is fetched for a refused token");
  } finally { await app.close(); }
});

test("a relay failure is still a CORS response", async () => {
  // A 502 without the origin header is reported by the browser as a CORS
  // error, and the real status never reaches the page.
  const app = fixture({ fetchimpl: async () => {
    throw new Error("upstream is down");
  }});
  try {
    const result = await app.inject({
      url: "/s/" + assetToken("jsdelivr", "gh/x/y") + "/file.js",
      headers: { origin: "null" },
    });
    assert.equal(result.statusCode, 502);
    assert.equal(result.headers["access-control-allow-origin"], "null");
    assert.match(result.headers["access-control-expose-headers"], /Retry-After/);
    assert.equal(result.headers["retry-after"], "10");
    assert.equal(result.headers.vary, "Origin");
  } finally { await app.close(); }
});

test("a refused relay path is still a CORS response", async () => {
  const app = fixture({ fetchimpl: async () => new Response("ok") });
  try {
    const result = await app.inject({
      url: "/s/not-base64!!/x.js",
      headers: { origin: "https://aetheris.win" },
    });
    assert.equal(result.statusCode, 400);
    assert.equal(result.headers["access-control-allow-origin"], "https://aetheris.win");
  } finally { await app.close(); }
});

test("a relay answer that never reaches a route is still a CORS response", async () => {
  // Fastify answers a path it does not know itself, and that answer has no
  // CORS header unless the relay puts one there.
  const app = fixture({ fetchimpl: async () => new Response("ok") });
  try {
    const result = await app.inject({
      url: "/s",
      headers: { origin: "https://aetheris.win" },
    });
    assert.equal(result.statusCode, 404);
    assert.equal(result.headers["access-control-allow-origin"], "https://aetheris.win");
    assert.equal(result.headers.vary, "Origin");
    // an answer outside the relay keeps its own headers
    const other = await app.inject({
      url: "/not-the-relay",
      headers: { origin: "https://aetheris.win" },
    });
    assert.equal(other.headers["access-control-allow-origin"], undefined);
  } finally { await app.close(); }
});

test("a cached game page is never older than the current version", async () => {
  // The game pages are served with a week of stale-while-revalidate. A
  // fixed cache key would keep handing out the copy the browser cached a
  // week ago, so a visitor never sees the fix that was deployed since.
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("var GAMEPAGE_VERSION");
  const to = source.indexOf("// --- proxy ad/tracker blocking ---");
  assert.ok(from !== -1 && to > from, "the game page cache is where we expect it");
  const fetched = [];
  const context = {
    URL,
    Request,
    Headers,
    Response,
    fetch: async (url) => {
      fetched.push(String(url));
      return new Response("<html></html>", {
        headers: { "content-type": "text/html" },
      });
    },
    caches: {
      open: async () => ({
        match: async () => undefined,
        put: async () => {},
        keys: async () => [],
      }),
    },
  };
  vm.runInNewContext(
    source.slice(from, to) + "\nthis.gamepageresponse = gamepageresponse;",
    context,
  );
  const request = new Request("https://aetheris.win/assets/games/fallguys.html");
  const result = await context.gamepageresponse(request);
  assert.equal(result.status, 200);
  assert.equal(fetched.length, 1);
  assert.ok(
    /[?&]v=/.test(fetched[0]),
    "the page is fetched under a versioned URL: " + fetched[0],
  );
});

test("the worker puts the CORS header back on a failed relay answer", async () => {
  // Cloudflare replaces a 5xx from the origin with its own error page, and
  // that page has no CORS header: the browser would report a CORS error
  // instead of the status. The worker is the last place to add it.
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("function isrelaypath(");
  const to = source.indexOf("function shouldbypass(");
  assert.ok(from !== -1 && to > from, "the relay helper is where we expect it");
  const context = {
    Headers,
    Response,
    fetch: async () => new Response("error code: 502", { status: 502 }),
  };
  vm.runInNewContext(
    source.slice(from, to) + "\nthis.relayresponse = relayresponse;",
    context,
  );
  const request = new Request("https://aetheris.win/s/token/x.js", {
    headers: { Origin: "null" },
  });
  const failed = await context.relayresponse(request);
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get("access-control-allow-origin"), "null");
  assert.equal(failed.headers.get("vary"), "Origin");
  // a good answer is handed over untouched
  context.fetch = async () => new Response("ok", { status: 200 });
  const good = await context.relayresponse(request);
  assert.equal(good.status, 200);
  assert.equal(good.headers.get("access-control-allow-origin"), null);
});

test("the worker fetches mirror bodies without a synthetic cross-origin redirect", async () => {
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("function mirrorfetchresponse(");
  const to = source.indexOf("function shouldbypass(");
  assert.ok(from !== -1 && to > from, "the redirect helper is where we expect it");
  let forwarded;
  const context = { Response, Request, Headers, fetch: async request => {
    forwarded = request;
    return new Response("bytes", { headers: { "Access-Control-Allow-Origin": "*" } });
  } };
  vm.runInNewContext(source.slice(from, to) + "\nthis.build = mirrorfetchresponse;", context);
  const target = "https://aetheris.win/s/token/build.wasm.unityweb";
  const res = await context.build(new Request("https://cdn.jsdelivr.net/gh/a/b/file", { headers: { Range: "bytes=0-1023", Cookie: "private" } }), target);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "bytes");
  assert.equal(res.url, "");
  assert.equal(res.redirected, false);
  assert.equal(forwarded.url, target);
  assert.equal(forwarded.credentials, "omit");
  assert.equal(forwarded.headers.get("Range"), "bytes=0-1023");
  assert.equal(forwarded.headers.get("Cookie"), null);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.ok(!source.includes("Response.redirect(mirrorurl"), "no header-less redirect is left");
});

test("forwarded streams hold the worker alive until completion or cancellation", async () => {
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("function keepstreamalive(");
  const to = source.indexOf("function shouldbypass(", from);
  const context = { Response, ReadableStream };
  vm.runInNewContext(source.slice(from, to) + "\nthis.wrap = keepstreamalive;", context);
  for (const outcome of ["complete", "cancel", "error"]) {
    let controller, lifetime, finished = false;
    const stream = new ReadableStream({ start(value) { controller = value; } });
    const wrapped = context.wrap(new Response(stream), { waitUntil(promise) { lifetime = promise; } });
    lifetime.then(() => { finished = true; });
    await new Promise(setImmediate);
    assert.equal(finished, false);
    if (outcome === "cancel") await wrapped.body.cancel();
    else if (outcome === "error") {
      controller.error(new Error("disconnected"));
      await assert.rejects(wrapped.text(), /disconnected/);
    } else {
      controller.enqueue(new TextEncoder().encode("asset"));
      controller.close();
      assert.equal(await wrapped.text(), "asset");
    }
    await lifetime;
    assert.equal(finished, true);
  }
});

test("a restarted worker waits for proxy registration and times out without an origin fallback", async () => {
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("async function waitforproxyroute(");
  const to = source.indexOf("function shouldbypass(", from);
  let checks = 0;
  const event = {};
  const context = {
    setTimeout(callback) { queueMicrotask(callback); },
    $scramjetController: { shouldRoute(value) { assert.equal(value, event); return ++checks === 4; } },
  };
  vm.runInNewContext(source.slice(from, to) + "\nthis.wait = waitforproxyroute;", context);
  await context.wait(event);
  assert.equal(checks, 4);
  context.$scramjetController.shouldRoute = () => false;
  await assert.rejects(context.wait(event), /did not reconnect/);
  assert.ok(source.includes("if (!shouldroute && !proxied) return;"));
});

test("the service worker relays the same paths as the relay does", () => {
  // The worker redirects absolute CDN URLs to the relay, so its path rules
  // have to match the relay's: a path the worker accepts but the relay
  // refuses ends in a 400, and one the worker refuses is fetched from the CDN
  // directly. Pull the worker's rules out of the shipped file and compare.
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("var SEGMENT =");
  const to = source.indexOf("// Absolute CDN URLs hardcoded");
  assert.ok(from !== -1 && to > from, "the worker segment rules are where we expect them");
  const context = { decodeURIComponent, btoa };
  vm.runInNewContext(
    source.slice(from, to) + "\nthis.validsegment = validsegment;\nthis.assettoken = assettoken;",
    context,
  );
  const segments = [
    "x.js",
    "UnityLoader.js",
    "fruit%20ninja",
    "a%2Fb",
    "%2e%2e%2f",
    "%2E%2E",
    "..",
    ".",
    "",
    "a b",
    "a%zz",
    "x%25y",
    "UPPER@main",
  ];
  for (const segment of segments) {
    assert.equal(
      Boolean(context.validsegment(segment)),
      decodeAssetSegment(segment) !== null,
      `the worker and the relay disagree about "${segment}"`,
    );
  }
  // the worker builds the same opaque tokens as the relay
  for (const [mirror, dir] of [
    ["jsdelivr", "gh/bubbls/UGS-Assets@ac5cdfc0042aca584e72619375b4aca948a9243c"],
    ["ghraw", "ParrrotVR/ultrapoolwebport/main"],
    ["cdnjs", "ajax/libs/jquery/3.7.1"],
  ]) {
    assert.equal(context.assettoken(mirror, dir), assetToken(mirror, dir), `${mirror} ${dir}`);
  }
});

test("a page shows opaque URLs instead of the CDN layout", () => {
  const html = [
    '<base href="/game-assets/m/jsdelivr/gh/bubbls/UGS-Assets@main/10minutestilldawn/">',
    '<script src="/game-assets/m/jsdelivr/gh/bubbls/UGS-Assets@ac5cdf/merge.js"></script>',
    '<img src="/game-assets/m/ghraw/ParrrotVR/ultrapoolwebport/main/index2.png">',
    '<a href="/game-assets/m/jsdelivr/gh/x/y.js?v=2">',
  ].join("\n");
  const rewritten = rewriteAssetUrls(html);
  assert.ok(!rewritten.includes("/game-assets/m/"), "no relay URL is left in the page");
  assert.ok(!rewritten.includes("jsdelivr"), "no mirror is named");
  assert.ok(!rewritten.includes("UGS-Assets"), "no repo is named");
  assert.ok(rewritten.includes('href="/s/'), "the base href points at the relay");
  assert.ok(rewritten.includes("/merge.js\""), "the file name stays readable");
  assert.ok(rewritten.includes("?v=2"), "a query string survives");
  // a URL the relay would not serve is left alone
  const unknown = rewriteAssetUrls('<img src="/game-assets/m/nosuchmirror/x/y.png">');
  assert.ok(unknown.includes("/game-assets/m/nosuchmirror/"), "an unknown mirror is untouched");
});

test("disc-sized archives pass HEAD probes while oversized files remain rejected", async () => {
  const app = fixture({ fetchimpl: async (url, options) => {
    assert.equal(options.method, "HEAD");
    return new Response(null, { headers: { "content-type": "application/zip", "content-length": url.includes("too-big") ? String(1024 ** 3 + 1) : "651685430" } });
  } });
  try {
    const result = await app.inject({ method: "HEAD", url: "/game-assets/m/bbgithack/user/repo/raw/main/game.zip" });
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["content-length"], "651685430");
    const rejected = await app.inject({ method: "HEAD", url: "/game-assets/m/bbgithack/user/repo/raw/main/too-big.zip" });
    assert.equal(rejected.statusCode, 502);
  } finally { await app.close(); }
});

test("HEAD probes keep response cache hooks and report sizes without downloading the body", async () => {
  const calls = [];
  const app = fixture({ fetchimpl: async (url, options) => {
    calls.push({ url, method: options.method || "GET" });
    if (options.method === "HEAD") {
      return new Response(null, { headers: { "content-length": "20893373" } });
    }
    return new Response(binary);
  }});
  // The site's pull-zone cache policy runs in a global onSend hook.
  app.addHook("onSend", async (_req, reply) => {
    reply.header("CDN-Cache-Control", "no-store");
  });
  const url = "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1?v=2";
  try {
    const head = await app.inject({ method: "HEAD", url });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-length"], "20893373");
    assert.equal(head.headers["cdn-cache-control"], "no-store");
    assert.equal(head.rawPayload.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "HEAD", "the body is never fetched for a size probe");
    // cached for the next probe, so a split loader asks upstream only once
    const cached = await app.inject({ method: "HEAD", url });
    assert.equal(cached.headers["cdn-cache-control"], "no-store");
    assert.equal(calls.length, 1);
  } finally { await app.close(); }
});

test("HEAD preserves unknown lengths and uses a completed GET ahead of older probes", async () => {
  const calls = [];
  const app = fixture({ fetchimpl: async (url, { method }) => {
    calls.push(method || "GET");
    if (!method) return new Response(binary);
    const headers = url.endsWith("encoded") ? { "content-length": "47", "content-encoding": "gzip" } : {};
    return new Response(null, { headers });
  } });
  try {
    for (const url of [path, "/game-assets/m/ghraw/u/r/main/encoded"]) {
      const probe = await app.inject({ method: "HEAD", url });
      assert.equal(probe.statusCode, 200);
      assert.equal(probe.headers["content-length"], undefined);
      assert.equal(probe.headers["accept-ranges"], "bytes");
      assert.equal(probe.rawPayload.length, 0);
      assert.equal((await app.inject(url)).statusCode, 200);
      const warm = await app.inject({ method: "HEAD", url });
      assert.equal(warm.headers["content-length"], String(binary.length));
      assert.equal(warm.rawPayload.length, 0);
    }
    assert.deepEqual(calls, ["HEAD", "GET", "HEAD", "GET"]);
  } finally { await app.close(); }
});

test("one-byte probes, open ranges and suffixes work cold and from memory without replacing the build", async () => {
  const url = opaqueAssetUrl("ghraw", "NotRexed/HowToFishPort/main/Build/WebGL.wasm");
  const bytes = Buffer.concat([Buffer.from([0, 97, 115, 109]), Buffer.alloc(1020, 77)]);
  const ranges = new Map([["bytes=0-0", [0, 0]], ["bytes=2-7", [2, 7]], ["bytes=999-", [999, 1023]],
    ["bytes=-8", [1016, 1023]], ["bytes=1022-2000", [1022, 1023]]]);
  const calls = [];
  const app = fixture({ fetchimpl: async (_url, { headers }) => {
    calls.push(headers.range);
    if (!headers.range) return new Response(bytes);
    if (headers.range === "bytes=1024-") return new Response(null, { status: 416, headers: { "content-range": "bytes */1024" } });
    const [start, end] = ranges.get(headers.range);
    return new Response(bytes.subarray(start, end + 1), {
      status: 206, headers: { "content-range": `bytes ${start}-${end}/1024` },
    });
  } });
  try {
    for (const warm of [false, true]) {
      for (const [range, [start, end]] of ranges) {
        const r = await app.inject({ url, headers: { range, origin: "null" } });
        assert.equal(r.statusCode, 206, range);
        assert.equal(r.headers["content-range"], `bytes ${start}-${end}/1024`);
        assert.equal(r.headers["accept-ranges"], "bytes");
        assert.equal(r.headers["access-control-allow-origin"], "null");
        assert.equal(r.headers["content-length"], String(end - start + 1));
        assert.deepEqual(r.rawPayload, bytes.subarray(start, end + 1));
      }
      const beyond = await app.inject({ url, headers: { range: "bytes=1024-" } });
      assert.equal(beyond.statusCode, 416);
      assert.equal(beyond.headers["content-range"], "bytes */1024");
      assert.equal(beyond.headers["cache-control"], "no-store");
      const full = await app.inject({ url, headers: warm ? { range: "bytes=1-2,4-5" } : {} });
      assert.equal(full.statusCode, 200);
      assert.deepEqual(full.rawPayload, bytes);
    }
    assert.deepEqual(calls, [...ranges.keys(), "bytes=1024-", undefined]);
  } finally { await app.close(); }
});

test("an ignored cold range stops a sized stream early and sizes a chunked stream on disk", async () => {
  const size = 5 * 1024 * 1024;
  let pulls = 0, cancelled = false;
  const calls = [];
  const app = fixture({ fetchimpl: async (url, { headers }) => {
    calls.push(headers.range);
    if (url.endsWith("chunked.bin")) return new Response(Buffer.alloc(size, 8));
    return new Response(new ReadableStream({
      pull(controller) {
        if (pulls++ === size / 65536) controller.close();
        else controller.enqueue(Buffer.alloc(65536, 7));
      },
      cancel() { cancelled = true; },
    }), { headers: { "content-length": String(size) } });
  } });
  try {
    const root = "/game-assets/m/ghraw/u/r/main/";
    const probe = await app.inject({ url: root + "sized.bin", headers: { range: "bytes=0-0" } });
    assert.equal(probe.statusCode, 206);
    assert.equal(probe.headers["content-range"], `bytes 0-0/${size}`);
    assert.deepEqual([...probe.rawPayload], [7]);
    assert.ok(cancelled && pulls < 5, "the rest of the full body was cancelled");
    const url = root + "chunked.bin";
    const tail = await app.inject({ url, headers: { range: `bytes=${size - 2}-` } });
    assert.equal(tail.statusCode, 206);
    assert.equal(tail.headers["content-range"], `bytes ${size - 2}-${size - 1}/${size}`);
    assert.deepEqual([...tail.rawPayload], [8, 8]);
    const head = await app.inject({ url, method: "HEAD" });
    assert.equal(head.headers["content-length"], String(size));
    assert.equal(head.headers["accept-ranges"], "bytes");
    assert.deepEqual(calls, ["bytes=0-0", `bytes=${size - 2}-`]);
  } finally { await app.close(); }
});

test("chunked probes and bounded slices also work with disk caching disabled", async () => {
  const previous = process.env.GAME_ASSET_DISK_CACHE_MB;
  let register;
  try {
    process.env.GAME_ASSET_DISK_CACHE_MB = "0";
    ({ registerGameAssets: register } = await import("../lib/game-assets.js?range-no-disk"));
  } finally {
    if (previous === undefined) delete process.env.GAME_ASSET_DISK_CACHE_MB;
    else process.env.GAME_ASSET_DISK_CACHE_MB = previous;
  }
  const app = Fastify();
  const size = 5 * 1024 * 1024 + 7;
  const bytes = Buffer.alloc(size, 6).fill(8, size - 7);
  register(app, { fetchimpl: async () => new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < size; i += 65536) controller.enqueue(bytes.subarray(i, i + 65536));
      controller.close();
    },
  })) });
  try {
    const url = "/game-assets/m/ghraw/u/r/main/chunked.bin";
    for (const [range, start, end] of [["bytes=0-0", 0, 0], ["bytes=-12", size - 12, size - 1],
      [`bytes=${size - 9}-${size + 1}`, size - 9, size - 1]]) {
      const res = await app.inject({ url, headers: { range } });
      assert.equal(res.statusCode, 206);
      assert.equal(res.headers["content-range"], `bytes ${start}-${end}/${size}`);
      assert.deepEqual(res.rawPayload, bytes.subarray(start, end + 1));
    }
    const full = await app.inject({ url, headers: { range: "bytes=0-" } });
    assert.equal(full.statusCode, 200, "an unbounded request gets the full stream when there is nowhere to store it");
    assert.equal(full.headers["accept-ranges"], "none");
    assert.ok(full.rawPayload.equals(bytes));
  } finally { await app.close(); }
});

test("HEAD stays independent of stalled GETs, small probes release slots, and whole ranges populate cache", async () => {
  const size = 5 * 1024 * 1024;
  const bytes = Buffer.alloc(size, 61);
  let releaseStalled, releaseProbes;
  const stalled = new Promise(resolve => { releaseStalled = resolve; });
  const hold = new Promise(resolve => { releaseProbes = resolve; });
  let probeChunks = 0;
  let fullCalls = 0;
  const app = fixture({ fetchimpl: async (url, { method, signal }) => {
    if (url.endsWith("stalled.bin")) {
      if (method === "HEAD") return new Response(null, { headers: { "content-length": "9876" } });
      await new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        stalled.then(resolve);
      });
      return new Response("ok");
    }
    if (url.includes("probe-")) {
      let sent = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (sent <= 4 * 1024 * 1024) {
            controller.enqueue(Buffer.alloc(1024 * 1024, 5));
            sent += 1024 * 1024;
            return;
          }
          probeChunks++;
          await hold;
          controller.close();
        },
      }));
    }
    if (url.endsWith("whole-big.bin")) {
      fullCalls++;
      return new Response(bytes, {
        status: 206,
        headers: { "content-range": `bytes 0-${size - 1}/${size}` },
      });
    }
    if (url.endsWith("whole-small.bin")) {
      fullCalls++;
      const small = Buffer.alloc(1024, 9);
      return new Response(small, {
        status: 206,
        headers: { "content-range": "bytes 0-1023/1024" },
      });
    }
    return new Response("fast");
  } });
  try {
    const root = "/game-assets/m/ghraw/u/r/main/";
    const hung = app.inject(root + "stalled.bin");
    await new Promise(resolve => setTimeout(resolve, 20));
    const head = await app.inject({ method: "HEAD", url: root + "stalled.bin" });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-length"], "9876");
    releaseStalled();
    await hung;

    const probes = [1, 2, 3, 4].map(n => app.inject({ url: `${root}probe-${n}.bin`, headers: { range: "bytes=0-0" } }));
    const deadline = Date.now() + 2000;
    while (probeChunks < 4 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.equal(probeChunks, 4);
    assert.equal((await app.inject(root + "unrelated.bin")).body, "fast", "four 1-byte chunked probes must not starve download slots");
    releaseProbes();
    for (const res of await Promise.all(probes)) assert.equal(res.statusCode, 206);

    for (const [name, expected] of [["whole-big.bin", size], ["whole-small.bin", 1024]]) {
      const before = fullCalls;
      const first = await app.inject({ url: root + name, headers: { range: "bytes=0-" } });
      assert.equal(first.statusCode, 206);
      assert.equal(first.headers["content-range"], `bytes 0-${expected - 1}/${expected}`);
      assert.equal(first.rawPayload.length, expected);
      const second = await app.inject(root + name);
      assert.equal(second.statusCode, 200);
      assert.equal(second.rawPayload.length, expected);
      assert.equal(fullCalls - before, 1, `${name}: bytes=0- populated cache for later GETs`);
    }
  } finally {
    releaseStalled?.();
    releaseProbes?.();
    await app.close();
  }
});

test("a cold partial response cannot satisfy a simultaneous full GET or escape the size cap", async () => {
  const app = fixture({ maxFileBytes: 1000, fetchimpl: async (url, { headers }) => {
    await new Promise(setImmediate);
    if (url.endsWith("x.bin") && !headers.range) return new Response("abcdefgh");
    return new Response("b", { status: 206, headers: {
      "content-range": url.endsWith("big.bin") ? "bytes 1-1/1001" : "bytes 1-1/8",
    } });
  } });
  try {
    const root = "/game-assets/m/ghraw/u/r/main/";
    const slice = name => app.inject({ url: root + name, headers: { range: "bytes=1-1" } });
    const [part, full] = await Promise.all([slice("x.bin"), app.inject(root + "x.bin")]);
    assert.equal(part.payload, "b");
    assert.equal(full.payload, "abcdefgh");
    assert.equal((await slice("big.bin")).statusCode, 502);
    assert.equal((await app.inject(root + "unsolicited.bin")).statusCode, 502);
  } finally { await app.close(); }
});

test("a range never inherits a full stream when its first reader disconnects", { timeout: 5000 }, async () => {
  const bytes = Buffer.alloc(5 * 1024 * 1024, 65);
  bytes.write("XYZ", 4096);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const app = fixture({ fetchimpl: async (_url, { signal }) => {
    await hold;
    signal.throwIfAborted();
    // The mirror ignores Range, so the relay must extract the requested bytes.
    return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  } });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const url = "/game-assets/m/ghraw/u/r/main/shared.bin";
  try {
    const first = http.get(base + url).on("error", () => {});
    const [, response] = await once(app.server, "request");
    const part = fetch(base + url, { headers: { range: "bytes=4096-4098" } });
    await once(app.server, "request");
    const closed = once(response, "close");
    first.destroy();
    await closed;
    release();
    const result = await part;
    assert.equal(result.status, 206);
    assert.equal(result.headers.get("content-range"), `bytes 4096-4098/${bytes.length}`);
    assert.equal(await result.text(), "XYZ");
    assert.ok((await app.inject(url)).rawPayload.equals(bytes));
  } finally {
    release();
    await app.close();
  }
});

test("large assets stream instead of being buffered whole", async () => {
  const size = 20 * 1024 * 1024;
  let upstreamCalls = 0;
  const app = fixture({ fetchimpl: async () => {
    upstreamCalls++;
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < size / 65536; i++) controller.enqueue(new Uint8Array(65536));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-length": String(size) } });
  }});
  try {
    const url = "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1";
    const [result, follower] = await Promise.all([app.inject(url), app.inject(url)]);
    assert.equal(result.statusCode, 200);
    assert.equal(
      result.headers["content-length"],
      String(size),
      "the size of the build is passed on, or the Unity loader shows no progress at all",
    );
    assert.equal(
      result.headers["cache-control"],
      "public, max-age=300",
      "a build that is still on its way may not sit in the browser for a year",
    );
    assert.equal((await bodyOf(result)).length, size);
    assert.equal(follower.statusCode, 200);
    assert.equal(follower.headers["accept-ranges"], "bytes");
    assert.equal((await bodyOf(follower)).length, size);
    assert.equal(upstreamCalls, 1);
    // The build is on disk now, so the second visitor gets it from there
    // instead of pulling it through the VPS again.
    const again = await app.inject(url);
    assert.equal(again.statusCode, 200);
    assert.equal((await bodyOf(again)).length, size);
    assert.equal(again.headers["content-length"], String(size), "a cached build is served from disk");
    assert.equal(
      again.headers["cache-control"],
      "public, max-age=300",
      "a build on a moving ref keeps the short life, a pinned one may be kept for a year",
    );
    assert.equal(again.headers["accept-ranges"], "bytes");
  } finally { await app.close(); }
});

test("a build whose length cannot be trusted is served without one", async () => {
  // A compressed body was decoded on the way in, so the length in the header
  // describes the compressed bytes. Sending it would cut the build short.
  const size = 20 * 1024 * 1024;
  const app = fixture({ fetchimpl: async () => {
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < size / 65536; i++) controller.enqueue(new Uint8Array(65536));
        controller.close();
      },
    });
    return new Response(body, {
      headers: { "content-length": String(size / 2), "content-encoding": "br" },
    });
  }});
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1");
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["content-length"], undefined, "a length we cannot trust is not sent");
    assert.equal((await bodyOf(result)).length, size);
  } finally { await app.close(); }
});

test("a visitor that walks away leaves no half-written build behind", async () => {
  const size = 20 * 1024 * 1024;
  const dir = mkdtempSync(join(tmpdir(), "aetheris-assets-"));
  const app = Fastify();
  registerGameAssets(app, { cacheDir: dir, fetchimpl: async () => {
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < size / 65536; i++) controller.enqueue(new Uint8Array(65536));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-length": String(size) } });
  }});
  try {
    // The client goes away after the first chunk.
    await app.inject({
      url: "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1",
      payload: undefined,
      simulate: { end: true, split: true },
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    const leftovers = readdirSync(dir).filter(name => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "an abandoned transfer leaves no temp file");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function interrupted(bytes, cut, headers, status = 200) {
  let sent = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent === cut) return controller.error(new Error("upstream stalled"));
      const end = Math.min(cut, sent + 65536);
      controller.enqueue(bytes.subarray(sent, end));
      sent = end;
    },
  }), { headers, status });
}

test("interrupted builds resume by validator or commit and replay matching full bodies without duplication", async () => {
  const size = 5 * 1024 * 1024, cut = 1024 * 1024 + 9;
  const bytes = Buffer.alloc(size, 42).fill(17, 0, cut);
  for (const { etag, pinned, partial } of [
    { etag: '"a"', partial: true }, { pinned: true, partial: true },
    { etag: '"a"' }, { etag: 'W/"a"' }, {},
  ]) {
    const calls = [];
    const url = `/game-assets/m/jsdelivr/gh/u/r@${pinned ? GAME_ASSET_REVISION : "main"}/build.bin`;
    const app = fixture({ fetchimpl: async (url, { headers }) => {
      calls.push({ url, ...headers });
      const meta = { "content-length": String(size) };
      if (etag) meta.etag = etag;
      if (calls.length === 1) return interrupted(bytes, cut, meta);
      if (partial) return new Response(bytes.subarray(cut), { status: 206, headers: {
        ...meta, "content-range": `bytes ${cut}-${size - 1}/${size}`, "content-length": String(size - cut),
      } });
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, cut - 100));
        controller.enqueue(bytes.subarray(cut - 100));
        controller.close();
      } }), { headers: meta });
    } });
    try {
      const first = await app.inject(url);
      assert.equal(first.statusCode, 200);
      assert.ok(first.rawPayload.equals(bytes));
      const cached = await app.inject(url);
      assert.ok(cached.rawPayload.equals(bytes));
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0].url, calls[1].url);
      assert.equal(calls[1].range, pinned || etag === '"a"' ? `bytes=${cut}-` : undefined);
      assert.equal(calls[1]["if-range"], etag === '"a"' ? etag : undefined);
    } finally { await app.close(); }
  }

  // Distinct mirrors can emit different strong ETags for the same pinned commit.
  const calls = [];
  const pinnedUrl = `/game-assets/m/jsdelivr/gh/u/r@${GAME_ASSET_REVISION}/same-commit.bin`;
  const app = fixture({ fetchimpl: async (_url, { headers }) => {
    calls.push(headers);
    if (calls.length === 1) return interrupted(bytes, cut, { etag: '"mirror-1"', "content-length": String(size) });
    return new Response(bytes, { headers: { etag: '"mirror-2"', "content-length": String(size) } });
  } });
  try {
    const res = await app.inject(pinnedUrl);
    assert.equal(res.statusCode, 200);
    assert.ok(res.rawPayload.equals(bytes));
    assert.equal(calls.length, 2);
  } finally { await app.close(); }
});

test("an interrupted cold slice resumes at its absolute offset and stops at the requested end", async () => {
  const size = 5 * 1024 * 1024, start = 65543, end = size - 100, cut = 262155;
  const bytes = Buffer.alloc(size, 42).fill(5, 0, start).fill(18, start, start + cut).fill(7, end + 1);
  const wanted = bytes.subarray(start, end + 1);
  const range = `bytes=${start}-${end}`;
  for (const ignored of [false, true]) {
    const calls = [];
    const app = fixture({ fetchimpl: async (_url, { headers }) => {
      calls.push(headers.range);
      const etag = '"same-file"';
      if (calls.length === 1) return interrupted(wanted, cut, {
        etag, "content-range": `bytes ${start}-${end}/${size}`,
      }, 206);
      if (ignored) return new Response(bytes, { headers: { etag, "content-length": String(size) } });
      return new Response(wanted.subarray(cut), { status: 206, headers: {
        etag, "content-range": `bytes ${start + cut}-${end}/${size}`,
      } });
    } });
    try {
      const res = await app.inject({ url: "/game-assets/m/jsdelivr/gh/u/r@main/build.bin", headers: { range } });
      assert.equal(res.statusCode, 206);
      assert.equal(res.headers["content-range"], `bytes ${start}-${end}/${size}`);
      assert.ok(res.rawPayload.equals(wanted));
      assert.deepEqual(calls, [range, `bytes=${start + cut}-${end}`]);
    } finally { await app.close(); }
  }
});

test("wrong offsets, totals, versions and changed prefixes are discarded before appending", async () => {
  const size = 5 * 1024 * 1024, cut = 4 * 1024 * 1024;
  const bytes = Buffer.alloc(size, 42).fill(17, 0, cut);
  const wrong = Buffer.alloc(size - cut, 93);
  const changed = Buffer.from(bytes);
  changed[cut - 1]++;
  changed.fill(93, cut);
  const etag = '"original"';
  const range = `bytes ${cut}-${size - 1}/${size}`;
  for (const bad of [
    () => new Response(wrong, { status: 206, headers: { etag } }),
    () => new Response(wrong, { status: 206, headers: { etag, "content-range": `bytes 0-${wrong.length - 1}/${size}` } }),
    () => new Response(wrong, { status: 206, headers: { etag, "content-range": `bytes ${cut}-${size - 2}/${size}` } }),
    () => new Response(wrong, { status: 206, headers: { etag, "content-range": `bytes ${cut}-${size}/${size + 1}` } }),
    () => new Response(wrong, { status: 206, headers: { etag, "content-range": range, "content-length": "1" } }),
    () => new Response(wrong, { status: 206, headers: { etag, "content-range": range, "content-encoding": "gzip" } }),
    () => new Response(wrong, { status: 206, headers: { "content-range": range } }),
    () => new Response(wrong, { status: 206, headers: { etag: '"new"', "content-range": range } }),
    () => new Response(changed),
    () => new Response("Failed to fetch repository"),
  ]) {
    const calls = [];
    const app = fixture({ fetchimpl: async (_url, { headers }) => {
      calls.push(headers.range);
      if (calls.length === 1) return interrupted(bytes, cut, { etag, "content-length": String(size) });
      if (calls.length === 2) return bad();
      return new Response(bytes.subarray(cut), { status: 206, headers: { etag, "content-range": range } });
    } });
    try {
      const url = "/game-assets/m/jsdelivr/gh/u/r@main/build.bin";
      assert.ok((await app.inject(url)).rawPayload.equals(bytes), String(bad));
      assert.ok((await app.inject(url)).rawPayload.equals(bytes), "the complete build was cached");
      assert.deepEqual(calls, [undefined, `bytes=${cut}-`, `bytes=${cut}-`]);
    } finally { await app.close(); }
  }
});

test("a pinned transfer cannot publish a changed @main tail or a short unknown-length replay", async () => {
  const size = 5 * 1024 * 1024, cut = size - 65536;
  const bytes = Buffer.alloc(size, 53);
  for (const failure of ["changed", "short", "prefix only"]) {
    const sized = failure === "changed";
    const calls = [];
    const app = fixture({ fetchimpl: async (url, { headers }) => {
      calls.push([url, headers.range]);
      if (calls.length === 1) return interrupted(bytes, cut, sized ? { etag: '"pinned"', "content-length": String(size) } : {});
      if (calls.length === 2) {
        if (failure === "prefix only") return new Response(bytes.subarray(0, cut));
        if (failure === "short") return new Response("Failed to fetch repository");
        return new Response(Buffer.alloc(size - cut, 54), {
          status: 206, headers: { etag: '"changed"', "content-range": `bytes ${cut}-${size - 1}/${size}` },
        });
      }
      return new Response(bytes, { headers: { "content-length": String(size) } });
    } });
    try {
      const url = "/game-assets/1games-rips/trackdash/build.bin";
      await assert.rejects(app.inject(url), { code: "LIGHT_ECONNRESET" });
      assert.match(calls[1][0], /@main\//);
      assert.equal(calls[1][1], sized ? `bytes=${cut}-` : undefined);
      assert.ok((await app.inject(url)).rawPayload.equals(bytes));
      assert.ok((await app.inject(url)).rawPayload.equals(bytes));
      assert.equal(calls.length, 3);
    } finally { await app.close(); }
  }
});

test("a build that is on disk is served from there and supports ranges", async () => {
  const size = 6 * 1024 * 1024;
  const chunk = 65536;
  let calls = 0;
  const app = fixture({ fetchimpl: async () => {
    calls++;
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < size / chunk; i++) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-length": String(size) } });
  }});
  try {
    const url = "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1";
    const first = await app.inject(url);
    assert.equal(first.statusCode, 200);
    assert.equal((await bodyOf(first)).length, size);
    assert.equal(calls, 1);

    const second = await app.inject(url);
    assert.equal(second.statusCode, 200);
    assert.equal((await bodyOf(second)).length, size);
    assert.equal(calls, 1, "the second visitor does not touch the CDN again");

    const slice = await app.inject({
      method: "GET",
      url,
      headers: { range: "bytes=100-199" },
    });
    assert.equal(slice.statusCode, 206);
    assert.equal(slice.headers["content-range"], `bytes 100-199/${size}`);
    assert.equal((await bodyOf(slice)).length, 100);

    const broken = await app.inject({
      method: "GET",
      url,
      headers: { range: `bytes=${size + 10}-` },
    });
    assert.equal(broken.statusCode, 416);
  } finally { await app.close(); }
});

test("a build served from disk carries the CORS headers too", async () => {
  const size = 6 * 1024 * 1024;
  const chunk = 65536;
  const app = fixture({ fetchimpl: async () => {
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < size / chunk; i++) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-length": String(size) } });
  }});
  try {
    const url = "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1";
    await bodyOf(await app.inject(url));
    // The service worker redirect makes the browser send "Origin: null".
    for (const origin of ["null", "https://aetheris.win"]) {
      for (const range of [undefined, "bytes=100-199"]) {
        const headers = { origin };
        if (range) headers.range = range;
        const res = await app.inject({ method: "GET", url, headers });
        assert.equal(res.headers["access-control-allow-origin"], origin, `${origin} ${range || "full"}`);
        assert.equal(res.headers.vary, "Origin");
      }
    }
  } finally { await app.close(); }
});

test("a pinned build may sit in the browser for a year", () => {
  assert.equal(
    assetCacheControl("gh/bubblfan/fnaf@0123456789abcdef0123456789abcdef01234567/1/main.js"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(
    assetCacheControl("gh/bubblfan/fnaf@main/1/main.js"),
    "public, max-age=300",
  );
});

test("a length hint from a compressed body never truncates the asset", async () => {
  // Node's fetch inflates a gzip body but leaves the on-wire (compressed)
  // Content-Length in the headers. Treating that hint as "the body ended here"
  // served a prefix of every compressed text asset: FNAF's main.js reached the
  // browser as 7,229 of 19,599 bytes and the loader never ran.
  const part = Buffer.alloc(5000, 0x61);
  const app = fixture({ fetchimpl: async () => {
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 4; i++) controller.enqueue(new Uint8Array(part));
        controller.close();
      },
    });
    // 20,000 decoded bytes, but the header describes the 10,000-byte compressed form.
    return new Response(body, { headers: { "content-length": "10000", "content-encoding": "gzip" } });
  }});
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/main.js");
    assert.equal(result.statusCode, 200);
    assert.equal((await bodyOf(result)).length, 20000, "the whole decoded body is served");
    assert.equal(result.headers["content-encoding"], undefined);
  } finally { await app.close(); }
});

test("a short uncompressed script falls back before caching", async () => {
  let calls = 0;
  const app = fixture({ fetchimpl: async () => ++calls === 1
    ? new Response("console.lo", { headers: { "content-length": "999999" } })
    : new Response("console.log(1);") });
  try {
    const url = "/game-assets/m/jsdelivr/gh/bubbls/clusterarchive@b7c6a3b/Release/UnityLoader.js";
    assert.equal((await app.inject(url)).payload, "console.log(1);");
    assert.equal((await app.inject(url)).payload, "console.log(1);");
    assert.equal(calls, 2);
  } finally { await app.close(); }
});

test("jsDelivr package-size 403 falls back to the GitHub raw mirror", async () => {
  const urls = [];
  const app = fixture({ fetchimpl: async (url) => {
    urls.push(url);
    if (url.includes("jsdelivr.net")) {
      return new Response("Package size exceeded the configured limit of 50 MB.", { status: 403 });
    }
    return new Response(binary);
  }});
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/4/resources.zip.part10");
    assert.equal(result.statusCode, 200);
    assert.deepEqual(await bodyOf(result), binary);
    assert.equal(urls.at(-1), "https://raw.githubusercontent.com/bubblfan/fnaf/main/4/resources.zip.part10");
  } finally { await app.close(); }
});

test("alternate jsDelivr hosts also fall back to GitHub when their edge refuses a file", async () => {
  for (const mirror of ["fastly", "gcore"]) {
    const urls = [];
    const app = fixture({ fetchimpl: async (url) => {
      urls.push(url);
      return url.includes("jsdelivr.net") ? new Response("blocked", { status: 403 }) : new Response(binary);
    }});
    try {
      const result = await app.inject(`/game-assets/m/${mirror}/gh/bubblfan/fnaf@main/4/resources.zip.part10`);
      assert.equal(result.statusCode, 200);
      assert.deepEqual(await bodyOf(result), binary);
      assert.equal(urls.at(-1), "https://raw.githubusercontent.com/bubblfan/fnaf/main/4/resources.zip.part10");
    } finally { await app.close(); }
  }
});

test("raw links missing a branch retry the same asset on the default branch", async () => {
  for (const mirror of ["ghraw", "githack"]) {
    const urls = [];
    const app = fixture({ fetchimpl: async (url) => {
      urls.push(url);
      return url.includes("/HEAD/") ? new Response(binary) : new Response("missing", { status: 404 });
    }});
    try {
      const result = await app.inject(`/game-assets/m/${mirror}/gn-math/assets/187/187.swf`);
      assert.equal(result.statusCode, 200);
      assert.deepEqual(await bodyOf(result), binary);
      assert.deepEqual(urls, [
        "https://raw.githubusercontent.com/gn-math/assets/187/187.swf",
        "https://raw.githubusercontent.com/gn-math/assets/HEAD/187/187.swf",
      ]);
    } finally { await app.close(); }
  }
});

test("every relay answer varies on Origin, and one without an Origin still passes a CORS check", async () => {
  // A <script> tag sends no Origin and a fetch() does. A cache that keeps the
  // first answer under the bare URL would hand it to the second, which is
  // CORS-checked. Pinned builds live for a year, so this must hold everywhere.
  const app = fixture({ fetchimpl: async (url, options) => {
    if (options.method === "HEAD") {
      return new Response(null, { headers: { "content-length": "15" } });
    }
    return new Response("console.log(1);");
  }});
  try {
    const token = "/s/" + assetToken("jsdelivr", "gh/bubbls/x@main");
    const cases = [
      { url: `${token}/ok.js` },
      { url: `${token}/ok.js`, method: "HEAD" },
      { url: "/s/not-base64!!/x.js" },
      { url: "/game-assets/m/nosuchmirror/x.js" },
      { url: "/s?x=1" },
    ];
    for (const item of cases) {
      const label = `${item.method || "GET"} ${item.url}`;
      const bare = await app.inject({ method: "GET", ...item });
      assert.equal(bare.headers.vary, "Origin", `${label}: no Origin`);
      assert.equal(bare.headers["access-control-allow-origin"], "*", `${label}: no Origin`);
      const origin = await app.inject({ method: "GET", ...item, headers: { origin: "null" } });
      assert.equal(origin.headers.vary, "Origin", `${label}: Origin`);
      assert.equal(origin.headers["access-control-allow-origin"], "null", `${label}: Origin`);
      assert.match(
        String(origin.headers["access-control-expose-headers"]),
        /Content-Range/,
        `${label}: a loader that resumes a download has to read Content-Range`,
      );
    }
  } finally { await app.close(); }
});

test("a failed write to the disk cache costs the cache entry, not the download", { timeout: 15000 }, async () => {
  // A full disk or a revoked permission used to leave the tee waiting for a
  // drain that never came, and the visitor's download hung with it.
  const size = 6 * 1024 * 1024;
  const chunk = 65536;
  const dir = mkdtempSync(join(tmpdir(), "aetheris-assets-"));
  const app = Fastify();
  registerGameAssets(app, { cacheDir: dir, fetchimpl: async url => {
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < size / chunk; i++) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });
    return url.endsWith("probe.bin") ? new Response(body) : new Response(body, { headers: { "content-length": String(size) } });
  }});
  // Every write into the cache directory now fails.
  rmSync(dir, { recursive: true, force: true });
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1");
    assert.equal(result.statusCode, 200);
    assert.equal((await bodyOf(result)).length, size, "the whole build still reaches the visitor");
    const probe = await app.inject({ url: "/game-assets/m/ghraw/u/r/main/probe.bin", headers: { range: "bytes=0-0" } });
    assert.equal(probe.statusCode, 206);
    assert.equal(probe.headers["content-range"], `bytes 0-0/${size}`);
    assert.equal(probe.rawPayload.length, 1);
    const openEnded = await app.inject({ url: "/game-assets/m/ghraw/u/r/main/open-probe.bin", headers: { range: "bytes=1024-" } });
    assert.equal(openEnded.statusCode, 200);
    assert.equal(openEnded.headers["accept-ranges"], "none");
    assert.equal(openEnded.rawPayload.length, size);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a build that ends short of its announced length is never cached", async () => {
  // It would be served from disk for a day with the year-long Cache-Control
  // of a pinned path.
  const announced = 6 * 1024 * 1024;
  const sent = 5 * 1024 * 1024;
  const chunk = 65536;
  const dir = mkdtempSync(join(tmpdir(), "aetheris-assets-"));
  const app = Fastify();
  let calls = 0;
  registerGameAssets(app, { cacheDir: dir, fetchimpl: async () => {
    calls++;
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < sent / chunk; i++) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-length": String(announced) } });
  }});
  try {
    const url = "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1";
    await assert.rejects(app.inject(url), { code: "LIGHT_ECONNRESET" });
    assert.equal(calls, 4, "every mirror was tried");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(
      readdirSync(dir).filter(name => name.endsWith(".bin")),
      [],
      "a cut build is not a cache entry",
    );
    await assert.rejects(app.inject(url), { code: "LIGHT_ECONNRESET" });
    assert.equal(calls, 8, "the next visitor asks upstream again");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the worker strips the Cloudflare beacon as the page streams, wherever a chunk ends", async () => {
  // The page is up to 34MB: it may not be read whole, and a chunk boundary
  // that lands inside the tag may not let any of it through.
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const from = source.indexOf("var CF_BEACON_HOST");
  const to = source.indexOf("// past this many bytes without <head>/<html>");
  assert.ok(from !== -1 && to > from, "the beacon filter is where we expect it");
  const context = { Headers, Response, ReadableStream, TextDecoder, TextEncoder };
  vm.runInNewContext(source.slice(from, to) + "\nthis.stripbeacon = stripbeacon;", context);

  const beacon =
    '<script defer src="https://static.cloudflareinsights.com/beacon.min.js/v8c78df7c7c0f484497ecbca7046644da1771523124516" ' +
    'data-cf-beacon=\'{"rayId":"x","version":"2025.9.1"}\' crossorigin="anonymous"></script>';
  const page = [
    "<!doctype html><html><head><title>é 🎮</title>",
    '<script>var a = "<script>";</script>',
    "<SCRIPT SRC=\"/js/keep.js\"></SCRIPT>",
    beacon,
    "</head><body><p>ok</p>",
    "<script>" + "x".repeat(9000) + "</script>",
    beacon.replace("defer", "async"),
    "</body></html>",
  ].join("\n");
  const expected = page.split(beacon).join("").replace(beacon.replace("defer", "async"), "");
  assert.ok(!expected.includes("cloudflareinsights"), "the fixture removes both beacons");

  const bytes = new TextEncoder().encode(page);
  async function run(parts) {
    const body = new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
    const response = await context.stripbeacon(new Response(body, {
      headers: { "content-type": "text/html", "content-length": String(bytes.length) },
    }));
    assert.equal(response.headers.get("content-length"), null);
    return await response.text();
  }

  assert.equal(await run([bytes]), expected, "one chunk");
  for (let cut = 1; cut < bytes.length; cut += 1) {
    const out = await run([bytes.subarray(0, cut), bytes.subarray(cut)]);
    if (out !== expected) assert.fail(`a chunk boundary at byte ${cut} changed the page`);
  }
  const single = Array.from(bytes.subarray(0, 4000), (b) => new Uint8Array([b]));
  const rest = bytes.subarray(4000);
  assert.equal(await run([...single, rest]), expected, "byte by byte");

  // a page without the beacon goes through untouched
  const clean = new TextEncoder().encode("<html><script>1</script><script src=x></script></html>");
  const body = new ReadableStream({
    start(controller) { controller.enqueue(clean.subarray(0, 9)); controller.enqueue(clean.subarray(9)); controller.close(); },
  });
  const untouched = await context.stripbeacon(new Response(body, { headers: { "content-type": "text/html" } }));
  assert.equal(await untouched.text(), new TextDecoder().decode(clean));
  // anything that is not a page is handed over as it came
  const css = new Response("a{}", { headers: { "content-type": "text/css" } });
  assert.equal(await context.stripbeacon(css), css);
});

// The inject-based test above cannot see this: a real browser aborts the
// socket, Fastify destroys the payload stream, and the disk copy has to be
// torn down with it. The abort used to leave the write stream open, so the
// descriptor was never freed and the temp file was never unlinked: the cache
// directory filled up with half-written builds and the process ran out of
// file descriptors instead of disk.
function descriptorsUnder(dir) {
  if (process.platform !== "linux") return 0;
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).startsWith(dir);
    } catch {
      return false;
    }
  }).length;
}

test("an aborted download closes its temp file and frees the descriptor", async () => {
  const size = 20 * 1024 * 1024;
  const dir = mkdtempSync(join(tmpdir(), "aetheris-assets-"));
  const app = Fastify();
  let cancelled = false;
  registerGameAssets(app, { cacheDir: dir, fetchimpl: async () => {
    const body = new ReadableStream({
      // One chunk per pull and no close: the build is still arriving when the
      // visitor leaves, which is the case that leaked.
      pull(controller) { controller.enqueue(new Uint8Array(65536)); },
      cancel() { cancelled = true; },
    });
    return new Response(body, { headers: { "content-length": String(size) } });
  }});
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address();
  try {
    await new Promise((resolve, reject) => {
      const request = http.get(
        { host: "127.0.0.1", port, path: "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1" },
        (response) => {
          response.once("data", () => {
            // The visitor walks away after the first chunk.
            request.destroy();
            resolve();
          });
          response.on("error", () => {});
        },
      );
      request.on("error", reject);
    });
    // The teardown runs on the response close, not with the abort itself.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const clean = readdirSync(dir).every((name) => !name.endsWith(".tmp")) && descriptorsUnder(dir) === 0;
      if (clean) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
      "an abandoned transfer leaves no temp file",
    );
    assert.equal(descriptorsUnder(dir), 0, "the write stream is closed, not left open on the temp file");
    assert.ok(cancelled, "the CDN body is cancelled instead of left paused behind the unpiped tee");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disconnecting during a shared range probe keeps siblings alive and avoids false cooldowns", async () => {
  const size = 5 * 1024 * 1024;
  const bytes = Buffer.alloc(size, 33);
  let releaseStream, calls = 0, cancelled = false, mirrorRetries = 0;
  const hold = new Promise(resolve => { releaseStream = resolve; });
  const app = fixture({ fetchimpl: async (url, { signal }) => {
    if (url.endsWith("shared-probe.bin")) {
      calls++;
      let sent = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (sent === 0) {
            controller.enqueue(bytes.subarray(0, 4 * 1024 * 1024 + 65536));
            sent = 4 * 1024 * 1024 + 65536;
            return;
          }
          await hold;
          if (sent < size) {
            controller.enqueue(bytes.subarray(sent));
            sent = size;
          }
          controller.close();
        },
      }));
    }
    mirrorRetries++;
    let sent = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        if (signal?.aborted) return;
        if (sent === 0) {
          controller.enqueue(bytes.subarray(0, 65536));
          sent = 65536;
          return;
        }
        await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
      },
      cancel() { cancelled = true; },
    }), { headers: { "content-length": String(size) } });
  } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address();
  try {
    const requestRange = (path, range) => new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path, headers: { range } }, res => {
        const chunks = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      });
      req.on("error", reject);
      return req;
    });
    const sharedPath = "/game-assets/m/ghraw/u/r/main/shared-probe.bin";
    const first = http.get({ host: "127.0.0.1", port, path: sharedPath, headers: { range: "bytes=0-0" } });
    first.on("error", () => {});
    const second = requestRange(sharedPath, "bytes=0-0");
    await new Promise(r => setTimeout(r, 40));
    first.destroy();
    await new Promise(r => setTimeout(r, 40));
    releaseStream();
    const survived = await second;
    assert.equal(survived.status, 206);
    assert.equal(survived.headers["content-range"], `bytes 0-0/${size}`);
    assert.equal(calls, 1, "disconnecting one shared reader must not abort the fill");

    // Disconnecting the sole reader during an ignored suffix range aborts without retrying or cooling down.
    const skipPath = "/game-assets/m/jsdelivr/gh/u/r@main/skip-cancel.bin";
    const solo = http.get({ host: "127.0.0.1", port, path: skipPath, headers: { range: `bytes=${size - 4}-` } });
    solo.on("error", () => {});
    await new Promise(r => setTimeout(r, 40));
    solo.destroy();
    const deadline = Date.now() + 2000;
    while (!cancelled && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.ok(cancelled, "ignored-range skip loop cancelled on disconnect");
    assert.equal(mirrorRetries, 1, "disconnect must not trigger fallback mirrors");
    const after = await app.inject({ url: skipPath, headers: { range: "bytes=0-0" } });
    assert.equal(after.statusCode, 206, "client cancellation must not populate failure cooldown");
  } finally {
    releaseStream?.();
    await app.close();
  }
});

test("streamed chunked assets without Content-Length stop at maxFileBytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aetheris-assets-cap-"));
  const app = Fastify();
  const limit = 5 * 1024 * 1024;
  let pulled = 0;
  registerGameAssets(app, {
    cacheDir: dir,
    maxFileBytes: limit,
    fetchimpl: async () => {
      const body = new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(512 * 1024));
        },
      });
      return new Response(body, { headers: { "content-type": "application/octet-stream" } });
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address();
  try {
    let received = 0;
    let errored = false;
    await new Promise((resolve) => {
      const req = http.get(
        { host: "127.0.0.1", port, path: "/game-assets/m/jsdelivr/gh/u/r@main/huge.bin" },
        (res) => {
          res.on("data", (chunk) => { received += chunk.length; });
          res.on("error", () => { errored = true; resolve(); });
          res.on("end", resolve);
          res.on("close", resolve);
        },
      );
      req.on("error", () => { errored = true; resolve(); });
    });
    assert.ok(received <= limit, `received ${received} exceeded ${limit}`);
    assert.ok(errored || pulled <= 16, "stream stopped once cap was reached");
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && readdirSync(dir).length > 0)
      await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(readdirSync(dir), [], "oversized stream is never committed to disk cache");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
