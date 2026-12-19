import test from "node:test";
import assert from "node:assert/strict";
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

test("HEAD probes report sizes without downloading the body", async () => {
  const calls = [];
  const app = fixture({ fetchimpl: async (url, options) => {
    calls.push({ url, method: options.method || "GET" });
    if (options.method === "HEAD") {
      return new Response(null, { headers: { "content-length": "20893373" } });
    }
    return new Response(binary);
  }});
  try {
    const head = await app.inject({
      method: "HEAD",
      url: "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1",
    });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-length"], "20893373");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "HEAD", "the body is never fetched for a size probe");
    // cached for the next probe, so a split loader asks upstream only once
    await app.inject({ method: "HEAD", url: "/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1" });
    assert.equal(calls.length, 1);
  } finally { await app.close(); }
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

test("an upstream that stops halfway continues on the next mirror", async () => {
  // A jsDelivr edge that stops sending used to end the whole request: the
  // visitor waited for the stall guard, got a truncated build and reloaded.
  // The bytes already sent stay with the visitor and the next mirror is
  // asked for the rest.
  const size = 6 * 1024 * 1024;
  const chunk = 65536;
  const delivered = 16;
  const calls = [];
  const app = fixture({ fetchimpl: async (url, options) => {
    calls.push({ url, range: options.headers.range || null });
    const start = options.headers.range
      ? Number(options.headers.range.replace("bytes=", "").replace("-", ""))
      : 0;
    let sent = start;
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (!options.headers.range && pulls >= delivered) {
          // The first mirror delivers a megabyte and then stops.
          controller.error(new Error("upstream stalled"));
          return;
        }
        pulls++;
        if (sent >= size) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunk));
        sent += chunk;
      },
    });
    return new Response(body, {
      status: options.headers.range ? 206 : 200,
      headers: { "content-length": String(size - start) },
    });
  }});
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1");
    assert.equal(result.statusCode, 200);
    const served = await bodyOf(result);
    assert.equal(served.length, size, "the visitor gets the whole build");
    assert.ok(calls.length >= 2, "the transfer moved to another mirror");
    assert.equal(
      calls[1].range,
      `bytes=${delivered * chunk}-`,
      "the next mirror is asked for the missing bytes",
    );
    assert.notEqual(calls[0].url, calls[1].url, "a different mirror is used");
  } finally { await app.close(); }
});

test("a mirror that ignores the range header does not duplicate bytes", async () => {
  const size = 6 * 1024 * 1024;
  const chunk = 65536;
  const delivered = 16;
  const calls = [];
  const app = fixture({ fetchimpl: async (url, options) => {
    calls.push({ url, range: options.headers.range || null });
    let sent = 0;
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (!options.headers.range && pulls >= delivered) {
          controller.error(new Error("upstream stalled"));
          return;
        }
        pulls++;
        // The mirror ignores the range and sends the whole file again.
        if (sent >= size) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunk));
        sent += chunk;
      },
    });
    return new Response(body, { headers: { "content-length": String(size) } });
  }});
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1");
    assert.equal(result.statusCode, 200);
    const served = await bodyOf(result);
    assert.equal(served.length, size, "the bytes the visitor already had are not sent twice");
    assert.equal(calls[1].range, `bytes=${delivered * chunk}-`);
  } finally { await app.close(); }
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

test("a length hint larger than the body does not stall the response", async () => {
  const app = fixture({ fetchimpl: async () => new Response("console.log(1);", {
    headers: { "content-length": "999999" },
  }) });
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubbls/clusterarchive@b7c6a3b/Release/UnityLoader.js");
    assert.equal(result.statusCode, 200);
    assert.equal((await bodyOf(result)).toString(), "console.log(1);");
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
  registerGameAssets(app, { cacheDir: dir, fetchimpl: async () => {
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < size / chunk; i++) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-length": String(size) } });
  }});
  // Every write into the cache directory now fails.
  rmSync(dir, { recursive: true, force: true });
  try {
    const result = await app.inject("/game-assets/m/jsdelivr/gh/bubblfan/fnaf@main/1/resources.zip.part1");
    assert.equal(result.statusCode, 200);
    assert.equal((await bodyOf(result)).length, size, "the whole build still reaches the visitor");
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
    await bodyOf(await app.inject(url));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(
      readdirSync(dir).filter(name => name.endsWith(".bin")),
      [],
      "a cut build is not a cache entry",
    );
    await bodyOf(await app.inject(url));
    assert.equal(calls, 2, "the next visitor asks upstream again");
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
