// Same-origin delivery, allowlisted-mirror upstreams only. Never cache CDN
// error bodies as game data: GitHub rate-limit text has been served by CDNs
// with HTTP 200.
import { Readable, Transform } from "node:stream";
import { finished } from "node:stream/promises";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mkdirSync,
  statSync,
  unlinkSync,
  readdirSync,
  createReadStream,
  createWriteStream,
} from "node:fs";
import { readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { envNumber } from "./env.js";

export const GAME_ASSET_REVISION = "4cf9c5500d0644a7de082e1a37d1be8ab46514f8";
const PREFIX = "/game-assets/1games-rips/";
const MIRROR_PREFIX = "/game-assets/m/";
// Host allowlist for the universal mirror relay. Each key maps to an ordered
// list of equivalent static upstreams that the relay tries in turn, so a CDN
// that refuses one file can be covered by a sibling endpoint. jsDelivr, for
// example, enforces its package-size guard (403 "Package size exceeded") per
// endpoint against that edge's own cache, so a path that 403s on
// cdn.jsdelivr.net frequently still serves from fastly/gcore and vice versa.
// Static file mirrors only: proxying API/ad/tracking hosts would break them and
// turn this into an open relay. Add new mirror hosts here (and only here).
export const MIRRORS = {
  jsdelivr: ["https://cdn.jsdelivr.net/", "https://fastly.jsdelivr.net/", "https://gcore.jsdelivr.net/"],
  fastly: ["https://fastly.jsdelivr.net/"],
  gcore: ["https://gcore.jsdelivr.net/"],
  statically: ["https://cdn.statically.io/"],
  ghraw: ["https://raw.githubusercontent.com/"],
  // Any GitHub user-content host (objects., media., gist., user-images., …).
  // The host varies per link, so it travels in the relayed path
  // ("ghuc/<host>/<path>") and is validated against this suffix. Query strings
  // are forwarded for this mirror only: release assets and private images are
  // signed there.
  ghuc: [],
  // raw.githack.com and rawcdn.githack.com are only redirects to
  // raw.githubusercontent.com these days (301, same path shape) and the relay
  // refuses upstream redirects, so the githack mirror is served from GitHub
  // directly.
  githack: ["https://raw.githubusercontent.com/"],
  // bbcdn.githack.com is githack's Bitbucket front end and keeps Bitbucket's
  // raw path shape ("user/repo/raw/ref/file").
  bbgithack: ["https://bitbucket.org/"],
  cdnjs: ["https://cdnjs.cloudflare.com/"],
};

// A GitHub user-content hostname ("objects.githubusercontent.com", …). The bare
// domain serves nothing, so a subdomain is required.
export const GITHUB_USERCONTENT =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.githubusercontent\.com$/i;
// A relayed path is relayed exactly as the visitor sent it. A jsDelivr path
// can contain percent escapes ("fruit%20ninja/Build/x.js") and the CDN must
// see the same path the browser would have sent directly, so the raw request
// target is used upstream. Fastify hands over a decoded wildcard parameter,
// which is only good enough for content-type and file-name checks.
const SEGMENT = /^[-A-Za-z0-9._~!$&'()*+,;=:@%]+$/;
const ESCAPE = /^[0-9A-Fa-f]{2}$/;

// Decodes one path segment, or returns null when it could name a different
// file than the visitor asked for: a malformed escape, an encoded separator
// or a traversal segment.
export function decodeAssetSegment(segment) {
  if (!SEGMENT.test(segment)) return null;
  for (let i = segment.indexOf("%"); i !== -1; i = segment.indexOf("%", i + 1)) {
    if (!ESCAPE.test(segment.slice(i + 1, i + 3))) return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }
  // A decoded separator would smuggle a path segment past the checks below.
  if (/[/\\\0]/.test(decoded)) return null;
  if (decoded === "." || decoded === "..") return null;
  return decoded;
}

// Validates a raw (still percent-encoded) asset path and returns its decoded
// form, or null when the path is not relayable. An empty segment is refused
// too, so "//" and a trailing slash never reach the CDN.
export function decodeAssetPath(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 1024) return null;
  const decoded = [];
  for (const segment of raw.split("/")) {
    const value = decodeAssetSegment(segment);
    if (value === null) return null;
    decoded.push(value);
  }
  return decoded.join("/");
}

// The raw request target, without the query string. Client query strings are
// never forwarded upstream.
export function rawTarget(req) {
  const target = (req && req.raw && req.raw.url) || "";
  const q = target.indexOf("?");
  const path = q === -1 ? target : target.slice(0, q);
  // An absolute-form target ("GET http://host/x") is not a path.
  return path.startsWith("/") ? path : "";
}

// GitHub signs release assets and private user images in the query string
// ("?X-Amz-Signature=…"), so the ghuc mirror forwards it. A null return means
// the query is too long or contains something that could smuggle a second
// request; the route answers 400 instead of fetching a URL that differs from
// the one the visitor asked for.
export function rawSearch(req) {
  const target = (req && req.raw && req.raw.url) || "";
  const q = target.indexOf("?");
  if (q === -1) return "";
  const search = target.slice(q);
  if (
    search.length > 4096 ||
    !/^\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/.test(search)
  )
    return null;
  return search;
}

// The relay answers opaque URLs as well: /s/<token>/<file>. The token is
// base64url of "<mirror>:<directory>", so a page never has to show the CDN
// layout it pulls from ("/game-assets/m/jsdelivr/gh/user/repo@ref/file.js").
// The token is derived from the path instead of being stored, so the same file
// keeps the same token across restarts and cached pages keep working.
export const TOKEN_PREFIX = "/s/";

export function assetToken(mirror, dir) {
  return Buffer.from(`${mirror}:${dir}`, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function parseAssetToken(token) {
  if (typeof token !== "string" || !token || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const payload = Buffer.from(
    token.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  ).toString("utf8");
  const colon = payload.indexOf(":");
  if (colon <= 0) return null;
  const mirror = payload.slice(0, colon);
  const dir = payload.slice(colon + 1);
  if (!MIRRORS[mirror]) return null;
  if (!dir || decodeAssetPath(dir) === null) return null;
  // Only the canonical spelling is accepted, so one token can never stand
  // for two different paths.
  if (assetToken(mirror, dir) !== token) return null;
  return { mirror, dir };
}

// The opaque form of a relay path: the directory travels in the token and the
// file name stays readable, the way a file host serves it.
export function opaqueAssetUrl(mirror, path) {
  if (!MIRRORS[mirror] || typeof path !== "string") return null;
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return null;
  const dir = path.slice(0, slash);
  const file = path.slice(slash + 1);
  return `${TOKEN_PREFIX}${assetToken(mirror, dir)}/${file}`;
}

// Only small assets are held in memory and cached. FNAF-style builds are split
// into ~20MB parts: buffering one would eat a third of the cache budget and
// make the visitor wait for the whole file before the first byte.
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
// Disc-based emulator archives exceed 64 MB; large bodies still stream with
// the same 4 MB memory buffer and bounded disk cache.
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
// Buffered downloads are memory-bound. Streamed bodies release their slot as
// soon as the size is known, so a 20MB game can't starve the rest of the site.
const SLOTS = 4;
const HEAD_TTL_MS = 5 * 60 * 1000;
const VALIDATE_BYTES = 512;
// Ask upstreams for an uncompressed body. Native fetch inflates gzip/br on its
// own but leaves the on-wire Content-Length header untouched, so a length read
// from such a response describes the *compressed* bytes. Acting on it truncated
// every compressed text asset (the FNAF loader's 19,599-byte main.js arrived as
// 7,229 bytes and the game sat at 0% forever). We never forward upstream
// compression anyway, so identity costs nothing and makes sizes truthful.
const UPSTREAM_HEADERS = { "accept-encoding": "identity" };

// A stalled upstream is cut loose after this long without a single byte and
// the transfer continues on the next mirror. 45s used to leave the visitor
// staring at a frozen progress bar; 20s is still generous for a slow but
// steady link, which resets the timer on every chunk.
const STALL_MS = Math.max(5000, Number(process.env.GAME_ASSET_STALL_MS) || 20000);

// A big build (a 30MB Unity wasm) was never cached: it is streamed, and the
// memory cache only keeps bodies that fit in the buffer limit. So every
// visitor pulled the same build through the VPS again. Streamed bodies are
// written to disk instead and served from there next time, which costs no
// upstream bandwidth at all.
const DISK_CACHE_DIR =
  process.env.GAME_ASSET_CACHE_DIR ||
  join(process.cwd(), "cache", "game-assets");
// The cached builds are private: they must never land inside the directory
// that is served as static files.
const PUBLIC_DIR = resolve(
  fileURLToPath(new URL("../public/", import.meta.url)),
);
const DISK_CACHE_MAX_BYTES = envNumber("GAME_ASSET_DISK_CACHE_MB", 4096) * 1024 * 1024;
const DISK_CACHE_TTL_MS = Math.max(
  60_000,
  (Number(process.env.GAME_ASSET_DISK_CACHE_MIN) || 1440) * 60_000,
);

// A path that pins a commit never changes, so the browser may keep it for a
// year instead of re-pulling tens of megabytes every five minutes. A path on
// a moving ref (@main) keeps the short life it had.
const PINNED_REF = /@[0-9a-f]{40}(?:\/|$)/;

export function assetCacheControl(path) {
  return PINNED_REF.test(String(path || ""))
    ? "public, max-age=31536000, immutable"
    : "public, max-age=300";
}

// A build that is still being pulled may end short. It keeps the short life
// so a broken copy cannot sit in a browser cache for a year.
const STREAMED_CACHE_CONTROL = "public, max-age=300";

// Cross-origin loaders need the range metadata and the relay's retry delay.
const EXPOSED_HEADERS = "Content-Length, Content-Range, Accept-Ranges, Retry-After";
const RETRY_SECONDS = 10;

// The same URL is loaded with and without an Origin header: a <script> tag
// sends none, a fetch() does. A cache that keeps the first copy under the bare
// URL hands it to the second, and the second is CORS-checked. Pinned builds
// are cached for a year, so Vary: Origin goes on every relay answer, not only
// on the ones that echo an origin.
function addOriginVary(reply) {
  const current = String(reply.getHeader("Vary") || "");
  if (!current) reply.header("Vary", "Origin");
  else if (!/(?:^|,)\s*(?:origin|\*)\s*(?:,|$)/i.test(current)) {
    reply.header("Vary", `${current}, Origin`);
  }
}

// --- disk cache for the builds that are too big to keep in memory ---

// The cache lives in its own directory so a build can be served straight from
// disk: it is already on the box, so the visitor waits for a file read and
// not for a download through the VPS.
function creatediskcache(dir, maxBytes = DISK_CACHE_MAX_BYTES, ttlMs = DISK_CACHE_TTL_MS) {
  let ready;
  const paths = (key) => {
    const hash = createHash("sha256").update(String(key)).digest("hex");
    return {
      data: join(dir, hash + ".bin"),
      meta: join(dir, hash + ".json"),
    };
  };
  const ensure = () => {
    if (maxBytes === 0) return false;
    if (ready !== undefined) return ready;
    const target = resolve(dir);
    if (target === PUBLIC_DIR || target.startsWith(PUBLIC_DIR + sep)) {
      console.warn(
        `[game-assets] refusing to cache builds in the served directory: ${target}`,
      );
      return (ready = false);
    }
    try {
      mkdirSync(dir, { recursive: true });
      return (ready = true);
    } catch {
      return (ready = false);
    }
  };
  const get = async (key) => {
    if (!ensure()) return null;
    const target = paths(key);
    try {
      const info = await stat(target.data);
      if (!info.isFile() || info.size === 0 || Date.now() - info.mtimeMs > ttlMs)
        return null;
      const meta = JSON.parse(await readFile(target.meta, "utf8"));
      if (meta.size !== info.size) return null;
      return {
        path: target.data,
        size: info.size,
        type:
          typeof meta?.type === "string"
            ? meta.type
            : "application/octet-stream",
        cacheControl:
          typeof meta?.cacheControl === "string"
            ? meta.cacheControl
            : "public, max-age=300",
        mtime: info.mtimeMs,
      };
    } catch {
      return null;
    }
  };
  // Half-written builds from a crash or a restart are never usable, and they
  // are not in the budget either. They are swept once, when the cache is
  // opened.
  const sweep = () => {
    if (!ensure()) return;
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of entries) {
      if (!name.endsWith(".tmp")) continue;
      const target = join(dir, name);
      try {
        if (statSync(target).mtimeMs > cutoff) continue;
        unlinkSync(target);
      } catch {
        /* already gone */
      }
    }
  };
  // Keeps the cache inside its budget: the oldest files go first. Walking the
  // whole directory on every write is wasteful, so it runs at most once a
  // minute.
  let lastTrim = 0;
  let trimming = false;
  const trim = async () => {
    if (!maxBytes || trimming) return;
    const now = Date.now();
    if (now - lastTrim < 60_000) return;
    lastTrim = now;
    trimming = true;
    try {
      const entries = await readdir(dir);
      let total = 0;
      const files = [];
      for (const name of entries) {
        if (!name.endsWith(".bin")) continue;
        try {
          const info = await stat(join(dir, name));
          total += info.size;
          files.push({ name, size: info.size, mtime: info.mtimeMs });
        } catch {
          /* the file vanished while we looked at it */
        }
      }
      if (total <= maxBytes) return;
      files.sort((a, b) => a.mtime - b.mtime);
      for (const file of files) {
        if (total <= maxBytes) break;
        try {
          const path = join(dir, file.name);
          if ((await stat(path)).mtimeMs !== file.mtime) continue;
          await unlink(path);
          total -= file.size;
          await unlink(join(dir, file.name.replace(/\.bin$/, ".json"))).catch(() => {});
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* cache directory unavailable */
    } finally {
      trimming = false;
    }
  };
  return { paths, get, trim, ensure, sweep };
}


// Scope zero-based numbering to the manifest: other builds with these names start at part1.
const ZERO_BASED_SECOND_PARTS = new Set([
  "ParrrotVR/ultrapoolwebport/main/index2.wasm.part001",
  "gh/wasmdotrip/Peak-Port@main/Build/WebGL.data.unityweb.part001",
  "gh/dashiellbenton/ports@eba8ce5c67b504f01f3c536ffdbd4275e18d78b6/tmfds/Build/b70.data.unityweb.part001",
  "gh/docs-g-classroommyflies/rte@main/Build/Build.data.unityweb.part1",
  "gh/googleuserclassroomcontent/wassat@main/Build/FNaF_Shooter_GD.data.unityweb.part1",
]);

export function validGameAsset(path, data, range) {
  const isBuild = /\.(?:unityweb|wasm)(?:\.part\d+)?$/.test(path);
  // An empty file is a real file: the Construct 3 exports ship empty script
  // stubs (fall-guys/redblackset.js and pathfind.js are empty blobs in the
  // repository), and the browser loads those without trouble. Refusing them
  // turned two harmless files into a 502 that stopped the whole game. A build
  // file may never be empty.
  if (!data.length) return !isBuild;
  // A validated 206 can start on any bytes, including text resembling an error.
  if (range?.start > 0) return true;
  const text = data.subarray(0, 256).toString("utf8").trimStart();
  if (/^(?:\d{3}:|Failed to fetch|Package size exceeded|File size exceeded|Couldn't find)/i.test(text)) return false;
  // HTML is valid for mirrored game documents, but never for binary assets.
  if (/^(?:<!doctype html|<html)/i.test(text) && !/\.html?$/i.test(path)) return false;
  if (isBuild) {
    // A verified partial response can start inside the file or contain only a size probe.
    if (range && range.end + 1 < range.size && data.length < VALIDATE_BYTES) return true;
    if (data.length < VALIDATE_BYTES) return false;
    // Later split parts start in the middle of an opaque binary stream.
    const part = path.match(/\.part(\d+)$/);
    if (part && (Number(part[1]) > 1 || ZERO_BASED_SECOND_PARTS.has(path))) return true;
    // This build starts at part00, so its part01 has no WebAssembly header.
    if (path.split("/").pop() === "6b69ec426bff8a6bd4e760a1d5f507b9.wasm.part01") return true;
    // Unity ships three web formats and only two of them are gzip: the
    // "Compressed" build type wraps the data in its own container ("UnityWeb
    // Compressed") and the WebGL framework file is the loader module itself
    // ("var UnityModule = (function() {"). Both are valid files, and refusing
    // them broke 3dash, BitLife, 10 Minutes Till Dawn and others with a 502.
    const head = data.subarray(0, 256);
    if (head.includes(Buffer.from("UnityWeb Compressed"))) return true;
    if (head.includes(Buffer.from("var UnityModule"))) return true;
    if (head.includes(Buffer.from("var Unity Module"))) return true;
    // Older Unity builds ship a bare function expression as their WASM framework.
    if (/\.wasm\.framework\.unityweb(?:\.part1)?$/.test(path) && /^\(function\s*\(\s*Module\s*\)/.test(text)) return true;
    const gzip = data[0] === 31 && data[1] === 139;
    if (path.includes(".data.")) return gzip || text.startsWith("UnityWebData1.0");
    if (path.includes(".wasm")) return gzip || data.subarray(0, 4).equals(Buffer.from([0, 97, 115, 109]));
  }
  return true;
}

export function registerGameAssets(app, { fetchimpl = fetch, timeoutMs = 20000, stallMs = STALL_MS, maxCacheBytes = MAX_CACHE_BYTES, maxFileBytes = MAX_FILE_BYTES, cacheDir = DISK_CACHE_DIR } = {}) {
  const diskcache = creatediskcache(cacheDir);
  diskcache.sweep();
  const cache = new Map();
  const pending = new Map();
  const heads = new Map();
  const headpending = new Map();
  const failures = new Map();
  const writing = new Map();
  let cacheBytes = 0;
  let active = 0;
  const waiting = [];

  // Every answer the relay gives is CORS-checked by the game page, and a
  // response without the header is refused by the browser before the page
  // can read it: the console then shows "blocked by CORS policy" instead of
  // the status that was actually sent. The routes below set the header
  // themselves, but a request that never reaches a route (a wrong method, a
  // path the router does not know) is answered by Fastify itself, and an
  // error that escapes a handler is answered by the error handler. This hook
  // is the backstop: a relay answer that leaves without the header does not
  // get one.
  const relayroots = [PREFIX, TOKEN_PREFIX, MIRROR_PREFIX].map((prefix) =>
    prefix.slice(0, -1),
  );
  app.addHook("onSend", async (req, reply) => {
    // "/s?x=1" is the relay root with a query string, not another path.
    const path = (req.raw.url || "").split("?")[0];
    const isrelay = relayroots.some(
      (root) => path === root || path.startsWith(root + "/"),
    );
    if (!isrelay) return;
    addOriginVary(reply);
    if (reply.getHeader("Access-Control-Allow-Origin")) return;
    reply.header("Access-Control-Allow-Origin", req.headers.origin || "*");
    reply.header("Access-Control-Expose-Headers", EXPOSED_HEADERS);
  });

  async function withSlot(fn) {
    if (active >= SLOTS) await new Promise(resolve => waiting.push(resolve));
    else active++;
    let held = true;
    // A streamed body no longer holds asset bytes in memory, so hand the slot
    // back immediately instead of keeping it for the whole transfer.
    const release = () => {
      if (!held) return;
      held = false;
      if (waiting.length) waiting.shift()();
      else active--;
    };
    try {
      return await fn(release);
    } finally {
      release();
    }
  }

  // Abort a request that never answers, or one that stops sending mid-body. A
  // fixed deadline can't cover a 20MB part on a slow uplink, but a stalled
  // transfer can be cut off safely.
  function stallguard(initial = timeoutMs) {
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(new Error("upstream stalled")), initial);
    return {
      signal: controller.signal,
      reset() {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(new Error("upstream stalled")), stallMs);
      },
      clear() { clearTimeout(timer); },
    };
  }

  function contentType(path, response) {
    return /\.html?$/i.test(path) ? "text/html; charset=utf-8"
      : /\.(?:mjs|js)$/i.test(path) ? "application/javascript; charset=utf-8"
      : /\.wasm$/i.test(path) ? "application/wasm"
      : /\.json$/i.test(path) ? "application/json; charset=utf-8"
      : /\.css$/i.test(path) ? "text/css; charset=utf-8"
      : response.headers.get("content-type") || "application/octet-stream";
  }

  function encoded(response) {
    const value = response.headers.get("content-encoding");
    return value && value.toLowerCase() !== "identity";
  }

  // Only an identity length describes the bytes fetch hands us. Check it at
  // EOF too: an interrupted body must never become a successful cache entry.
  function declaredLength(response) {
    const value = response.headers.get("content-length");
    if (value === null) return null;
    if (!/^\d+$/.test(value) || Number(value) > maxFileBytes) throw new Error("Invalid or excessive asset length");
    return encoded(response) ? null : Number(value);
  }

  // "fetch failed" on its own says nothing: the reason (a refused connection,
  // a name that no longer resolves, a TLS error) is in the cause. The relay
  // log is the only place where that shows up, so it is spelled out there.
  function describeError(error) {
    if (!error) return "unknown error";
    const parts = [error.message || String(error)];
    if (error.upstream) parts.push(`upstream=${error.upstream}`);
    const cause = error.cause;
    if (cause) {
      if (cause.code) parts.push(cause.code);
      if (cause.message && cause.message !== error.message) parts.push(cause.message);
      if (cause.hostname) parts.push(`host=${cause.hostname}`);
    }
    return parts.join(" / ");
  }

  async function openUpstream(upstreamUrl, validatePath, requested, signal, ifRange) {
    signal.throwIfAborted();
    const guard = stallguard();
    const headers = { ...UPSTREAM_HEADERS };
    if (requested) headers.range = requested;
    if (ifRange) headers["if-range"] = ifRange;
    let response;
    try {
      response = await fetchimpl(upstreamUrl, {
        signal: AbortSignal.any([guard.signal, signal]),
        redirect: "error",
        headers,
      });
      const value = response.headers.get("content-range");
      if (response.status === 416 && requested) {
        const match = /^bytes \*\/(\d+)$/i.exec(value);
        if (match && Number(match[1]) <= maxFileBytes && !parseRange(requested, Number(match[1]))) {
          throw rangeError(Number(match[1]));
        }
      }
      if (response.status !== 200 && response.status !== 206) {
        throw Object.assign(new Error(`CDN returned ${response.status}`), { upstreamStatus: response.status });
      }
      let length = declaredLength(response);
      let range = null;
      if (response.status === 206) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(value);
        if (requested && match && !encoded(response) && Number(match[3]) <= maxFileBytes) {
          range = parseRange(requested, Number(match[3]));
        }
        if (!range || range.start !== Number(match[1]) || range.end !== Number(match[2]) ||
            (length !== null && length !== range.end - range.start + 1)) {
          throw new Error("CDN returned an invalid byte range");
        }
        length = range.end - range.start + 1;
      } else if (value) {
        throw new Error("CDN returned a range instead of the complete asset");
      }
      const tag = response.headers.get("etag");
      // Web ReadableStream async-iterators queue return() behind a pending next();
      // reader.cancel() aborts an in-flight read and cancels the upstream body at once.
      const reader = response.body?.getReader?.();
      const iterator = reader
        ? {
            next: () => reader.read(),
            return: () => reader.cancel().then(() => ({ value: undefined, done: true })),
            [Symbol.asyncIterator]() { return this; },
          }
        : (response.body || Readable.from([]))[Symbol.asyncIterator]();
      const onAbort = () => { iterator.return?.().catch(() => {}); };
      signal.addEventListener("abort", onAbort, { once: true });
      return {
        iterator, guard, length, range, signal, onAbort,
        etag: !encoded(response) && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag) ? tag : null,
        type: contentType(validatePath, response),
      };
    } catch (error) {
      guard.clear();
      await response?.body?.cancel().catch(() => {});
      if (!response && error && typeof error === "object" && !error.upstream) error.upstream = upstreamUrl;
      throw error;
    }
  }

  async function closeUpstream(opened) {
    opened.guard.clear();
    opened.signal?.removeEventListener("abort", opened.onAbort);
    await opened.iterator.return?.().catch(() => {});
  }

  // Fetch one upstream URL with size caps and body validation shared by all
  // routes. Upstream hosts are fixed constants above: visitor input only ever
  // selects a path, never a host.
  //
  // Returns { data, type } when the asset fits in memory, or { stream, type }
  // when it should be piped straight to the client.
  async function fetchAsset(upstreamUrl, validatePath, release, requested, signal) {
    const opened = await openUpstream(upstreamUrl, validatePath, requested, signal);
    const { iterator, guard, type, length, range } = opened;
    const chunks = [];
    let size = 0;
    let streaming = false;
    let validated = false;

    try {
      const ignored = requested && !range && length !== null;
      for (;;) {
        signal.throwIfAborted();
        const next = await iterator.next();
        if (next.done) {
          if (length !== null && size !== length) throw new Error("Incomplete game asset");
          const data = Buffer.concat(chunks, size);
          if (!validated && !validGameAsset(validatePath, data, range)) throw new Error("CDN returned invalid game data");
          return { data, type, range };
        }
        const chunk = Buffer.from(next.value);
        chunks.push(chunk);
        size += chunk.length;
        if (size > maxFileBytes) throw new Error("Asset exceeds download limit");
        if (length !== null && size > length) throw new Error("Asset exceeds its declared length");
        // Judge the body before falling through to the next mirror; a short
        // first chunk is not evidence of anything.
        if (!validated && size >= VALIDATE_BYTES) {
          if (!validGameAsset(validatePath, Buffer.concat(chunks, VALIDATE_BYTES), range)) {
            throw new Error("CDN returned invalid game data");
          }
          if (ignored && !parseRange(requested, length)) throw rangeError(length);
          validated = true;
        }
        // Start streaming once the prefix passes. An ignored Range may only
        // need the first byte, even when the entire asset would fit in RAM.
        guard.reset();
        if (validated && (length > MAX_BUFFER_BYTES || size > MAX_BUFFER_BYTES || (ignored && size < length))) {
          if (!requested || length !== null) release();
          streaming = true;
          return { stream: { ...opened, chunks }, type, range };
        }
      }
    } finally {
      if (!streaming) await closeUpstream(opened);
    }
  }

  // A suffix is safe only for the same commit or a matching strong ETag. For
  // a full replay, compare the entire prefix without retaining it in memory.
  async function* continueOnNextMirror(upstreams, validatePath, state, from, signal) {
    const path = new URL(upstreams[from]).pathname.slice(1);
    const pinned = /^gh\/[^/]+\/[^/]+@[0-9a-f]{40}\//.test(path);
    const digest = from + 1 < upstreams.length ? createHash("sha256") : null;
    let sent = 0;
    let etag = state.etag;
    for (let i = from; i < upstreams.length; i++) {
      const before = sent;
      let opened;
      try {
        let skip = 0;
        let prefix;
        if (i === from) {
          opened = state;
          for (const chunk of state.chunks) {
            signal.throwIfAborted();
            digest?.update(chunk);
            sent += chunk.length;
            yield chunk;
          }
          state.chunks.length = 0;
        } else {
          const sameCommit = pinned && (new URL(upstreams[i]).pathname === "/" + path || upstreams[i] === githubFallback(path));
          const offset = (state.range?.start ?? 0) + sent;
          const range = etag || sameCommit ? `bytes=${offset}-${state.range?.end ?? ""}` : null;
          opened = await openUpstream(upstreams[i], validatePath, range, signal, etag);
          const total = opened.range?.size ?? opened.length;
          const expected = state.range?.size ?? state.length;
          if (total !== null && (total <= offset || (expected !== null && total !== expected))) {
            throw new Error("Mirror returned a different asset size");
          }
          // A full replay of the same commit can use a mirror-specific ETag.
          if (etag && opened.etag && opened.etag !== etag && (opened.range || !sameCommit))
            throw new Error("Mirror asset changed");
          const verified = sameCommit || (etag && opened.etag === etag);
          if (!verified && (opened.range || (state.range && total === null))) throw new Error("Unverified mirror range");
          if (!opened.range) {
            // A client slice starts at a file offset; its digest covers only
            // the bytes already delivered inside that slice.
            if (state.range) opened.iterator = sliceStream(opened.iterator, state.range, signal, opened.guard);
            skip = sent;
            prefix = createHash("sha256");
          }
          if (!sameCommit) state.cacheControl = STREAMED_CACHE_CONTROL;
        }
        for (;;) {
          signal.throwIfAborted();
          const next = await opened.iterator.next();
          if (next.done) {
            if (sent === before || (state.length !== null && sent !== state.length)) throw new Error("Incomplete game asset");
            return;
          }
          opened.guard.reset();
          let chunk = Buffer.from(next.value);
          if (skip) {
            const drop = Math.min(skip, chunk.length);
            prefix.update(chunk.subarray(0, drop));
            skip -= drop;
            if (skip) continue;
            if (!prefix.digest().equals(digest.copy().digest())) throw new Error("Mirror asset prefix changed");
            etag = opened.etag;
            chunk = chunk.subarray(drop);
            if (!chunk.length) continue;
          }
          state.length ??= opened.range?.size ?? opened.length;
          if (sent + chunk.length > (state.length ?? maxFileBytes)) throw new Error("Asset exceeds expected size");
          digest?.update(chunk);
          sent += chunk.length;
          yield chunk;
        }
      } catch (error) {
        if (signal.aborted || i + 1 === upstreams.length) throw error;
      } finally {
        if (opened) await closeUpstream(opened);
      }
    }
  }

  // A mirror may ignore Range. Stop its full response at the end of the slice.
  async function* sliceStream(body, range, signal, guard) {
    let offset = 0;
    for await (const chunk of body) {
      signal.throwIfAborted();
      guard?.reset();
      const start = Math.max(0, range.start - offset);
      const end = Math.min(chunk.length, range.end + 1 - offset);
      if (end > start) yield chunk.subarray(start, end);
      offset += chunk.length;
      if (offset > range.end) return;
    }
  }

  // Try the same path across a mirror's ordered upstream list until one returns
  // valid data. Single-upstream mirrors simply have a one-entry list, so every
  // mirror flows through the same mechanism. URLs are fully formed by callers.
  function isWhole(range) {
    return range.start === 0 && range.end + 1 === range.size;
  }

  async function fetchAny(upstreams, path, release, key, requested, signal) {
    let lastError;
    let allMissing = true;
    for (let i = 0; i < upstreams.length; i++) {
      try {
        const asset = await fetchAsset(upstreams[i], path, release, requested, signal);
        // The upstream URL says whether the file is pinned: a commit hash never
        // changes, a branch can. A pinned build may sit in the browser for a
        // year instead of being pulled again every five minutes.
        const cacheControl = assetCacheControl(upstreams[i]);
        if (!asset.stream) return { ...asset, cacheControl };
        // Too big for memory: the visitor gets the stream, and the rest of
        // the mirror list is kept in case this one stops halfway.
        asset.stream.cacheControl = cacheControl;
        const body = continueOnNextMirror(upstreams, path, asset.stream, i, signal);
        if (requested && asset.stream.length !== null) {
          const range = asset.range || parseRange(requested, asset.stream.length);
          if (!isWhole(range)) return {
            range, type: asset.type,
            stream: Readable.from(asset.range ? body : sliceStream(body, range, signal)),
          };
          asset.range = range;
        }
        return {
          ...cacheToDisk(key, Readable.from(body), asset.stream),
          type: asset.type,
          range: asset.range,
          // A body that is still on its way may be cut short. It may not sit in
          // the browser for a year: a half-written build would be stuck there
          // and the game could never load again. The copy on disk is complete
          // and checked, and that one is served with the long life.
          cacheControl: STREAMED_CACHE_CONTROL,
          // The size of the file, when the upstream told the truth. The
          // visitor gets it as Content-Length: the Unity loader refuses to
          // show any progress without it.
          length: asset.stream.length,
        };
      } catch (error) {
        if (signal.aborted || error.statusCode === 416) throw error;
        if (error.upstreamStatus !== 404) allMissing = false;
        lastError = error;
      }
    }
    if (allMissing && lastError) lastError.retryAfter = 300;
    throw lastError;
  }

  // Writes a streamed build to the disk cache while it goes to the visitor.
  // The file is written under a temp name and renamed when the body is
  // complete, so a half-finished transfer never becomes a cache entry.
  function cacheToDisk(key, source, state) {
    // A cold range and a normal GET can both receive the entire file.
    if (!key || writing.has(key) || !diskcache.ensure()) return { stream: source };
    const paths = diskcache.paths(key);
    const tmp = `${paths.data}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let finishCache;
    const diskReady = new Promise((resolve) => { finishCache = resolve; });
    writing.set(key, diskReady);
    void diskReady.then(() => {
      if (writing.get(key) === diskReady) writing.delete(key);
    });
    let written = 0;
    let complete = false;
    // A failed write (a full disk, a revoked permission) costs the cache entry
    // and nothing else: the visitor's download carries on without the copy.
    let writable = true;
    const drop = () => {
      finishCache(false);
      void unlink(tmp).catch(() => {});
    };
    const file = createWriteStream(tmp);
    file.once("close", () => {
      if (!complete) void unlink(tmp).catch(() => {});
    });
    // "The visitor left" and "the upstream failed" both end the copy, in
    // either order and sometimes more than once. One idempotent teardown runs
    // them all, and closing the file here is what frees the descriptor. An
    // abandoned download used to leave that descriptor open for the life of
    // the process: unpiping the tee does not close the write stream behind it,
    // so every abort leaked one temp file and one fd until a restart.
    let closed = false;
    const abandon = () => {
      if (closed) return;
      closed = true;
      complete = false;
      writable = false;
      file.destroy();
      drop();
      // Unpiping alone leaves the CDN response held by a paused generator, so
      // the upstream transfer is cancelled explicitly as well.
      if (!source.destroyed) source.destroy();
    };
    // A failed write (a full disk, a revoked permission) costs the cache entry
    // and nothing else: the visitor's download carries on without the copy, so
    // this one must not stop the upstream.
    file.on("error", () => {
      writable = false;
      complete = false;
      drop();
    });
    // A real tee: the chunk is copied into the file and passed on, so the
    // visitor and the cache both see every byte.
    const tee = new Transform({
      transform(chunk, _encoding, done) {
        written += chunk.length;
        if (!writable || file.destroyed) return done(null, chunk);
        if (file.write(chunk)) return done(null, chunk);
        // Waiting for the file to drain must end when the file fails or
        // closes too, or the visitor's download would hang with it.
        const resume = () => {
          file.off("drain", resume);
          file.off("error", resume);
          file.off("close", resume);
          done(null, chunk);
        };
        file.once("drain", resume);
        file.once("error", resume);
        file.once("close", resume);
      },
      final(done) {
        // The whole body is through. The rename on "finish" owns the file from
        // here, so a visitor that leaves during the flush cannot cancel a
        // build that is already complete on disk.
        closed = true;
        complete = writable;
        if (writable) file.end();
        else drop();
        done();
      },
    });
    source.on("error", (error) => {
      tee.destroy(error);
      abandon();
    });
    // An upstream that closes without ending its body would leave the visitor
    // waiting on a tee that never finishes.
    let ended = false;
    source.on("end", () => {
      ended = true;
    });
    source.on("close", () => {
      if (ended || closed) return;
      tee.destroy(new Error("upstream closed before the body ended"));
    });
    // The visitor may walk away mid-build. Fastify destroys the payload when
    // the response closes early, so a closed tee is the signal. The
    // half-written file is never a cache entry and would eat the disk budget.
    tee.on("close", abandon);
    file.on("finish", async () => {
      if (!complete) { drop(); return; }
      // A body that ended short of the length the upstream announced is a cut
      // build. It would be served from disk for a day with the year-long
      // Cache-Control of a pinned path, so it is not kept.
      const { length, type, cacheControl } = state;
      if (length !== null && written !== length) { drop(); return; }
      try {
        await rename(tmp, paths.data);
        await writeFile(
          paths.meta,
          JSON.stringify({ type, size: written, cacheControl }),
        );
        finishCache(true);
        void diskcache.trim();
      } catch {
        drop();
      }
    });
    source.pipe(tee);
    return { stream: tee, diskReady };
  }

  // A HEAD probe must never download the asset. Split-file loaders ask for the
  // size of every part before they start, so buffering here meant 160MB of
  // pointless traffic (and a timeout) just to learn eight numbers.
  async function fetchHead(upstreamUrl, path) {
    const guard = stallguard();
    let response;
    try {
      response = await fetchimpl(upstreamUrl, {
        method: "HEAD",
        signal: guard.signal,
        redirect: "error",
        headers: UPSTREAM_HEADERS,
      });
      if (response.status !== 200) throw new Error(`CDN returned ${response.status}`);
      return {
        length: declaredLength(response), type: contentType(path, response),
        cacheControl: assetCacheControl(upstreamUrl),
      };
    } finally {
      guard.clear();
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  }

  async function fetchHeadAny(upstreams, path) {
    let lastError;
    for (const upstream of upstreams) {
      try {
        return await fetchHead(upstream, path);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  function storeInCache(key, asset) {
    if (asset.data.length <= maxCacheBytes && asset.data.length <= MAX_BUFFER_BYTES) {
      while (cache.size && cacheBytes + asset.data.length > maxCacheBytes) {
        const oldest = cache.keys().next().value;
        cacheBytes -= cache.get(oldest).data.length;
        cache.delete(oldest);
      }
      cache.set(key, asset);
      cacheBytes += asset.data.length;
    }
  }

  async function serveCached(key, loader, requested, response) {
    if (response.destroyed) return null;
    const asset = cache.get(key);
    if (asset) {
      cache.delete(key);
      cache.set(key, asset);
      return asset;
    }
    // A slice may follow a full cache fill. Never let a full GET (or another
    // slice) join a partial download or inherit its failure.
    const pendingKey = requested && !pending.has(key) ? `${requested}:${key}` : key;
    let holder = pending.get(pendingKey);
    if (!holder) {
      if (pending.size >= 64) {
        const disk = await diskcache.get(key);
        if (disk) return { disk };
        throw Object.assign(new Error("cooldown"), { statusCode: 503 });
      }
      holder = { controller: new AbortController(), readers: 0, claimed: false };
      holder.task = (async () => {
        let disk = await diskcache.get(key);
        if (disk) return { disk };
        // A whole-file range (bytes=0-) writes under `key` with its own pendingKey.
        const fill = writing.get(key);
        if (fill) {
          let timer;
          try {
            const ready = await Promise.race([
              fill,
              new Promise((resolve) => { timer = setTimeout(resolve, stallMs, false); }),
            ]);
            if (ready) {
              disk = await diskcache.get(key);
              if (disk) return { disk };
            }
          } finally {
            clearTimeout(timer);
          }
        }
        const remaining = (failures.get(pendingKey) || 0) - Date.now();
        if (remaining > 0)
          throw Object.assign(new Error("cooldown"), {
            statusCode: 503,
            retryAfter: Math.ceil(remaining / 1000),
          });
        const fetched = await withSlot((release) => loader(release, key, holder.controller.signal));
        if (fetched.data && (!fetched.range || isWhole(fetched.range)) && !cache.has(key))
          storeInCache(key, { ...fetched, range: null });
        return fetched;
      })();
      const clear = () => {
        if (pending.get(pendingKey) === holder) pending.delete(pendingKey);
      };
      void holder.task.then(async (fetched) => {
        await fetched.diskReady;
        clear();
      }, clear);
      pending.set(pendingKey, holder);
    }
    // Before the response is ready, a range probe may have several readers.
    // No one reader owns the upstream connection or the shared disk fill.
    let responseFinished = false;
    let disconnected = false;
    holder.readers++;
    response.once("finish", () => { responseFinished = true; });
    function detach() {
      const done = responseFinished || response.writableFinished;
      if (!done) disconnected = true;
      if (--holder.readers || done) return;
      if (pending.get(pendingKey) === holder) pending.delete(pendingKey);
      holder.controller.abort();
    }
    response.once("close", detach);
    try {
      const fetched = await holder.task;
      if (disconnected || response.destroyed) {
        if (!holder.readers && !holder.claimed) fetched.stream?.destroy();
        return null;
      }
      if (!fetched.stream) return fetched;
      if (!holder.claimed) {
        holder.claimed = true;
        return fetched;
      }
      if (fetched.diskReady) {
        let timer;
        try {
          const ready = await Promise.race([
            fetched.diskReady,
            new Promise((resolve) => { timer = setTimeout(resolve, stallMs, false); }),
          ]);
          if (ready) {
            const disk = await diskcache.get(key);
            if (disk) return { disk };
          }
        } finally {
          clearTimeout(timer);
        }
      }
      // A slow or failed fill should not block followers or create competing writers.
      if (disconnected || response.destroyed) return null;
      // An independent retry owns its own cancellation, separate from sibling readers.
      const fallback = new AbortController();
      const stop = () => {
        if (!responseFinished && !response.writableFinished) fallback.abort();
      };
      response.once("close", stop);
      return await withSlot((release) => loader(release, undefined, fallback.signal));
    } catch (error) {
      if (disconnected || holder.controller.signal.aborted || response.destroyed) return null;
      if (error && error.statusCode) throw error;
      if (failures.size >= 256) failures.delete(failures.keys().next().value);
      failures.set(pendingKey, Date.now() + (error.retryAfter || RETRY_SECONDS) * 1000);
      throw error;
    }
  }

  async function serveHead(key, loader) {
    const cached = heads.get(key);
    if (cached && cached.expires > Date.now()) return cached;
    let task = headpending.get(key);
    if (!task) {
      task = loader().then((meta) => {
        const entry = { ...meta, expires: Date.now() + HEAD_TTL_MS };
        if (heads.size >= 512) heads.delete(heads.keys().next().value);
        heads.set(key, entry);
        return entry;
      }).finally(() => headpending.delete(key));
      headpending.set(key, task);
    }
    return task;
  }

  // Redirected cors-mode fetches stay CORS-checked across the whole chain,
  // so echo the origin (public static files only; upstream cookies are
  // never forwarded or stored). The service worker redirects a CDN request
  // to this relay, which makes the browser send "Origin: null"; that is
  // echoed too. Every response path needs this, the disk one included.
  //
  // A request without an Origin (a <script> tag) gets the wildcard: a copy of
  // that answer kept by a cache may later be handed to a CORS fetch, and it
  // has to pass the check on its own.
  function sendCors(req, reply) {
    addOriginVary(reply);
    reply.header("Access-Control-Allow-Origin", req.headers.origin || "*");
    reply.header("Access-Control-Expose-Headers", EXPOSED_HEADERS);
  }

  function sendHeaders(req, reply, asset, cacheControl) {
    sendCors(req, reply);
    // Native fetch decoded any HTTP compression. Do not forward upstream
    // Content-Encoding/Length, Set-Cookie, redirects or cache-error headers.
    return reply
      .type(asset.type)
      .header(
        "Cache-Control",
        cacheControl || asset.cacheControl || "public, max-age=300",
      );
  }

  // Called only for a single byte range. All three sources use the same bounds.
  function parseRange(header, size) {
    const [first, last] = header.slice(6).split("-");
    const start = first ? Number(first) : Math.max(0, size - Number(last));
    const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
    return start <= end ? { start, end, size } : null;
  }

  function rangeError(size) {
    return Object.assign(new Error("Range not satisfiable"), { statusCode: 416, size });
  }

  // A chunked 200 that ignored Range has no usable total until EOF. Keep a
  // bounded window for probes, so a failed cache write can't break them.
  async function sizeUnknownRange(signal, key, asset, requested, release) {
    const bounds = parseRange(requested, maxFileBytes);
    const width = bounds ? bounds.end - bounds.start + 1 : 0;
    // No need to spool a complete, open-ended read just to learn its size.
    if (/^bytes=0-$/i.test(requested) || (!asset.diskReady && width > MAX_BUFFER_BYTES)) return asset;
    const abort = () => asset.stream.destroy();
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) abort();
      if (width > MAX_BUFFER_BYTES) {
        release();
        await finished(asset.stream.resume(), { cleanup: true });
        const disk = await asset.diskReady && await diskcache.get(key);
        return disk ? { disk } : null;
      }
      // The pending request cap also bounds the total memory for small probes.
      if (width <= 65536) release();
      const suffix = requested[6] === "-";
      const data = Buffer.alloc(width);
      let size = 0;
      for await (const chunk of asset.stream) {
        if (width && suffix) {
          // A suffix can straddle chunks. Keep the last `width` bytes in a ring.
          const tail = chunk.subarray(-width);
          const at = (size + chunk.length - tail.length) % width;
          const copied = tail.copy(data, at);
          if (copied < tail.length) tail.copy(data, 0, copied);
        } else if (bounds && size <= bounds.end && size + chunk.length > bounds.start) {
          chunk.copy(data, Math.max(0, size - bounds.start), Math.max(0, bounds.start - size));
        }
        size += chunk.length;
      }
      await asset.diskReady;
      const range = parseRange(requested, size);
      if (!range) throw rangeError(size);
      const wrap = suffix && size > width ? size % width : 0;
      const slice = wrap
        ? Buffer.concat([data.subarray(wrap), data.subarray(0, wrap)])
        : data.subarray(0, range.end - range.start + 1);
      return { range, type: asset.type, data: slice };
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  function sendAsset(req, reply, asset, requested) {
    const entry = asset.disk || asset;
    const size = entry.size ?? entry.data?.length ?? entry.length;
    const range = asset.fullResponse
      ? null
      : (asset.range || (requested && size != null && parseRange(requested, size)));
    if (!asset.fullResponse && requested && size != null && !range) throw rangeError(size);
    sendHeaders(req, reply, entry, range ? "no-store" : undefined);
    reply.header("Accept-Ranges", requested && !range ? "none" : "bytes");
    if (range) {
      reply.code(206);
      reply.header("Content-Range", `bytes ${range.start}-${range.end}/${range.size}`);
      reply.header("Content-Length", range.end - range.start + 1);
    } else if (size != null) reply.header("Content-Length", size);
    if (asset.disk) return reply.send(createReadStream(entry.path, range ? { start: range.start, end: range.end } : undefined));
    if (asset.stream) return reply.send(asset.stream);
    return reply.send(range && !asset.range ? entry.data.subarray(range.start, range.end + 1) : entry.data);
  }

  function sendHead(req, reply, meta) {
    // Fastify's auto-generated HEAD route rewrites the payload length, so write
    // the probe response directly: the visitor gets the real size and we never
    // touch the body.
    reply.hijack();
    const headers = {
      "content-type": meta.type,
      "cache-control": meta.cacheControl || "public, max-age=300",
      "accept-ranges": "bytes",
      "access-control-allow-origin": req.headers.origin || "*",
      "access-control-expose-headers": EXPOSED_HEADERS,
      vary: "Origin",
    };
    const length = meta.data?.length ?? meta.size ?? meta.length;
    if (length != null) headers["content-length"] = String(length);
    reply.raw.writeHead(200, headers);
    reply.raw.end();
  }

  // A visitor-side failure used to be invisible from here: this relay reported
  // through app.log, but Fastify is constructed without a logger, so every
  // warning was discarded, and Caddy records only aborted streams. "It hangs on
  // my tablet" therefore looked identical to "the visitor never asked". Client
  // aborts always leave a line now; a full per-request trace is opt-in via
  // GAME_ASSET_LOG=1 so it can be switched on without a code change.
  const traceAll = process.env.GAME_ASSET_LOG === "1";
  function observe(req, reply, key) {
    const started = Date.now();
    let sent = 0;
    const count = (chunk) => {
      if (!chunk || typeof chunk === "function") return;
      sent += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    };
    const write = reply.raw.write.bind(reply.raw);
    const end = reply.raw.end.bind(reply.raw);
    reply.raw.write = function (chunk, ...rest) { count(chunk); return write(chunk, ...rest); };
    reply.raw.end = function (chunk, ...rest) { count(chunk); return end(chunk, ...rest); };
    let finished = false;
    reply.raw.once("finish", () => { finished = true; });
    reply.raw.once("close", () => {
      const aborted = !finished && !reply.raw.writableFinished;
      if (!aborted && !traceAll) return;
      const ua = String(req.headers["user-agent"] || "-").slice(0, 110);
      const line = `${req.method} ${key} -> ${reply.raw.statusCode} sent=${sent}B in ${Date.now() - started}ms ua="${ua}"`;
      // console, not app.log: pm2 only receives what the modules write directly.
      if (aborted) console.warn(`[game-assets] client aborted ${line}`);
      else console.info(`[game-assets] served ${line}`);
    });
  }

  // An error response is still a CORS response. Without the header the browser
  // refuses to hand it to the page and reports "blocked by CORS policy", which
  // hides the real status (502/503) behind a network error. Every failure path
  // therefore carries the same origin echo the success paths do.
  function sendRelayError(req, reply, key, error, logContext) {
    sendCors(req, reply);
    if (error && error.statusCode === 416) {
      return reply.code(416).header("Cache-Control", "no-store").header("Accept-Ranges", "bytes")
        .header("Content-Range", `bytes */${error.size}`).send();
    }
    if (error && error.statusCode === 503) {
      return reply.code(503).header("Cache-Control", "no-store").header("Retry-After", String(error.retryAfter || 2)).send("Game CDN temporarily unavailable; retry shortly.");
    }
    console.warn(`[game-assets] ${logContext}: ${key}: ${describeError(error)}`);
    return reply.code(502).header("Cache-Control", "no-store").header("Retry-After", String(error.retryAfter || RETRY_SECONDS)).send("Game CDN temporarily unavailable; retry shortly.");
  }

  // jsDelivr refuses repos over its package-size guard on a cold edge, which is
  // exactly what a 350MB FNAF archive trips. GitHub's raw host serves the same
  // bytes for the same pinned path, so use it as the last resort instead of
  // failing a whole split archive on one cold edge.
  // A jsDelivr path is "gh/<user>/<repo>@<ref>/<file>", but the ref may be
  // missing ("gh/<user>/<repo>/<file>") and GitHub's raw host then serves the
  // default branch. Both forms are needed: jsDelivr blocks abusive users
  // outright ("403 User <name> is blocked") while the file is still on GitHub.
  function githubFallback(path) {
    const match = path.match(/^gh\/([^/]+)\/([^/@]+)(@[^/]+)?\/(.+)$/);
    if (!match) return null;
    const [, user, repo, ref, file] = match;
    return `https://raw.githubusercontent.com/${user}/${repo}/${ref ? ref.slice(1) : "HEAD"}/${file}`;
  }

  function mirrorUpstreams(mirror, path, search = "") {
    // The GitHub user-content host is the first path segment; only hosts under
    // githubusercontent.com may be selected, so this stays a static mirror and
    // not an open proxy.
    if (mirror === "ghuc") {
      const slash = path.indexOf("/");
      if (slash <= 0) return null;
      const host = path.slice(0, slash).toLowerCase();
      if (!GITHUB_USERCONTENT.test(host)) return null;
      const rest = path.slice(slash + 1);
      if (!rest) return null;
      return [`https://${host}/${rest}${search}`];
    }
    const list = MIRRORS[mirror].map(base => base + path + search);
    // Some raw links omit the branch: /user/repo/game/file instead of
    // /user/repo/HEAD/game/file. Try the literal URL first, then its default branch.
    if (mirror === "ghraw" || mirror === "githack") {
      const match = /^([^/]+\/[^/]+)\/(.+)$/.exec(path);
      if (match && !/^(?:HEAD|main|master)\//.test(match[2]))
        list.push(`https://raw.githubusercontent.com/${match[1]}/HEAD/${match[2]}`);
    }
    const fallback = ["jsdelivr", "fastly", "gcore"].includes(mirror) ? githubFallback(path) : null;
    return fallback ? [...list, fallback] : list;
  }

  // The 1games-rips repo has no GitHub raw twin, so both refs are jsDelivr.
  // The pinned revision comes first: it never changes. @main is the fallback
  // for when jsDelivr cannot retrieve the cold commit URL from GitHub.
  function ripsUpstreams(path) {
    return [
      `https://cdn.jsdelivr.net/gh/mynamescrax/1games-rips@${GAME_ASSET_REVISION}/${path}`,
      `https://cdn.jsdelivr.net/gh/mynamescrax/1games-rips@main/${path}`,
    ];
  }

  async function serveRequest(req, reply, key, upstreams, path) {
    try {
      if (req.method === "HEAD") {
        const meta = cache.get(key) || await diskcache.get(key) ||
          await serveHead(key, () => withSlot(() => fetchHeadAny(upstreams, path)));
        return sendHead(req, reply, meta);
      }
      const header = req.headers.range?.trim();
      const requested = /^bytes=(?:\d+-\d*|-\d+)$/i.test(header) && !req.headers["if-range"] ? header : null;
      const asset = await serveCached(key, async (release, cacheKey, signal) => {
        const fetched = await fetchAny(upstreams, path, release, cacheKey, requested, signal);
        if (!requested || !fetched.stream || fetched.range) return fetched;
        const sized = await sizeUnknownRange(signal, key, fetched, requested, release);
        if (sized) return sized;
        // The mirror ignored Range and the disk fill failed. A fresh complete
        // response can still stream without buffering the whole file in RAM.
        const full = await withSlot(next => fetchAny(upstreams, path, next, undefined, null, signal));
        return { ...full, fullResponse: true };
      }, requested, reply.raw);
      if (!asset || reply.raw.destroyed) return reply.hijack();
      return sendAsset(req, reply, asset, requested);
    } catch (error) {
      if (reply.raw.destroyed) return reply.hijack();
      return sendRelayError(req, reply, key, error, "game CDN asset failed validation");
    }
  }

  app.get(`${PREFIX}*`, async (req, reply) => {
    // The raw path goes upstream untouched; the decoded one only decides
    // whether the request is relayable at all.
    const raw = rawTarget(req);
    const path = raw.startsWith(PREFIX) ? raw.slice(PREFIX.length) : "";
    const decoded = decodeAssetPath(path);
    observe(req, reply, `1games-rips/${path}`);
    // Fixed public repository only: no arbitrary host, query or traversal relay.
    if (decoded === null || decoded.includes("@")) {
      sendCors(req, reply);
      return reply.code(400).header("Cache-Control", "no-store").send("Invalid game asset path");
    }
    return serveRequest(req, reply, `rips:${path}`, ripsUpstreams(path), decoded);
  });

  // Opaque relay URLs: /s/<token>/<file>
  // The token carries the mirror and the directory, the URL carries the file
  // inside it. Same upstreams, same validation, same cache as the plain
  // relay path - only the shape of the URL differs.
  app.get(`${TOKEN_PREFIX}*`, async (req, reply) => {
    const raw = rawTarget(req);
    const rest = raw.startsWith(TOKEN_PREFIX) ? raw.slice(TOKEN_PREFIX.length) : "";
    const slash = rest.indexOf("/");
    const token = slash === -1 ? rest : rest.slice(0, slash);
    const subpath = slash === -1 ? "" : rest.slice(slash + 1);
    const parsed = parseAssetToken(token);
    const decoded = parsed ? decodeAssetPath(subpath) : null;
    const search = parsed && parsed.mirror === "ghuc" ? rawSearch(req) : "";
    observe(req, reply, `s/${rest}`);
    if (!parsed || decoded === null || search === null) {
      sendCors(req, reply);
      return reply.code(400).header("Cache-Control", "no-store").send("Invalid game asset path");
    }
    const dirdecoded = decodeAssetPath(parsed.dir);
    const upstream = subpath ? `${parsed.dir}/${subpath}` : parsed.dir;
    const decodedpath = subpath ? `${dirdecoded}/${decoded}` : dirdecoded;
    const upstreams = mirrorUpstreams(parsed.mirror, upstream, search);
    if (!upstreams) {
      sendCors(req, reply);
      return reply.code(400).header("Cache-Control", "no-store").send("Invalid game asset path");
    }
    // A signed GitHub URL is one cache entry of its own: the same path with a
    // different signature is a different file.
    return serveRequest(req, reply, `s:${token}/${subpath}${search}`, upstreams, decodedpath);
  });

  // Universal mirror relay: /game-assets/m/<mirror>/<path>
  // The mirror key selects a fixed allowlisted host; visitor input only ever
  // supplies the path. Client query strings are never forwarded upstream.
  app.get(`${MIRROR_PREFIX}*`, async (req, reply) => {
    const raw = rawTarget(req);
    const rest = raw.startsWith(MIRROR_PREFIX) ? raw.slice(MIRROR_PREFIX.length) : "";
    const slash = rest.indexOf("/");
    const mirror = slash === -1 ? rest : rest.slice(0, slash);
    const subpath = slash === -1 ? "" : rest.slice(slash + 1);
    const decoded = decodeAssetPath(subpath);
    const search = mirror === "ghuc" ? rawSearch(req) : "";
    observe(req, reply, `m/${rest}`);
    if (!MIRRORS[mirror] || decoded === null || search === null) {
      sendCors(req, reply);
      return reply.code(400).header("Cache-Control", "no-store").send("Invalid mirror asset path");
    }
    const upstreams = mirrorUpstreams(mirror, subpath, search);
    if (!upstreams) {
      sendCors(req, reply);
      return reply.code(400).header("Cache-Control", "no-store").send("Invalid mirror asset path");
    }
    return serveRequest(req, reply, `m:${mirror}/${subpath}${search}`, upstreams, decoded);
  });
}
