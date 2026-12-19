import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

test("release packing obscures markup and strings while preserving script behavior", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aetheris-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "js"));
  const page = join(dir, "index.html");
  const script = join(dir, "js", "example.js");
  writeFileSync(page, '<!doctype html><button id="open-chat" class="main button" onclick="return openChat()">Open</button><script src="/js/example.js?v=20261210.1"></script>');
  writeFileSync(script, '"use strict"; function openChat() { return "/api/accounts/login"; }');

  execFileSync(process.execPath, [
    fileURLToPath(new URL("../scripts/pack-public.js", import.meta.url)),
    dir,
  ]);
  const packedPage = readFileSync(page, "utf8");
  const packedScript = readFileSync(script, "utf8");
  assert.match(packedPage, /id="&#x6f;&#x70;/);
  assert.match(packedPage, /class="&#x6d;&#x61;/);
  assert.match(packedPage, /onclick="return openChat\(\);?"/);
  assert.match(packedPage, /example\.js\?v=20261210\.1&amp;packed=2/);
  assert.ok(!packedScript.includes("/api/accounts/login"));
  assert.match(packedScript, /^"use strict"/);
  assert.equal(runInNewContext(packedScript + ";openChat()"), "/api/accounts/login");
});

test("release packing leaves data-plain entry pages unobfuscated", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aetheris-pack-plain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "js"));
  const page = join(dir, "index.html");
  writeFileSync(
    page,
    '<!doctype html><html lang="en" data-plain><body><button id="enter">Browse</button><script>console.log("fieldmark")</script></body></html>',
  );
  execFileSync(process.execPath, [
    fileURLToPath(new URL("../scripts/pack-public.js", import.meta.url)),
    dir,
  ]);
  const packed = readFileSync(page, "utf8");
  assert.doesNotMatch(packed, /data-plain/);
  assert.match(packed, /id="enter"/);
  assert.match(packed, /"fieldmark"/);
  assert.doesNotMatch(packed, /&#x|\\x66/);
});
