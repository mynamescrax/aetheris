// Static checks for deployment files that are not exercised by the app tests.
// These guard against silent regressions (security headers removed from the
// Caddyfile, deploy verification gate dropped, ...).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const caddyfile = readFileSync(
  fileURLToPath(new URL("../Caddyfile", import.meta.url)),
  "utf8",
);
const indexjs = readFileSync(
  fileURLToPath(new URL("../index.js", import.meta.url)),
  "utf8",
);
const wispenginejs = readFileSync(
  fileURLToPath(new URL("../lib/wisp-engine.js", import.meta.url)),
  "utf8",
);

test("the site block sends baseline security headers", () => {
  assert.match(
    caddyfile,
    /Strict-Transport-Security "max-age=31536000; includeSubDomains"/,
  );
  assert.match(caddyfile, /X-Content-Type-Options "nosniff"/);
  assert.match(caddyfile, /Referrer-Policy "strict-origin-when-cross-origin"/);
  assert.match(caddyfile, /X-Frame-Options "SAMEORIGIN"/);
});

test("the multiplayer SDKs only map to routes served on both site origins", () => {
  const shared = caddyfile.split("(game_routes) {")[1].split("\n}")[0];
  const routes = new Set(Array.from(shared.matchAll(/import (?:files|region|root)_proxy (\S+)/g), m => m[1]));
  for (const origin of ["https:// {", "http://144.91.64.65 {"])
    assert.match(caddyfile.split(origin)[1].split("\n}")[0], /import game_routes/);
  for (const game of ["2v2io", "veckio", "growdenio", "luckyblocksio", "stealnowio", "tsunamisio"]) {
    const sdk = readFileSync(new URL(`../public/assets/games/${game}/sdk.js`, import.meta.url), "utf8");
    const mappings = [...sdk.matchAll(/['"](\/(?:proxy|tsunamis)\/[\w/-]+)['"]/g)];
    assert.ok(mappings.length > 0, game);
    for (const [, path] of mappings) {
      if (path.endsWith("/")) continue;
      assert.ok([...routes].some(prefix => path === prefix || path.startsWith(prefix + "/")), `${game}: ${path}`);
    }
  }
});

test("game catalog repairs retain the correct editions and the pinned split build", () => {
  const read = name => readFileSync(new URL("../public/assets/" + name, import.meta.url), "utf8");
  const entries = JSON.parse(read("data/aetheris.json"));
  const path = id => entries.find(g => g.id === id).html;
  const speed = JSON.parse(read("data/gnmath.json")).find(g => g.name === "Speed Stars");
  assert.equal(path("speedstars"), speed.url.replace("{HTML_URL}", "https://gn-math.github.io/html"));
  assert.equal(path("candybox1"), "https://candybox2.github.io/candybox/");
  assert.match(read(path("candybox2").slice(7)), /<title>Candy Box 2<\/title>/);
  assert.match(read(path("candybox2").slice(7)), /<base href="https:\/\/candybox2\.github\.io\/">/);
  const deepSpace = read("games/wasm-tmfds.html");
  assert.match(deepSpace, /<base href="https:\/\/cdn\.jsdelivr\.net\/gh\/dashiellbenton\/ports@[0-9a-f]{40}\/tmfds\/"/);
  const manifest = JSON.parse(deepSpace.match(/var MANIFEST = (\{[\s\S]*?\n\});/)[1]);
  assert.equal(manifest.data.parts.length, 3);
  assert.equal(manifest.data.bytes, 19000000 * 2 + 16830475);
});

test("TikTok runs same-origin without a dedicated subdomain vhost", () => {
  assert.doesNotMatch(caddyfile, /t\.aetheris\.win|@tiktokrelay/);
});

test("wisp stream limits keep the per-host option disabled", () => {
  // wisp-js 0.4.1 iterates `connection.streams` (a plain object) when
  // stream_limit_per_host is enabled, throwing "connection.streams is not
  // iterable" and breaking every proxied request. The total limit is safe
  // because it uses Object.keys(). Do not re-enable the per-host option
  // until the dependency fixes its check.
  assert.match(wispenginejs, /stream_limit_total:\s*\d+/);
  assert.match(wispenginejs, /stream_limit_per_host:\s*-1\b/);
});

test("1games assets and the split-file helper use a pinned jsDelivr upstream", () => {
  const route = caddyfile.replaceAll("{$AETHERIS_PORT:8080}", "8080").match(/handle @game_assets \{[^}]*\}/)[0];
  assert.match(route, /reverse_proxy http:\/\/127\.0\.0\.1:8080/);
  assert.doesNotMatch(route, /raw\.githubusercontent\.com|rewrite/);
  assert.match(indexjs, /registerGameAssets\(fastify\)/);
  // Both the plain relay path and the opaque one reach the app, and no
  // per-file CDN rule is left: every asset goes through the app's mirror
  // relay, which picks the upstream from its allowlist (see MIRRORS in
  // lib/game-assets.js) and validates the body before serving it.
  assert.match(caddyfile, /@game_assets path \/game-assets\/\* \/s\/\*/);
  assert.doesNotMatch(caddyfile, /cdn\.jsdelivr\.net|raw\.githubusercontent\.com/);
});

test("1games pages resolve builds and split parts through our origin", () => {
  const dir = new URL("../public/assets/games/", import.meta.url);
  let pages = 0;
  let splitPages = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".html")) continue;
    const html = readFileSync(new URL(file, dir), "utf8");
    if (!html.includes("1games-rips")) continue;
    pages++;
    assert.doesNotMatch(html, /https:\/\/[^"\s]*1games-rips/, file);
    const base = new URL(html.match(/<base[^>]*href="([^"]+)/i)[1], "https://aetheris.win");
    assert.equal(base.origin, "https://aetheris.win", file);
    assert.ok(base.pathname.startsWith("/game-assets/1games-rips/"), file);
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
    const context = {
      window: { location: new URL("https://aetheris.win/assets/games/" + file) },
      localStorage: { setItem() {} }, URLSearchParams, Date,
    };
    vm.runInNewContext(scripts.find(s => /var config\s*=/.test(s)), context);
    for (const path of [context.loaderUrl, context.config.dataUrl, context.config.frameworkUrl, context.config.codeUrl]) {
      const url = new URL(path, base);
      assert.equal(url.origin, base.origin, file);
      assert.ok(url.pathname.startsWith(base.pathname), file);
      assert.ok(!url.pathname.includes("//"), `${file}: duplicate slash in ${path}`);
    }
    const merger = scripts.find(s => s.includes("window.fileMergerConfig"));
    if (merger) {
      splitPages++;
      assert.match(html, /src="\/game-assets\/m\/jsdelivr\/gh\/bubbls\/UGS-Assets@[a-f0-9]{40}\/merge\.js"/, file);
      assert.doesNotMatch(html, /src="https:[^"]*\/merge\.js"/, file);
      vm.runInNewContext(merger, context);
      for (const part of context.window.fileMergerConfig.files) {
        const prefix = context.window.fileMergerConfig.basePath + part.name;
        assert.equal(new URL(prefix, base).pathname, new URL(context.config[part.name.includes(".wasm") ? "codeUrl" : "dataUrl"], base).pathname, file);
      }
    }
  }
  assert.equal(pages, 12);
  assert.equal(splitPages, 8);
});

test("the TMDB key comes only from the environment", () => {
  assert.match(indexjs, /const TMDB_KEY = process\.env\.TMDB_API_KEY \|\| "";/);
  assert.match(indexjs, /"Movies search not configured\."/);
});
