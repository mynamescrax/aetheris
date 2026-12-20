import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import Fastify from "fastify";
import { registerMovieRelay } from "../movie-relay.js";

test("movie relay handles Bunny origins, WebKit playlist ranges, broken media hosts and compressed TS", async (t) => {
  const seen = [];
  const workerAttempts = new Map();
  const playlist = "#EXTM3U\n#EXTINF:8.0,\nseg1.ts\n";
  const playlists = new Map([
    ["/audio", "audio/mpegurl"],
    ["/legacy", "audio/x-mpegURL; charset=UTF-8"],
    ["/binary.m3u8", "application/octet-stream"],
    ["/m3u8.php", "text/plain"],
    ["/master.m3u8/session", "text/plain"],
    ["/master.m3u8.txt", "text/plain"],
    ["/binary", "application/octet-stream"],
    ["/plain", "text/plain"],
  ]);
  const largeTs = Buffer.alloc(4 * 1024 * 1024 + 4096);
  for (let i = 0; i < largeTs.length; i += 188) largeTs[i] = 0x47;
  largeTs.write("tail-marker", largeTs.length - 11);
  const compressedLargeTs = zlib.brotliCompressSync(largeTs);
  const randomMimeTs = Buffer.alloc(188 * 4);
  for (let i = 0; i < 4; i++) {
    randomMimeTs[i * 188] = 0x47;
    randomMimeTs[i * 188 + 1] = 0x40;
  }
  const fakePngTs = Buffer.concat([
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(52),
      Buffer.from("tsDa"),
    ]),
    randomMimeTs,
  ]);

  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url === "/page") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<!doctype html><html><head></head><body><img src="/poster.png"></body></html>',
      );
    } else if (req.url === "/api/m3u8") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "pending" }));
    } else if (playlists.has(req.url)) {
      const ranged = !!req.headers.range;
      const end = req.headers.range === "bytes=0-1" ? 1 : 10;
      res.writeHead(ranged ? 206 : 200, {
        "content-type": playlists.get(req.url),
        "accept-ranges": "bytes",
        ...(ranged ? { "content-range": `bytes 0-${end}/${playlist.length}` } : {}),
        ...(req.url === "/binary" ? { "content-encoding": "gzip" } : {}),
      });
      const body = ranged ? playlist.slice(0, end + 1) : playlist;
      if (req.url === "/binary") return res.end(zlib.gzipSync(body));
      res.write(body.slice(0, 2));
      setImmediate(() => res.end(body.slice(2)));
    } else if (req.url.startsWith("/partial-")) {
      const end = playlist.length - 1;
      const suffix = !req.headers.range && req.url === "/partial-plain";
      let range = null;
      if (req.headers.range) range = `bytes 0-10/${playlist.length}`;
      else if (suffix) range = `bytes 11-${end}/${playlist.length}`;
      else if (req.url === "/partial-short") range = `bytes 0-${end}/${playlist.length}`;
      res.writeHead(206, {
        "content-type": "text/plain",
        ...(range ? { "content-range": range } : {}),
        "cache-control": "public, max-age=1200",
      });
      res.end(suffix ? playlist.slice(11) : playlist.slice(0, 11));
    } else if (req.url === "/subtitle.vtt") {
      res.writeHead(200, { "content-type": "text/vtt" });
      res.end("WEBVTT\n\n00:00.000 --> 00:01.500\nHello\n");
    } else if (req.url === "/m3u8/file.mp4" || req.url === "/master.m3u8/seg001") {
      const initial = req.headers.range === "bytes=0-1";
      res.writeHead(req.headers.range ? 206 : 200, {
        "content-type": "video/mp4",
        "content-range": initial ? "bytes 0-1/10" : "bytes 1-4/10",
      });
      res.end(initial ? "#E" : Buffer.from([1, 2, 3, 4]));
    } else if (req.url === "/ranged.m3u8" || req.url === "/ranged-ext") {
      res.writeHead(req.headers.range ? 206 : 200, {
        "content-type": "application/vnd.apple.mpegurl",
        "accept-ranges": "bytes",
        ...(req.headers.range
          ? { "content-range": "bytes 0-10/200" }
          : {}),
      });
      res.end(req.headers.range ? playlist.slice(0, 11) : playlist);
    } else if (req.url === "/big-ts.html") {
      res.writeHead(200, {
        "content-type": "text/html",
        "content-encoding": "br",
        "accept-ranges": "bytes",
      });
      res.end(compressedLargeTs);
    } else if (req.url === "/random-mime") {
      res.writeHead(200, { "content-type": "audio/ogg" });
      res.end(randomMimeTs);
    } else if (req.url === "/fake-png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(fakePngTs);
    } else if (req.url === "/worker-twice") {
      const attempt = (workerAttempts.get(req.url) || 0) + 1;
      workerAttempts.set(req.url, attempt);
      if (attempt <= 2) {
        res.writeHead(500, { "content-type": "text/html" });
        res.end("<html><body>Worker threw exception</body></html>");
      } else {
        res.writeHead(200, { "content-type": "audio/ogg" });
        res.end(randomMimeTs);
      }
    } else if (req.url === "/worker-always") {
      workerAttempts.set(req.url, (workerAttempts.get(req.url) || 0) + 1);
      res.writeHead(500, { "content-type": "text/html" });
      res.end("<html><body>Worker threw exception</body></html>");
    } else if (req.url === "/plain-g") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Google-Edge-Cache: Invalid signed request");
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = upstream.address().port;
  const app = Fastify();
  registerMovieRelay(app, {
    resolveTarget: async (raw) => {
      const url = new URL(raw);
      if (url.hostname !== "relay-fixture.test" || url.port !== String(port))
        throw new Error("Fixture redirect rejected.");
      return { url, addresses: [{ address: "127.0.0.1", family: 4 }] };
    },
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  });
  const path = (tail) =>
    "/movie-proxy?url=" +
    encodeURIComponent(`http://relay-fixture.test:${port}${tail}`);

  await t.test("Bunny delivery rewrites URLs against CDN-Host, not the origin IP", async () => {
    const result = await app.inject({
      url: path("/page"),
      headers: {
        host: "144.91.64.65",
        "x-aetheris-delivery": "bunny",
        "cdn-host": "even-vista.b-cdn.net",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(result.statusCode, 200);
    assert.ok(
      result.body.includes(
        `https://even-vista.b-cdn.net/movie-proxy/v2?url=${encodeURIComponent(`http://relay-fixture.test:${port}/poster.png`)}`,
      ),
      "rewritten asset URLs must stay on the visitor-facing CDN hostname",
    );
    assert.ok(result.body.includes('window.__MOVIE_PROXY_ROUTE__="/movie-proxy/v2"'));
    assert.ok(!result.body.includes("144.91.64.65"));

    const config = await app.inject({
      url: "/movie-relay-config.js",
      headers: {
        host: "144.91.64.65",
        "x-aetheris-delivery": "bunny",
        "cdn-host": "even-vista.b-cdn.net",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(config.statusCode, 200);
    assert.match(config.headers["cache-control"], /no-store/);
    assert.ok(config.body.includes('window.MOVIE_RELAY_ROUTE = "/movie-proxy/v2";'));

    const viaV2 = await app.inject({
      url:
        "/movie-proxy/v2?url=" +
        encodeURIComponent(`http://relay-fixture.test:${port}/page`),
      headers: { host: "aetheris.test" },
    });
    assert.equal(viaV2.statusCode, 200);
    assert.ok(viaV2.body.includes("/movie-proxy/v2?url="));
  });

  await t.test("WebKit Range probes never truncate HLS playlists", async () => {
    seen.length = 0;
    const ranged = await app.inject({
      url: path("/ranged.m3u8"),
      headers: { range: "bytes=0-1445" },
    });
    assert.equal(ranged.statusCode, 200);
    assert.ok(ranged.body.includes("seg1.ts"));
    assert.equal(ranged.headers["accept-ranges"], undefined);
    assert.equal(ranged.headers["content-range"], undefined);
    const pathSeen = seen.filter((entry) => entry.url === "/ranged.m3u8");
    assert.equal(pathSeen.length, 1);
    assert.equal(pathSeen[0].headers.range, undefined);

    seen.length = 0;
    const extensionless = await app.inject({
      url: path("/ranged-ext"),
      headers: { range: "bytes=0-1445" },
    });
    assert.equal(extensionless.statusCode, 200);
    assert.ok(extensionless.body.includes("seg1.ts"));
    assert.equal(extensionless.headers["accept-ranges"], undefined);
    const attempts = seen.filter((entry) => entry.url === "/ranged-ext");
    assert.equal(attempts.length, 2, "206 playlist retries once without Range");
    assert.ok(attempts[0].headers.range);
    assert.equal(attempts[1].headers.range, undefined);
  });

  await t.test("playlist aliases avoid short WebKit probes without changing JSON responses", async () => {
    seen.length = 0;
    const headers = { range: "bytes=0-1" };
    const result = await app.inject({ url: path("/m3u8.php"), headers });
    assert.match(result.body, /\/movie-proxy\?url=.*seg1\.ts/);
    const api = await app.inject({ url: path("/api/m3u8"), headers });
    assert.match(api.headers["content-type"], /^application\/json/);
    assert.deepEqual(api.json(), { status: "pending" });
    assert.deepEqual(seen.map(r => r.headers.range), [undefined, undefined]);
  });

  await t.test("two-byte WebKit probes recover playlists with path suffixes or ambiguous types", async () => {
    for (const tail of ["/master.m3u8/session", "/master.m3u8.txt", "/plain", "/binary"]) {
      seen.length = 0;
      const res = await app.inject({ url: path(tail), headers: { range: "bytes=0-1" } });
      assert.equal(res.statusCode, 200, tail);
      assert.equal(res.headers["content-type"], "application/vnd.apple.mpegurl");
      assert.equal(res.headers["content-range"], undefined);
      assert.match(res.body, /\/movie-proxy\?url=.*seg1\.ts/);
      assert.deepEqual(seen.map(r => r.headers.range),
        tail.endsWith(".txt") ? [undefined] : ["bytes=0-1", undefined], tail);
    }
  });

  await t.test("HLS types and decoded signatures take precedence over media hints and cache", async () => {
    for (const tail of playlists.keys()) {
      const url = path(tail).replace("/movie-proxy?", "/movie-proxy/v2?");
      for (let i = 0; i < 2; i++) {
        const res = await app.inject(url);
        assert.equal(res.statusCode, 200, tail);
        assert.equal(res.headers["content-type"], "application/vnd.apple.mpegurl", tail);
        assert.equal(res.headers["x-movie-cache"], undefined, tail);
        assert.equal(res.headers["accept-ranges"], undefined, tail);
        assert.equal(res.headers["content-encoding"], undefined, tail);
        assert.match(res.headers["cache-control"], /no-store/);
        const segment = new URL(res.body.trim().split("\n").at(-1), "https://relay.test");
        assert.equal(segment.pathname, "/movie-proxy/v2", tail);
        assert.equal(segment.searchParams.get("url"), new URL("seg1.ts", `http://relay-fixture.test:${port}${tail}`).href);
      }
    }
  });

  await t.test("body-detected partial playlists retry only safe reads once", async () => {
    for (const tail of ["/plain", "/binary", "/partial-plain"]) {
      seen.length = 0;
      const res = await app.inject({
        url: path(tail),
        headers: { range: "bytes=0-10" },
      });
      assert.deepEqual(seen.map((r) => r.headers.range), ["bytes=0-10", undefined], tail);
      assert.equal(res.headers["content-range"], undefined);
      assert.equal(res.headers["accept-ranges"], undefined);
      assert.match(res.headers["cache-control"], /no-store/);
      if (tail === "/partial-plain") {
        assert.equal(res.statusCode, 502);
        assert.match(res.body, /incomplete HLS/);
      } else {
        assert.equal(res.statusCode, 200);
        assert.match(res.body, /\/movie-proxy\?url=.*seg1\.ts/);
        assert.equal(Number(res.headers["content-length"]), res.rawPayload.length);
      }
    }
    for (const tail of ["/partial-short", "/partial-unknown"]) {
      const res = await app.inject(path(tail));
      assert.equal(res.statusCode, 502, tail);
      assert.match(res.body, /incomplete HLS/);
    }
    seen.length = 0;
    const post = await app.inject({
      method: "POST",
      url: path("/plain"),
      headers: { range: "bytes=0-10" },
    });
    assert.equal(post.statusCode, 502);
    assert.equal(seen.length, 1);
  });

  await t.test("media ranges survive playlist directories and partial 200s stay out of cache", async () => {
    const url = path("/m3u8/file.mp4");
    const media = await app.inject({ url, headers: { range: "bytes=1-4" } });
    assert.equal(media.statusCode, 206);
    assert.equal(media.headers["content-range"], "bytes 1-4/10");
    const segment = await app.inject({ url: path("/master.m3u8/seg001"), headers: { range: "bytes=0-1" } });
    assert.equal(segment.statusCode, 206);
    assert.equal(segment.body, "#E");
    for (let i = 0; i < 2; i++) {
      const partial = await app.inject(url);
      assert.equal(partial.statusCode, 200);
      assert.equal(partial.headers["x-movie-cache"], undefined);
    }
    const subtitle = await app.inject(path("/subtitle.vtt"));
    assert.equal(subtitle.headers["content-type"], "text/vtt");
  });

  await t.test("placeholder-segment host fails fast so players use their fallback", async () => {
    seen.length = 0;
    const result = await app.inject(
      "/movie-proxy?url=" +
        encodeURIComponent(
          "https://planetaryodyssey.xyz/tv/example/bigtits.m3u8",
        ),
    );
    assert.equal(result.statusCode, 502);
    assert.match(result.body, /disabled/i);
    assert.equal(seen.length, 0, "disabled host needs no upstream request");
  });

  await t.test("large brotli TS mislabeled text/html streams and caches intact", async () => {
    const first = await app.inject(path("/big-ts.html"));
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers["content-type"], "application/octet-stream");
    assert.equal(first.headers["content-encoding"], undefined);
    assert.equal(first.rawPayload.length, largeTs.length);
    assert.equal(first.rawPayload[0], 0x47);
    assert.equal(first.rawPayload.subarray(-11).toString(), "tail-marker");

    const second = await app.inject(path("/big-ts.html"));
    assert.equal(second.statusCode, 200);
    assert.equal(second.headers["x-movie-cache"], "hit");
    assert.equal(second.rawPayload.length, largeTs.length);
    assert.equal(second.rawPayload.subarray(-11).toString(), "tail-marker");
  });

  await t.test("TS segments with random MIME types keep exact bytes", async () => {
    const result = await app.inject(path("/random-mime"));
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["content-type"], "application/octet-stream");
    assert.equal(result.headers["cache-control"], "no-store");
    assert.deepEqual(result.rawPayload, randomMimeTs);
  });

  await t.test("fake-PNG-wrapped TS is served as plain transport stream", async () => {
    const result = await app.inject(path("/fake-png"));
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["content-type"], "application/octet-stream");
    assert.deepEqual(result.rawPayload, randomMimeTs);
  });

  await t.test("text starting with G is not mistaken for MPEG-TS", async () => {
    const result = await app.inject(path("/plain-g"));
    assert.equal(result.statusCode, 200);
    assert.match(String(result.headers["content-type"]), /^text\/plain/);
    assert.equal(result.body, "Google-Edge-Cache: Invalid signed request");
  });

  await t.test("transient Worker 500s retry on a fresh connection", async () => {
    const recovered = await app.inject(path("/worker-twice"));
    assert.equal(recovered.statusCode, 200);
    assert.equal(recovered.headers["content-type"], "application/octet-stream");
    assert.deepEqual(recovered.rawPayload, randomMimeTs);
    assert.equal(workerAttempts.get("/worker-twice"), 3);
    const lastTry = seen
      .filter((entry) => entry.url === "/worker-twice")
      .at(-1);
    assert.equal(lastTry.headers.connection, "close");

    const bounded = await app.inject(path("/worker-always"));
    assert.equal(bounded.statusCode, 500);
    assert.equal(workerAttempts.get("/worker-always"), 3);
  });
});
