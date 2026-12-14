import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

const root = new URL("../public/assets/games/veckio/", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");

test("Veck retries temporary bundle failures once and never repeats a lobby POST", async () => {
  const calls = [];
  const window = {
    WebSocket: class {},
    async fetch(input) {
      calls.push(input);
      return new Response(null, { status: calls.length === 2 ? 200 : 502 });
    },
  };
  const context = {
    window, URL, Request, XMLHttpRequest: class {}, document: { baseURI: "https://example.org/" },
    setTimeout: fn => fn(),
  };
  vm.runInNewContext(read("sdk.js").split("// Production configuration")[0], context);
  const bundle = "https://files.veck.io/static/16z92767776/missing.bundle";
  assert.equal((await window.fetch(bundle)).status, 200);
  const panel = "StreamingAssets/aa16z92767776/WebGL/local_assets_leaderboardpanel_99a1a74167ec60e70072c5d06e5b117a.bundle";
  await window.fetch(panel, { method: "HEAD" });
  await window.fetch("https://fra-3.veck.io/api/coly-matchmaker/find-lobby", { method: "POST" });
  assert.deepEqual(calls, [
    "/proxy/veck-files/static/16z92767776/missing.bundle",
    "/proxy/veck-files/static/16z92767776/missing.bundle",
    panel,
    "/proxy/veck-fra-2/api/coly-matchmaker/find-lobby",
  ]);
});

test("Veck build references match the decoded release and its local bundle list", () => {
  const html = read("index.html");
  const build = Array.from(html.matchAll(/"Build\/([^"]+)"/g), m => m[1]);
  assert.equal(build.length, 4);
  assert.deepEqual(build.sort(), readdirSync(new URL("Build/", root)).sort());
  const version = html.match(/productVersion: "([^"]+)"/)[1];
  assert.equal(JSON.parse(read("StreamingAssets/aa" + version + "/settings.json")).m_buildTarget, "WebGL");
  const addressables = new URL("StreamingAssets/aa" + version + "/WebGL/", root);
  for (const name of [
    "local_assets_leaderboardpanel_99a1a74167ec60e70072c5d06e5b117a.bundle",
    "local_assets_nvtefrendspanel_d0fdcb8f7d2ca2aa7e6cac160b0ad0c8.bundle",
  ]) {
    const bundle = readFileSync(new URL(name, addressables));
    assert.equal(bundle.subarray(0, 8).toString(), "UnityFS\0", name);
    const versionEnd = bundle.indexOf(0, 12);
    const revisionEnd = bundle.indexOf(0, versionEnd + 1);
    assert.equal(bundle.readBigUInt64BE(revisionEnd + 1), BigInt(bundle.length), name);
  }
  const window = {};
  vm.runInNewContext(read("s/bundles.js"), { window });
  const files = readdirSync(new URL("static/" + version + "/", root), { recursive: true });
  const hashes = files.filter(f => f.endsWith(".bundle")).map(f => f.slice(-39, -7));
  assert.ok(hashes.length > 0);
  assert.deepEqual([...window.veckBundles].sort(), hashes.sort());
});
