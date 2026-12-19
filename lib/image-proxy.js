import { downloadPublicImage } from "./public-network.js";
import { contentTag, matchesTag } from "./cached-response.js";
import { createWorkLimiter } from "./work-limiter.js";
import { rawClientIp } from "./client-ip.js";

// Same-origin relay for catalog covers and posters, whose hosts are often
// blocked by school DNS filters. SSRF checks, redirect revalidation and size
// limits live in public-network.js; this adds caching and HTTP responses.

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_URL_LENGTH = 8192;
const CACHE_MAX_ENTRIES = 400;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";
const DOWNLOAD_TIMEOUT_MS = 15000;
const MISSING_TTL_MS = 60 * 1000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Some CDNs reject unknown user agents or requests without an Accept header.
const REQUEST_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8",
};

// Validation errors (bad scheme, credentials, private/local address, ...) are
// the caller's problem (403); missing upstream images are 404, unsupported types are 415, and anything else
// (upstream status, size, redirects, timeouts) is an upstream failure (502).
const TARGET_ERROR =
  /invalid target url|only http\(s\)|only public web ports|local hostnames|private or non-public|dns lookup timed out|unsafe/i;

export function registerImageProxy(
  fastify,
  { download = downloadPublicImage, now = Date.now, limits = {} } = {},
) {
  // in-memory LRU; every visitor requests the same covers
  const cache = new Map();
  const pending = new Map();
  const missing = new Map();
  const run = createWorkLimiter(limits);
  let cacheBytes = 0;

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (now() >= entry.expiresAt) {
      cache.delete(key);
      cacheBytes -= entry.bytes.length;
      return null;
    }
    cache.delete(key); // refresh recency
    cache.set(key, entry);
    return entry;
  }

  function cacheSet(key, entry) {
    const existing = cache.get(key);
    if (existing) {
      cacheBytes -= existing.bytes.length;
      cache.delete(key);
    }
    cache.set(key, entry);
    cacheBytes += entry.bytes.length;
    while (
      (cache.size > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES) &&
      cache.size
    ) {
      const oldest = cache.keys().next().value;
      const dropped = cache.get(oldest);
      cache.delete(oldest);
      cacheBytes -= dropped.bytes.length;
    }
  }

  function sendImage(req, reply, image) {
    reply
      .header("Cache-Control", CACHE_CONTROL)
      .header("ETag", image.etag)
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'");
    if (matchesTag(req.headers["if-none-match"], image.etag))
      return reply.code(304).send();
    return reply.type(image.mime).send(image.bytes);
  }

  function sendMissing(reply) {
    return reply.code(404).header("Cache-Control", "no-store").send("Image could not be found.");
  }

  fastify.get("/img", async (req, reply) => {
    const raw = req.query.url;
    if (typeof raw !== "string" || !raw || raw.length > MAX_URL_LENGTH)
      return reply.code(400).send("Missing or invalid url query parameter");

    const cached = cacheGet(raw);
    if (cached) return sendImage(req, reply, cached);

    if (missing.get(raw) > now()) return sendMissing(reply);
    missing.delete(raw);

    let request = pending.get(raw);
    if (!request || request.controller.signal.aborted) {
      request = { controller: new AbortController(), readers: 0 };
      const shared = request;
      request.promise = run(
        rawClientIp(req.raw),
        async () => {
          const image = await download(raw, {
            maxBytes: MAX_IMAGE_BYTES,
            timeoutMs: DOWNLOAD_TIMEOUT_MS,
            headers: REQUEST_HEADERS,
            signal: shared.controller.signal,
          });
          shared.controller.signal.throwIfAborted();
          const entry = {
            ...image,
            etag: contentTag(image.bytes),
            expiresAt: now() + CACHE_TTL_MS,
          };
          cacheSet(raw, entry);
          return entry;
        },
        { signal: shared.controller.signal },
      ).catch((error) => {
        if (error.upstreamStatus === 404 || error.upstreamStatus === 410) {
          missing.set(raw, now() + MISSING_TTL_MS);
          if (missing.size > CACHE_MAX_ENTRIES) missing.delete(missing.keys().next().value);
        }
        throw error;
      }).finally(() => {
        if (pending.get(raw) === shared) pending.delete(raw);
      });
      pending.set(raw, request);
    }
    request.readers++;
    let waiting = true;
    const detach = () => {
      if (!waiting) return;
      waiting = false;
      if (--request.readers === 0) request.controller.abort();
    };
    reply.raw.once("close", detach);
    try {
      const result = await request.promise;
      if (!reply.raw.destroyed) return sendImage(req, reply, result);
    } catch (error) {
      if (reply.raw.destroyed) return;
      if (error.code === "WORK_BUSY")
        return reply
          .code(503)
          .header("Retry-After", "1")
          .header("Cache-Control", "no-store")
          .send("Image downloads are busy. Please retry shortly.");
      if (error.upstreamStatus === 404 || error.upstreamStatus === 410) return sendMissing(reply);
      const message = String((error && error.message) || error);
      if (/unsupported image type/i.test(message))
        return reply.code(415).send(message);
      if (TARGET_ERROR.test(message)) return reply.code(403).send(message);
      console.warn(`[img-proxy] ${message}`);
      return reply.code(502).send("Image could not be loaded.");
    } finally {
      reply.raw.removeListener("close", detach);
      detach();
    }
  });
}
