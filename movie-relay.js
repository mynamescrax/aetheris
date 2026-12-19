import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import zlib from "node:zlib";
import { resolvePublicUrl, pinnedLookup } from "./lib/public-network.js";
import { envNumber } from "./lib/env.js";
import { createRelayLimiter } from "./lib/relay-limiter.js";
import { rawClientIp } from "./lib/client-ip.js";

const MAX_REDIRECTS = 5;
const PROXY_ROUTE = "/movie-proxy";
// Pull-zone mirrors can keep an old path-keyed cache entry; new Bunny pages
// use this route so media never lands on a stale /movie-proxy cache record.
const PROXY_ROUTE_V2 = "/movie-proxy/v2";
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
// HTML/CSS is rewritten synchronously, so keep it smaller than JSON/HLS.
const MAX_DOC_BYTES = 4 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 8 * 1024 * 1024;

// Relayed documents may only talk to the relay. The image hosts are allowed
// directly because players set artwork from CSS/JS strings the URL hooks
// can't see.
const RELAY_CSP =
  "default-src 'self' data: blob:; " +
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "connect-src 'self' blob:; " +
  "img-src 'self' data: blob: https://flagcdn.com https://image.tmdb.org; " +
  "media-src 'self' data: blob:; " +
  "font-src 'self' data: https://fonts.gstatic.com; " +
  "frame-src 'self' blob:; " +
  "worker-src 'self' blob:; " +
  "form-action 'self'; " +
  "base-uri https:";

// Routes that fetch and serve third-party content.
const RELAY_ROUTES = [PROXY_ROUTE, "/api.php", "/hls-resolve"];
// Everything a dedicated relay host serves. Anything else there is a 404, so
// the relay origin holds no accounts, tokens or first-party pages.
const RELAY_HOST_PATHS = [
  ...RELAY_ROUTES,
  "/movie-ping",
  "/js/movie-proxy-client.js",
  "/js/movie-proxy-client.js.v2.js",
  "/hls-player.html",
  "/js/vendor/hls.min.js",
];

function matchesRoute(path, routes) {
  return routes.some((r) => path === r || path.startsWith(r + "/"));
}

const SAFE_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i;

function isBunnyDelivery(req) {
  return (
    req.headers.host === "144.91.64.65" &&
    req.headers["x-aetheris-delivery"] === "bunny"
  );
}

// Bunny's pull-zone origin receives Host: 144.91.64.65 and carries the
// visitor-facing hostname in CDN-Host (Caddy trusts its own X-Aetheris-Delivery
// marker). Rewritten HTML must never point players at the bare origin IP.
function requestHost(req) {
  if (isBunnyDelivery(req)) {
    const cdnHost = String(req.headers["cdn-host"] || "").trim();
    if (SAFE_HOST.test(cdnHost)) return cdnHost;
    return "aetheris.win";
  }
  return String(req.headers.host || req.hostname || "");
}

function requestHostname(req) {
  return requestHost(req)
    .toLowerCase()
    .replace(/:\d+$/, "");
}

// Caddy terminates TLS, so trust its X-Forwarded-Proto for the scheme.
function requestOrigin(req) {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const requestedProto = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : forwardedProto?.split(",")[0];
  const proto = requestedProto === "https" ? "https" : req.protocol;
  return new URL(`${proto}://${requestHost(req)}`).origin;
}

function proxyRouteFor(req) {
  return req.routeOptions?.url === PROXY_ROUTE_V2 || isBunnyDelivery(req)
    ? PROXY_ROUTE_V2
    : PROXY_ROUTE;
}

const BLOCKED_DOMAINS = new Set([
  "adexchangerapid.com",
  "usrpubtrk.com",
  "histats.com",
  "s10.histats.com",
]);

// Trackers, analytics and trailer embeds that providers load next to the
// player. None of them matter for playback, so the relay answers them itself
// instead of spending the VPS's shared upstream budget on them.
const NOISE_DOMAINS = [
  "youtube.com",
  "youtube-nocookie.com",
  "googletagmanager.com",
  "google-analytics.com",
  "cloudflareinsights.com",
  "whos.amung.us",
  "histats.com",
];
// Flixer and Hexa are two frontends on one backend.
const FLIXER_DOMAINS = ["flixer.gd", "flixer.su", "hexa.su"];
// Flixer's update checker polls version.json every few seconds per viewer
// (~12 requests per play). One cached copy per host is plenty.
const VERSION_CACHE_MS = 60_000;
// Media hosts sometimes throttle the shared VPS IP or return transient
// gateway/reset errors. Share one retry budget across those failures, and
// only retry safe reads before any response bytes reach the viewer.
const MAX_UPSTREAM_RETRIES = 1;
// doomsday.mom's Cloudflare Worker intermittently throws Error 1101 (HTTP 500)
// and keeps failing on the same keep-alive socket. Retry on a fresh connection.
const MAX_WORKER_RETRIES = 2;
const EMPTY_HTML = "<!DOCTYPE html><html><body></body></html>";
// Media segments are immutable once published, and some CDNs throttle the
// shared VPS egress. A small LRU serves repeated requests (seek storms,
// player retry loops, several viewers on one title) from memory. 0 disables.
const SEGMENT_CACHE_BYTES = envNumber("MOVIE_SEGMENT_CACHE_MB", 192) * 1024 * 1024;
const SEGMENT_CACHE_TTL_MS = Math.max(
  60_000,
  (Number(process.env.MOVIE_SEGMENT_TTL_MIN) || 15) * 60_000,
);
const SEGMENT_MAX_ENTRY_BYTES = 24 * 1024 * 1024;
// Deterministic failures (expired signatures, deleted media) are worth
// answering locally for a bit; retry loops otherwise hammer the upstream.
// 403 is handled separately: Cloudflare challenge HTML clears on its own.
const NEGATIVE_TTL_MS = {
  400: 60_000,
  401: 60_000,
  403: 15_000,
  404: 60_000,
  410: 60_000,
};
const NEGATIVE_MAX_ENTRIES = 2048;
const MEDIA_EXT_RE = /\.(ts|m4s|m4v|mp4|m4a|aac|mp3|vtt|srt|key|cmfv|cmfa)$/i;

const SIGNED_REQUEST_HEADERS = [
  "x-api-key", "x-request-timestamp", "x-request-nonce",
  "x-request-signature", "x-client-fingerprint", "x-fingerprint-lite",
  "x-server", "x-only-sources", "bw90agfmywth",
];

function serveCachedBody(reply, entry, tag) {
  try {
    reply.raw.on("error", () => {});
    reply.hijack();
    reply.raw.writeHead(entry.status, {
      ...entry.headers,
      "x-movie-cache": tag,
    });
    reply.raw.end(entry.body);
  } catch {
    /* client went away; nothing to answer */
  }
}

function hostMatches(hostname, domains) {
  const host = String(hostname || "").toLowerCase();
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

// Requests the relay answers without going upstream, or null.
function localAnswer(rawUrl, dest) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    hostMatches(url.hostname, NOISE_DOMAINS) ||
    // Our own beacon resolved against a provider's <base>.
    url.pathname === "/movie-ping"
  ) {
    return dest === "iframe" || dest === "document"
      ? { status: 200, type: "text/html; charset=utf-8", body: EMPTY_HTML }
      : { status: 204 };
  }
  // Player analytics endpoints; they only ever 405 or waste an upstream
  // round trip when relayed.
  if (
    url.pathname === "/api/send" &&
    hostMatches(url.hostname, [...FLIXER_DOMAINS, "vidsrc.su"])
  )
    return { status: 204 };
  // Cloudflare RUM telemetry relayed onto our origin.
  if (
    ["/cdn-cgi/rum", "/cdn-cgi/beacon"].includes(url.pathname) &&
    hostMatches(url.hostname, [...FLIXER_DOMAINS, "vidsrc.su"])
  )
    return { status: 204 };
  return null;
}

function isCachedVersionFile(url) {
  return (
    hostMatches(url.hostname, FLIXER_DOMAINS) &&
    url.pathname === "/version.json"
  );
}

function throttleDelayMs(retryAfter) {
  const seconds = Number(retryAfter);
  if (retryAfter != null && Number.isFinite(seconds) && seconds >= 0)
    return Math.min(seconds * 1000, 3000);
  return 800;
}

// Some players build API hosts from location.hostname, e.g.
// "themoviedb." + location.hostname. Inside the relay that is our own host
// (themoviedb.aetheris.win), so map it back onto the provider's domain,
// taken from the referer the relay client sends with every request.
function remapOwnSubdomain(rawTarget, ownHostname, referer) {
  if (!ownHostname || !referer) return rawTarget;
  try {
    const target = new URL(rawTarget);
    const host = target.hostname.toLowerCase();
    if (!host.endsWith(`.${ownHostname}`)) return rawTarget;
    const refHost = new URL(referer).hostname.toLowerCase();
    if (
      !refHost ||
      refHost === ownHostname ||
      refHost.endsWith(`.${ownHostname}`)
    )
      return rawTarget;
    target.hostname = `${host.slice(0, -(ownHostname.length + 1))}.${refHost}`;
    return target.href;
  } catch {
    return rawTarget;
  }
}

// 2vcdn.skin's hls4 playlist is a decoy made of TikTok ad images. They
// "play" as black video and never trigger the player's hls4 -> hls3
// fallback, so refuse them and let the fallback fire.
function isDecoyAdImage(raw) {
  let url;
  try {
    url = raw instanceof URL ? raw : new URL(String(raw));
  } catch {
    return false;
  }
  return (
    url.hostname.toLowerCase().endsWith(".tiktokcdn.com") &&
    url.pathname.toLowerCase().includes("/ad-site-i18n")
  );
}

// Planetary's HLS host answers cold segments with a 72-byte WebP placeholder
// instead of video. VidRock's player sticks to that source, skipping gaps and
// retrying the placeholder hundreds of times. Failing it lets the player's own
// next API source (ngcloud/doomsday) serve real MPEG-TS.
const DISABLED_MEDIA_HOSTS = ["planetaryodyssey.xyz"];

function isDisabledMediaHost(raw) {
  try {
    const url = raw instanceof URL ? raw : new URL(String(raw));
    return hostMatches(url.hostname, DISABLED_MEDIA_HOSTS);
  } catch {
    return false;
  }
}

function looksLikePlaylistPath(pathname) {
  return /m3u8/i.test(pathname) || /\.m3u$/i.test(pathname);
}

// MPEG-TS packets begin with 0x47; some hosts wrap them in a 64-byte fake PNG.
function fakePngPrefixLength(head) {
  return head &&
    head.length > 64 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head.subarray(60, 64).toString("latin1") === "tsDa" &&
    head[64] === 0x47
    ? 64
    : 0;
}

function isTransportStreamHead(head) {
  if (!head || head.length < 2) return false;
  if (head[0] === 0x47) {
    // Confirm the 188-byte packet boundary instead of mistaking any text
    // starting with "G" for TS.
    return head.length > 188 && head[188] === 0x47;
  }
  const prefix = fakePngPrefixLength(head);
  return prefix > 0 && head[prefix] === 0x47;
}

// Decode Content-Encoding streams incrementally so mislabeled binary segments
// are sniffed before any HTML/text size cap is applied.
function createDecodedStream(response) {
  let stream = response;
  for (const enc of encodingsToUndo(response.headers["content-encoding"] || "")) {
    let transform;
    if (enc === "identity") continue;
    if (enc === "gzip") transform = zlib.createGunzip();
    else if (enc === "br") transform = zlib.createBrotliDecompress();
    else if (enc === "deflate") transform = zlib.createInflate();
    else if (
      enc === "zstd" &&
      typeof zlib.createZstdDecompress === "function"
    )
      transform = zlib.createZstdDecompress();
    else throw new Error("Unsupported upstream encoding.");
    stream.on("error", (error) => transform.destroy(error));
    stream = stream.pipe(transform);
  }
  return stream;
}

function peekFirstChunk(stream) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stream.off("readable", onReadable);
      stream.off("end", onEnd);
      stream.off("close", onClose);
      stream.off("error", onError);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onReadable = () => {
      const chunk = stream.read();
      if (chunk !== null) finish(resolve, chunk);
    };
    const onEnd = () => finish(resolve, null);
    const onClose = () => finish(resolve, null);
    const onError = (error) => finish(reject, error);
    stream.on("readable", onReadable);
    stream.once("end", onEnd);
    stream.once("close", onClose);
    stream.once("error", onError);
    if (stream.readableEnded) finish(resolve, null);
    else onReadable();
  });
}

function decodeEntities(str) {
  if (!str) return str;
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function unwrapProxyUrl(rawUrl) {
  let current = decodeEntities(rawUrl ? rawUrl.trim() : "");
  while (/\/movie-proxy(?:\/v2)?\?url=/.test(current)) {
    try {
      const dummyUrl = new URL(current, "http://127.0.0.1");
      const innerParam = dummyUrl.searchParams.get("url");
      if (innerParam) {
        current = decodeEntities(innerParam.trim());
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return current;
}

const HAS_ZSTD = typeof zlib.zstdDecompressSync === "function";

// Never offer upstream an encoding we can't decode, or we'd serve the raw
// compressed bytes as text.
function normalizeAcceptEncoding(incoming) {
  const fallback = HAS_ZSTD ? "gzip, deflate, br, zstd" : "gzip, deflate, br";
  if (!incoming || typeof incoming !== "string") return fallback;
  if (!HAS_ZSTD && incoming.toLowerCase().includes("zstd")) {
    const stripped = incoming
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s && !/^zstd(\s*;|$)/i.test(s))
      .join(", ");
    return stripped || fallback;
  }
  return incoming;
}

// Content-Encoding lists codings in the order they were applied.
function encodingsToUndo(encoding) {
  return encoding
    .toLowerCase()
    .split(",")
    .map((v) => v.trim())
    .reverse();
}

function decompressBuffer(buffer, encoding) {
  if (!encoding) return buffer;
  for (const enc of encodingsToUndo(encoding)) {
    const options = { maxOutputLength: MAX_TEXT_BYTES };
    if (enc === "gzip") buffer = zlib.gunzipSync(buffer, options);
    else if (enc === "br") buffer = zlib.brotliDecompressSync(buffer, options);
    else if (enc === "deflate") buffer = zlib.inflateSync(buffer, options);
    else if (enc === "zstd" && HAS_ZSTD)
      buffer = zlib.zstdDecompressSync(buffer, options);
    else if (enc !== "identity")
      throw new Error("Unsupported upstream encoding.");
  }
  return buffer;
}

function isRealHtml(text) {
  if (!text || typeof text !== "string") return false;
  const snippet = text.slice(0, 500).toLowerCase();
  return (
    snippet.includes("<!doctype html") ||
    snippet.includes("<html") ||
    snippet.includes("<head") ||
    snippet.includes("<body")
  );
}

// Attributes whose whole value is one URL.
const SINGLE_URL_ATTRS = new Set([
  "src",
  "href",
  "data-src",
  "data-api",
  "poster",
]);
// Quoted with a bare `=`, these are already handled by rewriteHtml's first
// pass.
const FIRST_PASS_ATTRS = new Set(["src", "href", "data-src", "data-api"]);
// Comma-separated `url descriptor` candidates. Lazy loaders copy
// data-srcset into srcset with setAttribute, which the client doesn't hook.
const SRCSET_ATTRS = new Set(["srcset", "imagesrcset", "data-srcset"]);
const TAG_PATTERN =
  /<([a-zA-Z][\w:-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)(\s*\/?)>/g;
const ATTR_PATTERN =
  /(\s+)([^\s"'<>/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
// Comments and raw-text elements: `src=x` in there is code or text, not an
// attribute. Group 1 is the opening tag, which still gets rewritten.
const RAW_TEXT_PATTERN =
  /<!--[\s\S]*?-->|(<(script|style|textarea|title)\b[^>]*>)[\s\S]*?<\/\2\s*>/gi;

function rewriteSrcset(value, rewriteUrl) {
  const candidates = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i])) i++;
    if (i >= value.length) break;
    let j = i;
    while (j < value.length && !/\s/.test(value[j])) j++;
    let url = value.slice(i, j);
    let descriptor = "";
    if (/,$/.test(url)) {
      // `a.png,b.png 2x`: a trailing comma ends a descriptor-less candidate.
      url = url.replace(/,+$/, "");
      i = j;
    } else {
      let k = j;
      while (k < value.length && value[k] !== ",") k++;
      descriptor = value.slice(j, k).trim();
      i = k + 1;
    }
    const proxied = rewriteUrl(url);
    candidates.push((proxied ?? url) + (descriptor ? ` ${descriptor}` : ""));
  }
  return candidates.join(", ");
}

function rewriteTagAttributes(tag, tagName, attrs, close, rewriteUrl) {
  if (!attrs) return tag;
  const name = tagName.toLowerCase();
  // GET forms replace the action's query string (and with it ?url=) with
  // the form data, so only POST targets can be relayed.
  const isPost = /\s(?:form)?method\s*=\s*["']?post\b/i.test(attrs);
  let changed = false;
  const next = attrs.replace(
    ATTR_PATTERN,
    (match, space, attrName, eq, doubleQuoted, singleQuoted, bare) => {
      const value = doubleQuoted ?? singleQuoted ?? bare;
      if (value === undefined) return match;
      const attr = attrName.toLowerCase();
      let out = null;
      if (SINGLE_URL_ATTRS.has(attr)) {
        if (bare === undefined && eq === "=" && FIRST_PASS_ATTRS.has(attr)) {
          return match;
        }
        out = rewriteUrl(value);
      } else if (SRCSET_ATTRS.has(attr)) {
        out = rewriteSrcset(value, rewriteUrl);
      } else if (
        isPost &&
        ((attr === "action" && name === "form") || attr === "formaction")
      ) {
        out = rewriteUrl(value);
      }
      if (out === null || out === value) return match;
      changed = true;
      const quote = singleQuoted !== undefined ? "'" : '"';
      return `${space}${attrName}${eq}${quote}${out}${quote}`;
    },
  );
  return changed ? `<${tagName}${next}${close}>` : tag;
}

function rewriteMarkupAttributes(html, rewriteUrl) {
  const rewriteTags = (segment) =>
    segment.replace(TAG_PATTERN, (tag, tagName, attrs, close) =>
      rewriteTagAttributes(tag, tagName, attrs, close, rewriteUrl),
    );
  let out = "";
  let last = 0;
  for (const match of html.matchAll(RAW_TEXT_PATTERN)) {
    out += rewriteTags(html.slice(last, match.index));
    out += match[1]
      ? rewriteTags(match[1]) + match[0].slice(match[1].length)
      : match[0];
    last = match.index + match[0].length;
  }
  return out + rewriteTags(html.slice(last));
}

function rewriteHtml(html, targetUrl, proxyOrigin, proxyRoute = PROXY_ROUTE) {
  const baseUrl = new URL(unwrapProxyUrl(targetUrl.href));
  const origin = baseUrl.origin;
  const href = baseUrl.href;

  // Drop anti-devtools scripts and top-frame checks; autostart VidSrc players.
  let cleaned = html.replace(
    /<script[^>]*disable-devtool[^>]*>[\s\S]*?<\/script>/gi,
    "",
  );
  cleaned = cleaned.replace(
    /if\s*\(\s*window\s*===\s*window\.top\s*\)[\s\S]*?\}/gi,
    "/* removed top check */",
  );
  cleaned = cleaned.replace(/"autoStart"\s*:\s*false/g, '"autoStart":true');

  // Obsolete Feature-Policy metas only produce Firefox console noise.
  cleaned = cleaned.replace(
    /<meta[^>]*\bhttp-equiv\s*=\s*(["']?)feature-policy\1[^>]*>/gi,
    "",
  );

  // Keep the provider's <base> pointing upstream (Videm ships <base href="/">
  // and resolves api.php against it). It is pulled out here and put back
  // after the src/href rewrite so it never gets proxied.
  let upstreamBaseTag = null;
  const baseTagMatch = cleaned.match(/<base\b[^>]*>/i);
  if (baseTagMatch) {
    const hrefMatch = baseTagMatch[0].match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    const targetMatch = baseTagMatch[0].match(/\btarget\s*=\s*(["'])(.*?)\1/i);
    let resolved = `${origin}/`;
    try {
      const raw = hrefMatch ? decodeEntities(hrefMatch[2].trim()) : "/";
      resolved = new URL(raw || "/", origin).href;
    } catch {
      /* keep the origin-root fallback */
    }
    upstreamBaseTag =
      `<base href="${resolved}"` +
      (targetMatch ? ` target="${targetMatch[2]}"` : "") +
      ">";
    cleaned = cleaned.replace(/<base\b[^>]*>/gi, "");
  }

  // The relayed form of one URL attribute value, or null to leave it as is.
  const proxyAttrUrl = (val) => {
    if (!val) return null;
    const decoded = unwrapProxyUrl(val);
    if (
      decoded.startsWith("data:") ||
      decoded.startsWith("blob:") ||
      decoded.startsWith("javascript:") ||
      decoded === "about:blank" ||
      decoded.startsWith(PROXY_ROUTE) ||
      decoded.startsWith("#") ||
      decoded.startsWith("/js/movie-proxy-client.js")
    ) {
      return null;
    }
    // mailto:, tel: etc. can't be relayed.
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(decoded);
    if (scheme && !/^https?$/i.test(scheme[1])) return null;

    try {
      const abs = new URL(decoded, href).href;
      // No referer param here: one upstream file must map to exactly one
      // proxy URL (see rewriteJsImports).
      // The subtitle picker appends a country code to this prefix at
      // runtime, so flagcdn stays direct (allowed in RELAY_CSP).
      if (abs.startsWith("https://flagcdn.com/w40/")) return null;
      // Absolute, because some players prepend their CDN base to iframe
      // src values and a root-relative path would escape the relay.
      let proxied;
      const parsed = new URL(abs);
      if (/\/jwplayer\.js$/i.test(parsed.pathname)) {
        // Self-hosted JWPlayer finds its base with
        // src.lastIndexOf("/jwplayer.js") and loads sibling chunks from it,
        // so the literal "/jwplayer.js" must survive after the encoded
        // upstream directory.
        const directory =
          parsed.origin +
          parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/"));
        proxied = `${proxyOrigin}${proxyRoute}?url=${encodeURIComponent(directory)}/jwplayer.js${parsed.search}`;
      } else {
        proxied = `${proxyOrigin}${proxyRoute}?url=${encodeURIComponent(abs)}`;
      }
      return proxied;
    } catch {
      return null;
    }
  };

  const rewriteAttr = (match, attr, quote, val) => {
    const proxied = proxyAttrUrl(val);
    return proxied === null ? match : `${attr}=${quote}${proxied}${quote}`;
  };

  cleaned = cleaned.replace(
    /\b(src|href|data-src|data-api)=(["'])([^"']+)\2/gi,
    rewriteAttr,
  );

  // That pass only sees quoted src/href/data-src/data-api. Walk real tags
  // for unquoted values, srcset lists, posters and POST form targets.
  cleaned = rewriteMarkupAttributes(cleaned, proxyAttrUrl);

  // Posters and backdrops often live in inline CSS.
  cleaned = cleaned.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (match, open, css, close) =>
      open + rewriteCss(css, baseUrl, proxyRoute) + close,
  );
  cleaned = cleaned.replace(
    /\bstyle=(["'])([\s\S]*?)\1/gi,
    (match, quote, css) =>
      `style=${quote}${rewriteCss(css, baseUrl, proxyRoute)}${quote}`,
  );

  if (upstreamBaseTag) {
    if (/<head[^>]*>/i.test(cleaned)) {
      cleaned = cleaned.replace(/(<head[^>]*>)/i, `$1\n${upstreamBaseTag}`);
    } else {
      cleaned = `${upstreamBaseTag}\n${cleaned}`;
    }
  }

  const scriptTag = `<script>window.__MOVIE_PROXY_TARGET__=${JSON.stringify(href).replace(/</g, "\\u003c")};window.__MOVIE_PROXY_ORIGIN__=${JSON.stringify(origin).replace(/</g, "\\u003c")};window.__MOVIE_PROXY_ROUTE__=${JSON.stringify(proxyRoute).replace(/</g, "\\u003c")};</script><script src="/js/movie-proxy-client.js.v2.js?v=20261219.1"></script>`;

  // Some players (2vcdn.skin) call `$` without loading jQuery, which aborts
  // their boot. Inject full jQuery (they use $.ajax) when the page uses `$(`
  // or `$.` but neither loads nor defines it.
  let jqueryTag = "";
  if (
    !/<script[^>]*jquery[^>]*>/i.test(cleaned) &&
    /\$\s*\(|\$\./.test(cleaned) &&
    !/(var|let|const|function)\s+\$[^a-zA-Z0-9_$]|window\.\$\s*=/.test(cleaned)
  ) {
    const jqueryUrl = `${proxyOrigin}${proxyRoute}?url=${encodeURIComponent("https://cdnjs.cloudflare.com/ajax/libs/jquery/3.6.3/jquery.min.js")}`;
    jqueryTag = `<script src="${jqueryUrl}"></script>`;
  }

  if (/<head[^>]*>/i.test(cleaned)) {
    cleaned = cleaned.replace(
      /(<head[^>]*>)/i,
      `$1\n${scriptTag}\n${jqueryTag}`,
    );
  } else {
    cleaned = scriptTag + "\n" + jqueryTag + "\n" + cleaned;
  }

  // Avoid quirks mode on pages without a doctype. Must stay the last step.
  if (!/^\s*<!doctype/i.test(cleaned)) cleaned = `<!DOCTYPE html>\n${cleaned}`;

  return cleaned;
}

// These media hosts redirect away unless the referer is an embed site.
const TOTALLYACDN_REFERER = "https://cinecat.eu/";
const TNMR_ORG_REFERER = "https://aether.ist/";

function playlistReferer(targetUrl, override) {
  if (override) return override;
  try {
    const host = new URL(unwrapProxyUrl(targetUrl.href)).hostname.toLowerCase();
    if (host === "totallyacdn.org" || host.endsWith(".totallyacdn.org"))
      return TOTALLYACDN_REFERER;
    if (host.endsWith(".tnmr.org")) return TNMR_ORG_REFERER;
  } catch {
    /* fall through to the playlist URL */
  }
  return targetUrl.href;
}

function rewriteM3u8(
  playlistText,
  targetUrl,
  refererOverride,
  proxyRoute = PROXY_ROUTE,
) {
  const baseUrl = new URL(unwrapProxyUrl(targetUrl.href));
  const href = baseUrl.href;
  const referer = playlistReferer(targetUrl, refererOverride);
  const lines = playlistText.split("\n");

  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    // URI attributes also occur in MAP (fMP4 init), MEDIA (audio/subtitles),
    // I-FRAME-STREAM-INF, SESSION-KEY and low-latency PART/PRELOAD-HINT.
    if (trimmed.startsWith("#")) {
      return line.replace(/URI=(["'])([^"']+)\1/gi, (match, quote, val) => {
        try {
          const unescapedVal = unwrapProxyUrl(val);
          const abs = new URL(unescapedVal, href).href;
          if (!/^https?:/i.test(abs)) return match;
          const proxied = `${proxyRoute}?url=${encodeURIComponent(abs)}&referer=${encodeURIComponent(referer)}`;
          return `URI=${quote}${proxied}${quote}`;
        } catch {
          return match;
        }
      });
    }

    if (!trimmed.startsWith("#")) {
      try {
        const unescapedLine = unwrapProxyUrl(trimmed);
        const abs = new URL(unescapedLine, href).href;
        return `${proxyRoute}?url=${encodeURIComponent(abs)}&referer=${encodeURIComponent(referer)}`;
      } catch {
        return line;
      }
    }

    return line;
  });

  return rewritten.join("\n");
}

function rewriteCss(cssText, targetUrl, proxyRoute = PROXY_ROUTE) {
  const baseUrl = new URL(unwrapProxyUrl(targetUrl.href));
  const href = baseUrl.href;
  // No referer param, same as rewriteJsImports.
  let rewritten = cssText.replace(
    /url\((["']?)([^"']+?)\1\)/gi,
    (match, quote, url) => {
      const trimmed = url.trim();
      if (
        !trimmed ||
        trimmed.startsWith("data:") ||
        trimmed.startsWith("blob:")
      )
        return match;
      try {
        const abs = new URL(unwrapProxyUrl(trimmed), href).href;
        const proxied = `${proxyRoute}?url=${encodeURIComponent(abs)}`;
        return `url(${quote}${proxied}${quote})`;
      } catch {
        return match;
      }
    },
  );
  rewritten = rewritten.replace(
    /(@import\s+)(["'])([^"']+)\2/gi,
    (match, prefix, quote, url) => {
      try {
        const abs = new URL(unwrapProxyUrl(url.trim()), href).href;
        const proxied = `${proxyRoute}?url=${encodeURIComponent(abs)}`;
        return `${prefix}${quote}${proxied}${quote}`;
      } catch {
        return match;
      }
    },
  );
  return rewritten;
}

function rewriteJsImports(jsText, targetUrl, proxyRoute = PROXY_ROUTE) {
  const baseUrl = new URL(unwrapProxyUrl(targetUrl.href));
  const href = baseUrl.href;

  // Module URLs carry no referer param on purpose: browsers dedupe ES
  // modules by exact URL, and a per-importer param would load shared chunks
  // (React) more than once and break the app.

  // Vite's chunk table (m.f=["assets/x.js", ...]) holds paths relative to
  // the upstream origin. Its preload helper prepends the base ("/"), so the
  // entries must stay root-relative without the leading slash, or the
  // preloads go to "//movie-proxy?..." (a host named movie-proxy).
  const mapDepsPattern = /m\.f=(\(?)(\[[^;]*?\])(\)?)/g;
  let out = jsText.replace(
    mapDepsPattern,
    (whole, parenOpen, arr, parenClose) => {
      const rew = arr.replace(
        /"(?:\.\.?\/|\/)?(assets\/[^"']+\.(?:js|mjs|css|ts))"|'(?:\.\.?\/|\/)?(assets\/[^"']+\.(?:js|mjs|css|ts))'/g,
        (m, d1, d2) => {
          const p = (d1 || d2).replace(/^\.\.?\//, "");
          try {
            const abs = new URL(p, `${baseUrl.origin}/`).href;
            return JSON.stringify(
              `${proxyRoute.replace(/^\//, "")}?url=${encodeURIComponent(abs)}`,
            );
          } catch {
            return m;
          }
        },
      );
      return `m.f=${parenOpen}${rew}${parenClose}`;
    },
  );

  // A bundle can have both a chunk table and relative imports.
  out = out.replace(
    /(from\s*["']|import\s*["']|import\(\s*["'])(\.\.?\/[^"']+|\/assets\/[^"']+)(["'])/g,
    (match, prefix, path, suffix) => {
      try {
        const abs = new URL(path, href).href;
        const proxied = `${proxyRoute}?url=${encodeURIComponent(abs)}`;
        return prefix + proxied + suffix;
      } catch {
        return match;
      }
    },
  );

  // new URL("/assets/worker.ts", import.meta.url) would resolve against us.
  out = out.replace(
    /(new\s+URL\(\s*["'])(\.\.?\/[^"']+|\/assets\/[^"']+)(["'])/g,
    (match, prefix, path, suffix) => {
      try {
        const abs = new URL(path, href).href;
        const proxied = `${proxyRoute}?url=${encodeURIComponent(abs)}`;
        return prefix + proxied + suffix;
      } catch {
        return match;
      }
    },
  );

  return out;
}

function rewriteJson(jsonText, targetUrl, proxyRoute = PROXY_ROUTE) {
  const baseUrl = new URL(unwrapProxyUrl(targetUrl.href));
  const href = baseUrl.href;
  try {
    const parsed = JSON.parse(jsonText);
    const rewriteObj = (obj) => {
      if (!obj || typeof obj !== "object") return obj;
      for (const k of Object.keys(obj)) {
        if (typeof obj[k] === "string") {
          const val = obj[k].trim();
          if (
            val.startsWith("http://") ||
            val.startsWith("https://") ||
            val.endsWith(".m3u8") ||
            val.includes("/embed/")
          ) {
            try {
              const abs = new URL(unwrapProxyUrl(val), href).href;
              obj[k] =
                `${proxyRoute}?url=${encodeURIComponent(abs)}&referer=${encodeURIComponent(href)}`;
            } catch {
              /* Leave non-URL values untouched. */
            }
          }
        } else if (typeof obj[k] === "object") {
          rewriteObj(obj[k]);
        }
      }
      return obj;
    };
    return JSON.stringify(rewriteObj(parsed));
  } catch {
    return jsonText;
  }
}

export function registerMovieRelay(
  server,
  {
    resolveTarget = resolvePublicUrl,
    hlsApiBase = "https://cdn.hls.lol",
    lulApiBase = "https://lul.aether.cx",
    // Dedicated hostname for the relay (MOVIE_RELAY_HOST). Empty keeps the
    // relay on the main site.
    relayHost = "",
    // Site hostnames whose pages may frame the relay host
    // (MOVIE_RELAY_EMBEDDERS). Defaults to the relay's parent domain and its
    // subdomains (m.example.com -> example.com, *.example.com).
    embedders = [],
    // Called with { ev, name, src, kind, id, ip } for movies UI beacons
    // (lib/movie-report.js turns them into Discord reports).
    onUiEvent = null,
    limits = {},
  } = {},
) {
  const enterRelay = createRelayLimiter({
    maxConcurrent: Math.floor(envNumber("MOVIE_MAX_CONCURRENT", 32, 1)),
    maxPerKey: Math.floor(envNumber("MOVIE_MAX_PER_IP", 16, 1)),
    maxQueued: 128,
    maxQueuedPerKey: 64,
    queueTimeoutMs: 10000,
    ...limits,
  });
  const relaySignals = new WeakMap();
  relayHost = String(relayHost || "")
    .trim()
    .toLowerCase();
  const relayHostname = relayHost.replace(/:\d+$/, "");
  let frameAncestors = "'self'";
  if (relayHost) {
    const parent = relayHostname.split(".").slice(1).join(".");
    const hosts = embedders.length
      ? embedders
      : parent.includes(".")
        ? [parent, `*.${parent}`]
        : [];
    if (!hosts.length)
      console.warn(
        "[movie-proxy] set MOVIE_RELAY_EMBEDDERS: the movies page can't frame the relay host",
      );
    frameAncestors = ["'self'", ...hosts].join(" ");
  }
  const relayCsp = `${RELAY_CSP}; frame-ancestors ${frameAncestors}`;
  // host -> { at, body } for isCachedVersionFile responses.
  const versionCache = new Map();
  // url -> { status, headers, body } for media bodies; insertion order is
  // LRU order (oldest first). url -> { status, until } for negative answers.
  const bodyCache = new Map();
  const negativeCache = new Map();
  const inflight = new Map();
  let bodyCacheBytes = 0;
  const cacheStats = {
    lookups: 0,
    hits: 0,
    coalesced: 0,
    negativeHits: 0,
    stores: 0,
    evictions: 0,
  };
  let cacheStatsLogged = 0;

  function bodyCacheGet(key) {
    const entry = bodyCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > SEGMENT_CACHE_TTL_MS) {
      bodyCache.delete(key);
      bodyCacheBytes -= entry.body.length;
      return null;
    }
    bodyCache.delete(key);
    bodyCache.set(key, entry); // LRU refresh
    return entry;
  }

  function bodyCacheSet(key, entry) {
    const existing = bodyCache.get(key);
    if (existing) {
      bodyCache.delete(key);
      bodyCacheBytes -= existing.body.length;
    }
    entry.at = Date.now();
    bodyCache.set(key, entry);
    bodyCacheBytes += entry.body.length;
    cacheStats.stores++;
    while (bodyCacheBytes > SEGMENT_CACHE_BYTES && bodyCache.size) {
      const [oldKey, old] = bodyCache.entries().next().value;
      bodyCache.delete(oldKey);
      bodyCacheBytes -= old.body.length;
      cacheStats.evictions++;
    }
  }

  function trackMediaFetch(key, response) {
    if (response.destroyed || inflight.has(key)) return;
    let resolve;
    const pending = new Promise((done) => { resolve = done; });
    const settle = () => {
      response.off("finish", settle);
      response.off("close", settle);
      inflight.delete(key);
      resolve(bodyCacheGet(key));
    };
    inflight.set(key, pending);
    response.once("finish", settle);
    response.once("close", settle);
    return settle;
  }

  function negativeCacheGet(key) {
    const entry = negativeCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.until) {
      negativeCache.delete(key);
      return null;
    }
    return entry;
  }

  function negativeCacheSet(key, status) {
    const ttl = NEGATIVE_TTL_MS[status];
    if (!ttl) return;
    negativeCache.delete(key);
    negativeCache.set(key, { status, until: Date.now() + ttl });
    while (negativeCache.size > NEGATIVE_MAX_ENTRIES) {
      negativeCache.delete(negativeCache.keys().next().value);
    }
  }

  // Trim expired entries and report cache activity every 10 minutes.
  const cacheTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of bodyCache) {
      if (now - entry.at > SEGMENT_CACHE_TTL_MS) {
        bodyCache.delete(key);
        bodyCacheBytes -= entry.body.length;
      }
    }
    for (const [key, entry] of negativeCache) {
      if (now > entry.until) negativeCache.delete(key);
    }
    const total =
      cacheStats.lookups + cacheStats.hits + cacheStats.negativeHits;
    if (total === cacheStatsLogged) return;
    cacheStatsLogged = total;
    console.log(
      `[movie-proxy] cache lookups=${cacheStats.lookups} hits=${cacheStats.hits} coalesced=${cacheStats.coalesced} negative=${cacheStats.negativeHits} stored=${cacheStats.stores} evicted=${cacheStats.evictions} storage=${(bodyCacheBytes / 1048576).toFixed(1)}MB/${Math.round(SEGMENT_CACHE_BYTES / 1048576)}MB entries=${bodyCache.size}`,
    );
  }, 10 * 60_000);
  cacheTimer.unref?.();
  server.addHook("onClose", async () => clearInterval(cacheTimer));

  if (relayHost) {
    // Root-level hook, so it also covers static files and the 404 handler.
    server.addHook("onRequest", async (req, reply) => {
      const path = req.url.split("?")[0];
      const onRelayHost = requestHostname(req) === relayHostname;
      if (
        onRelayHost
          ? !matchesRoute(path, RELAY_HOST_PATHS)
          : matchesRoute(path, RELAY_ROUTES)
      ) {
        return reply.code(404).type("text/plain").send("Not found");
      }
    });
  }

  // resolveTarget is overridable for tests only; requests can't bypass it.
  async function validateUrl(rawUrl, signal) {
    signal?.throwIfAborted();
    const resolved = await resolveTarget(unwrapProxyUrl(rawUrl));
    signal?.throwIfAborted();
    resolved.url.validatedAddresses = resolved.addresses;
    return resolved.url;
  }

  // Buffered, SSRF-checked GET used by /hls-resolve.
  function fetchValidated(target, { accept = "*/*", referer = null, signal } = {}) {
    return new Promise((resolve, reject) => {
      const attempt = (currentUrl, redirectsLeft) => {
        const transport = currentUrl.protocol === "https:" ? https : http;
        const dialAbort = new AbortController();
        const dialTimer = setTimeout(
          () => dialAbort.abort(new Error("Upstream connect timeout")),
          15000,
        );
        const headers = {
          "user-agent":
            "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/605.1.15",
          accept,
          "accept-language": "en-US,en;q=0.9",
          "accept-encoding": "identity",
        };
        if (referer) {
          headers.referer = referer;
          headers.origin = new URL(referer).origin;
        }
        const request = transport.request(
          currentUrl.href,
          {
            method: "GET",
            headers,
            lookup: pinnedLookup(currentUrl.validatedAddresses),
            signal: signal ? AbortSignal.any([signal, dialAbort.signal]) : dialAbort.signal,
          },
          (response) => {
            clearTimeout(dialTimer);
            response.on("error", () => {});
            const status = response.statusCode;
            if (status >= 300 && status < 400 && response.headers.location) {
              response.destroy();
              if (redirectsLeft <= 0)
                return reject(new Error("Too many redirects"));
              let nextUrl;
              try {
                nextUrl = new URL(response.headers.location, currentUrl.href);
              } catch {
                return reject(new Error("Bad redirect target"));
              }
              validateUrl(nextUrl.href, signal).then(
                (validated) => attempt(validated, redirectsLeft - 1),
                reject,
              );
              return;
            }
            const chunks = [];
            let size = 0;
            response.on("data", (chunk) => {
              size += chunk.length;
              if (size > MAX_TEXT_BYTES) {
                response.destroy();
                reject(new Error("Upstream text response exceeds 16 MB."));
              } else {
                chunks.push(chunk);
              }
            });
            response.on("end", () =>
              resolve({
                status,
                headers: response.headers,
                body: Buffer.concat(chunks),
                url: currentUrl,
              }),
            );
            response.on("error", reject);
          },
        );
        request.on("error", (err) => {
          clearTimeout(dialTimer);
          reject(err);
        });
        request.setTimeout(15000, () => {
          request.destroy(new Error("Upstream timeout"));
        });
        request.end();
      };
      attempt(target, MAX_REDIRECTS);
    });
  }
  server.register(async function (fastify) {
    fastify.addHook("onRequest", async (req, reply) => {
      if (
        req.method === "OPTIONS" ||
        ![PROXY_ROUTE, PROXY_ROUTE_V2, "/api.php", "/hls-resolve"].includes(
          req.routeOptions.url,
        )
      )
        return;
      try {
        relaySignals.set(req.raw, await enterRelay(req.raw, reply.raw, rawClientIp(req.raw)));
      } catch (error) {
        if (reply.raw.destroyed) return reply.hijack();
        if (error.code !== "WORK_BUSY") throw error;
        return reply.code(503)
          .header("Access-Control-Allow-Origin", "*")
          .header("Retry-After", "1")
          .header("Cache-Control", "no-store")
          .send("Movie relay is busy. Please retry shortly.");
      }
    });
    // Relay request bodies byte-for-byte, including form and multipart POSTs.
    fastify.removeAllContentTypeParsers();
    fastify.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: 8 * 1024 * 1024 },
      (_req, body, done) => done(null, body),
    );
    const handleMovieProxy = async (req, reply) => {
      const signal = relaySignals.get(req.raw);
      let rawTarget = req.query.url;
      if (!rawTarget || typeof rawTarget !== "string") {
        reply.code(400).send("Missing url query parameter");
        return;
      }

      // Relayed pages are only meant to run inside the movies player frame.
      // Refusing top-level navigations stops a crafted link from opening
      // third-party script as a full page. Browsers without Fetch Metadata
      // send no header and are let through.
      if (req.headers["sec-fetch-dest"] === "document") {
        reply
          .code(403)
          .type("text/plain")
          .send("The relay only works inside the movies player.");
        return;
      }

      rawTarget = unwrapProxyUrl(rawTarget);

      // Only the movies UI tags its outer watch-page navigation. Failed assets,
      // API calls and nested frames must not tear down a working player.
      const attemptId = req.method === "GET" &&
        (!req.headers["sec-fetch-dest"] || req.headers["sec-fetch-dest"] === "iframe") &&
        typeof req.query.attempt === "string" && /^[a-z0-9-]{1,80}$/.test(req.query.attempt)
        ? req.query.attempt : null;
      const proxyRoute = proxyRouteFor(req);
      function sendFrameError(status, noticeUrl) {
        const message = status === 451 ? "Unavailable for legal reasons (HTTP 451)." :
          `The provider page could not load (HTTP ${status}).`;
        // The untagged URL shows the provider's full original notice inside the
        // frame on demand. The movies UI switches sources on the posted event;
        // this page itself performs no retries.
        const notice = noticeUrl ? ` <a href="${proxyRoute}?url=${encodeURIComponent(noticeUrl)}">Read the provider’s notice</a>` : "";
        const event = { type: "aetheris-movie-page-error", aid: attemptId, status };
        return reply.code(status).header("Cache-Control", "no-store")
          .header("Content-Security-Policy", `default-src 'none'; script-src 'unsafe-inline'; frame-ancestors ${frameAncestors}`)
          .type("text/html; charset=utf-8").send(`<!doctype html><meta charset="utf-8"><title>${message}</title><p>${message}${notice}</p><script>parent.postMessage(${JSON.stringify(event)}, "*")</script>`);
      }

      if (isDecoyAdImage(rawTarget)) {
        reply.code(403).send("Blocked decoy media fragment");
        return;
      }
      if (isDisabledMediaHost(rawTarget)) {
        reply
          .code(502)
          .header("Access-Control-Allow-Origin", "*")
          .header("Cache-Control", "no-store")
          .type("text/plain")
          .send("Upstream media host disabled: placeholder segments.");
        return;
      }

      let proxyOrigin;
      try {
        proxyOrigin = requestOrigin(req);
      } catch {
        return reply.code(400).send("Invalid request host");
      }

      if (rawTarget === "about:blank") {
        reply
          .code(200)
          .type("text/html")
          .send("<!DOCTYPE html><html><body></body></html>");
        return;
      }

      let customReferer = null;
      if (req.query.referer) {
        try {
          if (typeof req.query.referer !== "string") throw new Error();
          const ref = new URL(unwrapProxyUrl(req.query.referer));
          if (
            !["http:", "https:"].includes(ref.protocol) ||
            ref.username ||
            ref.password
          )
            throw new Error();
          customReferer = ref.href;
        } catch {
          return reply.code(400).send("Invalid referer parameter");
        }
      }

      rawTarget = remapOwnSubdomain(
        rawTarget,
        requestHostname(req),
        customReferer,
      );

      const local = localAnswer(rawTarget, req.headers["sec-fetch-dest"]);
      if (local) {
        reply.header("Access-Control-Allow-Origin", "*");
        reply.code(local.status);
        if (local.type) reply.type(local.type);
        return reply.send(local.body);
      }

      // Repeated identical reads (player retry loops, seeks, several viewers
      // on one title) are answered from memory instead of the shared VPS
      // egress that some CDNs throttle. Only previously validated targets
      // populate the cache. Any upstream dial still needs fresh validation.
      const cacheKey = JSON.stringify([
        rawTarget,
        customReferer,
        normalizeAcceptEncoding(req.headers["accept-encoding"]),
        ...["accept", "accept-language", "user-agent", "sec-fetch-mode",
          "sec-fetch-site", "sec-fetch-dest"].map((name) => req.headers[name]),
      ]);
      const cacheableRead = req.method === "GET" && !attemptId && !req.headers.range &&
        !SIGNED_REQUEST_HEADERS.some((name) => req.headers[name] != null);
      let settleMediaFetch;
      if (cacheableRead) {
        cacheStats.lookups++;
        const cached = SEGMENT_CACHE_BYTES > 0 ? bodyCacheGet(cacheKey) : null;
        if (cached) {
          cacheStats.hits++;
          serveCachedBody(reply, cached, "hit");
          return;
        }
        const pending = inflight.get(cacheKey);
        if (pending) {
          const entry = await pending.catch(() => null);
          if (entry) {
            cacheStats.coalesced++;
            serveCachedBody(reply, entry, "coalesced");
            return;
          }
        }
        // The shared fetch may have just populated the negative cache. Check
        // after it settles so all waiters don't re-download an expired segment.
        const negative = negativeCacheGet(cacheKey);
        if (negative) {
          cacheStats.negativeHits++;
          return reply
            .code(negative.status)
            .type("text/plain")
            .header("Cache-Control", "no-store")
            .send("Upstream declined this URL (cached).");
        }
      }

      if (reply.raw.destroyed) return;
      let currentUrl;
      try {
        if (cacheableRead && SEGMENT_CACHE_BYTES > 0) {
          const target = new URL(rawTarget);
          if (MEDIA_EXT_RE.test(target.pathname) ||
              (target.pathname === "/proxy" && target.searchParams.has("data")))
            settleMediaFetch = trackMediaFetch(cacheKey, reply.raw);
        }
        currentUrl = await validateUrl(rawTarget, signal);
      } catch (err) {
        reply.code(403).send(`SSRF validation failed: ${err.message}`);
        return;
      }

      if (BLOCKED_DOMAINS.has(currentUrl.hostname.toLowerCase())) {
        reply.code(403).send("Blocked domain");
        return;
      }

      if (req.method === "GET" && isCachedVersionFile(currentUrl)) {
        const cached = versionCache.get(currentUrl.host);
        if (cached && Date.now() - cached.at < VERSION_CACHE_MS) {
          return reply
            .header("Access-Control-Allow-Origin", "*")
            .header("Cache-Control", "no-store")
            .type("application/json")
            .send(cached.body);
        }
      }

      let redirectCount = 0;
      let upstreamRetries = 0;
      let workerRetries = 0;
      let rangeRetried = false;
      let upstreamRes = null;
      let method = req.method;
      let body = Buffer.isBuffer(req.body) ? req.body : null;

      while (redirectCount <= MAX_REDIRECTS) {
        if (BLOCKED_DOMAINS.has(currentUrl.hostname.toLowerCase()))
          return reply.code(403).send("Blocked domain");
        const refUrl = customReferer || currentUrl.href;
        const refOrigin = new URL(refUrl).origin;

        const reqHeaders = {
          "user-agent":
            req.headers["user-agent"] ||
            "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/605.1.15",
          accept:
            req.headers.accept ||
            "application/json, text/html, application/xhtml+xml, application/xml;q=0.9, */*;q=0.8",
          "accept-language": req.headers["accept-language"] || "en-US,en;q=0.9",
          "accept-encoding": normalizeAcceptEncoding(
            req.headers["accept-encoding"],
          ),
          referer: refUrl,
          origin: refOrigin,
          "sec-fetch-mode": req.headers["sec-fetch-mode"] || "cors",
          "sec-fetch-site": req.headers["sec-fetch-site"] || "same-origin",
          "sec-fetch-dest": req.headers["sec-fetch-dest"] || "empty",
        };

        // WebKit probes HLS playlists with Range: bytes=0-1445; playlists must
        // be fetched whole or the rewritten manifest is truncated/502'd.
        const sentRange =
          Boolean(req.headers.range) &&
          !rangeRetried &&
          !looksLikePlaylistPath(currentUrl.pathname);
        if (sentRange) {
          reqHeaders.range = req.headers.range;
        }
        // Flixer's sources endpoint 403s without its WASM-signed headers.
        for (const h of SIGNED_REQUEST_HEADERS) {
          if (req.headers[h] != null) reqHeaders[h] = req.headers[h];
        }
        if (body && method !== "GET" && method !== "HEAD") {
          reqHeaders["content-type"] =
            req.headers["content-type"] || "application/octet-stream";
          reqHeaders["content-length"] = body.length;
        }
        if (workerRetries > 0) reqHeaders.connection = "close";

        const transport = currentUrl.protocol === "https:" ? https : http;

        try {
          upstreamRes = await new Promise((resolve, reject) => {
            // This timer only covers connect + headers; the idle timeout
            // below guards the body, so slow downloads aren't cut off.
            const dialAbort = new AbortController();
            const dialTimer = setTimeout(
              () => dialAbort.abort(new Error("Upstream connect timeout")),
              30000,
            );
            const request = transport.request(
              currentUrl.href,
              {
                method,
                headers: reqHeaders,
                lookup: pinnedLookup(currentUrl.validatedAddresses),
                signal: AbortSignal.any([signal, dialAbort.signal]),
              },
              (response) => {
                clearTimeout(dialTimer);
                // Until a consumer attaches (or for dropped redirect bodies).
                response.on("error", () => {});
                resolve(response);
              },
            );
            request.on("error", (err) => {
              clearTimeout(dialTimer);
              reject(err);
            });
            request.setTimeout(15000, () => {
              request.destroy(new Error("Upstream timeout"));
            });
            request.end(
              body && method !== "GET" && method !== "HEAD" ? body : undefined,
            );
          });
        } catch (err) {
          // Retry only safe reads that failed before response headers. Never
          // replay POSTs or retry after streaming any media bytes to a viewer.
          const transient =
            ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(err.code) ||
            /Upstream (?:connect )?timeout/.test(err.message);
          if (
            !signal.aborted &&
            transient &&
            (method === "GET" || method === "HEAD") &&
            upstreamRetries < MAX_UPSTREAM_RETRIES
          ) {
            upstreamRetries++;
            await new Promise((resolve) => setTimeout(resolve, 250));
            if (!signal.aborted) continue;
          }
          if (signal.aborted) {
            // Client went away; nothing to answer.
            reply.raw.destroy();
            return;
          }
          console.warn(
            `[movie-proxy] upstream error ${currentUrl.host}: ${err.code || "unknown"}`,
          );
          if (attemptId) return sendFrameError(502);
          reply.header("Cache-Control", "no-store");
          reply.code(502).send(`Upstream request error: ${err.message}`);
          return;
        }

        const status = upstreamRes.statusCode;
        const responseType = String(
          upstreamRes.headers["content-type"] || "",
        ).toLowerCase();
        if (
          status === 206 &&
          sentRange &&
          !rangeRetried &&
          (responseType.includes("mpegurl") || responseType.includes("m3u8"))
        ) {
          rangeRetried = true;
          upstreamRes.destroy();
          continue;
        }
        if (
          status === 500 &&
          (method === "GET" || method === "HEAD") &&
          workerRetries < MAX_WORKER_RETRIES
        ) {
          workerRetries++;
          upstreamRes.destroy();
          await new Promise((resolve) => setTimeout(resolve, 200));
          if (signal.aborted) {
            reply.raw.destroy();
            return;
          }
          continue;
        }
        if (
          [429, 502, 503, 504].includes(status) &&
          (method === "GET" || method === "HEAD") &&
          upstreamRetries < MAX_UPSTREAM_RETRIES
        ) {
          upstreamRetries++;
          const delay = throttleDelayMs(upstreamRes.headers["retry-after"]);
          upstreamRes.destroy();
          await new Promise((resolve) => setTimeout(resolve, delay));
          if (signal.aborted) {
            reply.raw.destroy();
            return;
          }
          continue;
        }
        if (status >= 300 && status < 400 && upstreamRes.headers.location) {
          redirectCount++;
          upstreamRes.destroy();
          try {
            const nextUrl = new URL(
              upstreamRes.headers.location,
              currentUrl.href,
            );
            if (isDecoyAdImage(nextUrl))
              throw new Error("Blocked decoy media fragment");
            if (isDisabledMediaHost(nextUrl))
              throw new Error("Disabled upstream media host");
            currentUrl = await validateUrl(nextUrl.href, signal);
            if (
              status === 303 ||
              ((status === 301 || status === 302) && method === "POST")
            ) {
              method = "GET";
              body = null;
            }
            continue;
          } catch (err) {
            reply
              .code(403)
              .send(`Redirect target validation failed: ${err.message}`);
            return;
          }
        }

        break;
      }

      if (redirectCount > MAX_REDIRECTS) {
        if (attemptId) return sendFrameError(508);
        reply.code(508).send("Too many redirects");
        return;
      }

      const status = upstreamRes.statusCode;
      if (attemptId && ([404, 410, 451].includes(status) || status >= 500)) {
        upstreamRes.destroy();
        return sendFrameError(status, status === 451 ? currentUrl.href : null);
      }
      reply.code(status);

      const filterHeaders = [
        "x-frame-options",
        "content-security-policy",
        "content-security-policy-report-only",
        "feature-policy",
        "permissions-policy",
        "cross-origin-embedder-policy",
        "cross-origin-opener-policy",
        "cross-origin-resource-policy",
        "transfer-encoding",
        "content-encoding",
        "content-disposition",
        "connection",
        "keep-alive",
        "set-cookie",
        "clear-site-data",
        "service-worker-allowed",
        "refresh",
        "strict-transport-security",
        "etag",
        "content-md5",
        // Relayed text embeds per-visit tokens; it must never be cached.
        "last-modified",
        "expires",
      ];

      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (!filterHeaders.includes(k.toLowerCase())) {
          reply.header(k, v);
        }
      }

      reply.header("Access-Control-Allow-Origin", "*");
      reply.header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
      reply.header("Access-Control-Allow-Headers", "*");

      const cleanPath = currentUrl.pathname.toLowerCase();
      let forcedMime = null;
      if (cleanPath.endsWith(".css")) forcedMime = "text/css; charset=utf-8";
      else if (cleanPath.endsWith(".js") || cleanPath.endsWith(".mjs"))
        forcedMime = "application/javascript; charset=utf-8";
      else if (cleanPath.endsWith(".woff2")) forcedMime = "font/woff2";
      else if (cleanPath.endsWith(".woff")) forcedMime = "font/woff";
      else if (cleanPath.endsWith(".ttf")) forcedMime = "font/ttf";
      else if (cleanPath.endsWith(".svg")) forcedMime = "image/svg+xml";

      if (forcedMime) {
        reply.type(forcedMime);
        reply.raw.setHeader("Content-Type", forcedMime);
      }

      const contentType = (
        reply.getHeader("content-type") ||
        upstreamRes.headers["content-type"] ||
        ""
      )
        .toString()
        .toLowerCase();
      const isM3u8 =
        contentType.includes("mpegurl") ||
        contentType.includes("m3u8") ||
        cleanPath.endsWith(".m3u8");
      const isHtml =
        contentType.includes("text/html") ||
        contentType.includes("application/xhtml+xml");
      const isJson =
        contentType.includes("application/json") ||
        contentType.includes("text/json");
      const isJs =
        contentType.includes("javascript") ||
        cleanPath.endsWith(".js") ||
        cleanPath.endsWith(".mjs");
      const isCss =
        contentType.includes("text/css") || cleanPath.endsWith(".css");
      // Embeds often label m3u8/JSON as text/plain, so sniff those.
      const isPlain =
        contentType.startsWith("text/plain") &&
        !cleanPath.match(
          /\.(png|jpe?g|gif|webp|avif|ico|mp4|webm|mp3|m4a|ts|aac)$/,
        );

      // Signed URLs can carry credentials in both the path and query.
      if (upstreamRes.statusCode >= 400) {
        console.log(
          `[movie-proxy] ${req.method} ${upstreamRes.statusCode} ${currentUrl.host}`,
        );
      }

      // Deterministic failures on this exact URL are answered locally for a
      // short while; player retry loops otherwise hammer the upstream while
      // the log fills with the same 4xx. 403 HTML (Cloudflare challenges)
      // stays live because those clear on their own.
      if (
        cacheableRead &&
        NEGATIVE_TTL_MS[upstreamRes.statusCode] &&
        !(upstreamRes.statusCode === 403 && isHtml)
      ) {
        negativeCacheSet(cacheKey, upstreamRes.statusCode);
      }

      if (isM3u8) {
        reply.removeHeader("accept-ranges");
        reply.removeHeader("content-range");
      }

      // Some stream proxies return a COMPLETE HLS manifest with status 206,
      // even without a Range request. It still needs URL rewriting: native HLS
      // otherwise resolves its relative media/key URLs against /movie-proxy.
      // A genuinely partial manifest cannot be rewritten safely.
      if (req.method !== "HEAD" && isM3u8 && upstreamRes.statusCode === 206) {
        const range = upstreamRes.headers["content-range"];
        const match = /^bytes 0-(\d+)\/(\d+)$/.exec(String(range || ""));
        const complete =
          !range || (match && Number(match[1]) + 1 === Number(match[2]));
        if (!complete) {
          upstreamRes.destroy();
          for (const name of [
            "content-length",
            "content-range",
            "content-encoding",
          ])
            reply.removeHeader(name);
          return reply
            .code(502)
            .type("text/plain")
            .send("Provider returned an incomplete HLS playlist.");
        }
        reply.code(200);
        reply.removeHeader("content-range");
        reply.removeHeader("accept-ranges");
      }

      const declaredLength = Number(upstreamRes.headers["content-length"]);
      const decodeBody = Boolean(
        upstreamRes.headers["content-encoding"] &&
          encodingsToUndo(upstreamRes.headers["content-encoding"]).some(
            (enc) => enc !== "identity",
          ),
      );
      // reply.header() is ignored after hijack(), so cache hits and streams
      // write headers raw. The body is decoded below before anything is sent.
      const passthroughHeaders = (dropLength = false) => {
        const passthrough = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          const lk = k.toLowerCase();
          if (
            lk === "transfer-encoding" ||
            lk === "connection" ||
            lk === "keep-alive"
          )
            continue;
          if (filterHeaders.includes(lk)) continue;
          if (isM3u8 && (lk === "accept-ranges" || lk === "content-range"))
            continue;
          if (dropLength && lk === "content-length") continue;
          passthrough[k] = v;
        }
        if (forcedMime) passthrough["content-type"] = forcedMime;
        // Pull-zone CDNs (Bunny mirrors) cache by path: never let upstream
        // segment cache headers pin one dynamic /movie-proxy response there.
        passthrough["cache-control"] = "no-store";
        delete passthrough["age"];
        passthrough["access-control-allow-origin"] = "*";
        passthrough["access-control-allow-methods"] =
          "GET, HEAD, POST, OPTIONS";
        passthrough["access-control-allow-headers"] = "*";
        return passthrough;
      };

      if (req.method === "HEAD") {
        const passthrough = passthroughHeaders(decodeBody);
        reply.raw.on("error", () => {});
        reply.hijack();
        reply.raw.writeHead(reply.statusCode, passthrough);
        reply.raw.end();
        upstreamRes.destroy();
        return;
      }

      let decoded = upstreamRes;
      if (decodeBody) {
        try {
          decoded = createDecodedStream(upstreamRes);
        } catch (error) {
          upstreamRes.destroy();
          reply.removeHeader("content-length");
          reply.removeHeader("content-encoding");
          return reply
            .code(502)
            .type("text/plain")
            .send("Could not decode the provider response: " + error.message);
        }
      }

      let firstChunk;
      try {
        firstChunk = await peekFirstChunk(decoded);
      } catch (error) {
        upstreamRes.destroy();
        decoded.destroy?.();
        if (signal.aborted) {
          reply.raw.destroy();
          return;
        }
        reply.removeHeader("content-length");
        reply.removeHeader("content-encoding");
        return reply
          .code(502)
          .type("text/plain")
          .send("Could not decode the provider response: " + error.message);
      }

      const headBytes = firstChunk
        ? firstChunk.subarray(0, 512)
        : Buffer.alloc(0);
      const fakePngPrefix =
        firstChunk && upstreamRes.statusCode === 200 && !req.headers.range
          ? fakePngPrefixLength(firstChunk)
          : 0;
      const isTs = isTransportStreamHead(
        fakePngPrefix
          ? firstChunk.subarray(fakePngPrefix, fakePngPrefix + 512)
          : headBytes,
      );
      const mediaTypeHint =
        MEDIA_EXT_RE.test(cleanPath) ||
        contentType.startsWith("video/") ||
        contentType.startsWith("audio/") ||
        contentType.startsWith("image/") ||
        contentType.includes("octet-stream") ||
        contentType.startsWith("font/");
      const binary =
        mediaTypeHint || isTs || fakePngPrefix > 0 || headBytes.includes(0x00);

      if (binary) {
        let first = firstChunk;
        let strippedPrefix = false;
        if (fakePngPrefix && first) {
          first = first.subarray(fakePngPrefix);
          strippedPrefix = true;
        }
        const passthrough = passthroughHeaders(decodeBody || strippedPrefix);
        if (isTs) {
          // Doomsday labels TS segments with random MIME types and 360p pages
          // arrive as text/html. A neutral binary type keeps browsers and
          // native HLS from trying to parse the segment as text.
          passthrough["content-type"] = "application/octet-stream";
        } else if (
          !forcedMime &&
          (contentType.startsWith("text/") ||
            contentType.includes("json") ||
            contentType.includes("javascript") ||
            contentType.includes("html") ||
            contentType.includes("mpegurl"))
        ) {
          passthrough["content-type"] = "application/octet-stream";
        }
        delete passthrough["content-encoding"];

        const isSegmentLike =
          MEDIA_EXT_RE.test(cleanPath) ||
          /\/seg\//i.test(cleanPath) ||
          isTs ||
          contentType.startsWith("video/") ||
          contentType.startsWith("audio/") ||
          contentType.includes("octet-stream");
        const captureMedia =
          cacheableRead &&
          SEGMENT_CACHE_BYTES > 0 &&
          upstreamRes.statusCode === 200 &&
          isSegmentLike &&
          !(
            Number.isFinite(declaredLength) &&
            declaredLength > SEGMENT_MAX_ENTRY_BYTES
          );
        let captureChunks = captureMedia ? [] : null;
        let captureSize = 0;
        let captureSettled = false;
        const settleCapture = () => {
          if (captureSettled) return;
          captureSettled = true;
          settleMediaFetch?.();
        };
        if (captureMedia) {
          settleMediaFetch ??= trackMediaFetch(cacheKey, reply.raw);
        } else {
          settleCapture();
        }

        const waitDrain = () => {
          if (reply.raw.destroyed) return Promise.resolve();
          return new Promise((resolve) => {
            const done = () => {
              reply.raw.off("drain", done);
              reply.raw.off("close", done);
              resolve();
            };
            reply.raw.on("drain", done);
            reply.raw.on("close", done);
          });
        };
        const writeChunk = async (chunk) => {
          if (!chunk || !chunk.length || reply.raw.destroyed) return;
          if (captureChunks) {
            captureSize += chunk.length;
            if (captureSize > SEGMENT_MAX_ENTRY_BYTES) {
              captureChunks = null;
              settleCapture();
            } else {
              captureChunks.push(chunk);
            }
          }
          if (!reply.raw.write(chunk)) await waitDrain();
        };

        reply.raw.on("error", () => {});
        reply.hijack();
        reply.raw.writeHead(reply.statusCode, passthrough);
        try {
          if (first) await writeChunk(first);
          if (first && !reply.raw.destroyed) {
            for await (const chunk of decoded) {
              if (reply.raw.destroyed) break;
              await writeChunk(chunk);
            }
          }
          if (captureChunks && upstreamRes.complete) {
            const body = Buffer.concat(captureChunks, captureSize);
            bodyCacheSet(cacheKey, {
              status: 200,
              headers: {
                ...passthrough,
                "content-length": body.length,
              },
              body,
            });
          }
          settleCapture();
          if (!reply.raw.destroyed) reply.raw.end();
        } catch (error) {
          settleCapture();
          if (!reply.raw.destroyed) reply.raw.destroy();
          if (!signal.aborted)
            console.warn("[movie-proxy] stream closed:", error.message);
        } finally {
          if (!upstreamRes.destroyed && !upstreamRes.complete)
            upstreamRes.destroy();
        }
        return;
      }

      const chunks = [];
      let decodedSize = 0;
      let decompressed;
      try {
        const maxTextBytes =
          isHtml || isCss
            ? MAX_DOC_BYTES
            : isJs
              ? MAX_SCRIPT_BYTES
              : MAX_TEXT_BYTES;
        if (firstChunk) {
          decodedSize += firstChunk.length;
          if (decodedSize > maxTextBytes)
            throw new Error(
              `Upstream text response exceeds ${Math.round(maxTextBytes / 1024 / 1024)} MB.`,
            );
          chunks.push(firstChunk);
          for await (const chunk of decoded) {
            decodedSize += chunk.length;
            if (decodedSize > maxTextBytes)
              throw new Error(
                `Upstream text response exceeds ${Math.round(maxTextBytes / 1024 / 1024)} MB.`,
              );
            chunks.push(chunk);
          }
        }
        decompressed = Buffer.concat(chunks, decodedSize);
      } catch (error) {
        upstreamRes.destroy();
        decoded.destroy?.();
        if (signal.aborted) {
          reply.raw.destroy();
          return;
        }
        reply.removeHeader("content-length");
        reply.removeHeader("content-encoding");
        return reply
          .code(502)
          .type("text/plain")
          .send("Could not decode the provider response: " + error.message);
      }
      reply.removeHeader("content-length");

      // Some hosts label video segments text/html; decoding them as UTF-8
      // would corrupt them. NUL bytes mean binary.
      if (decompressed.slice(0, 512).includes(0x00)) {
        // Segments that come through the text path (extension-less
        // /proxy?data= hosts) are just as cacheable as .ts URLs.
        if (
          cacheableRead &&
          upstreamRes.statusCode === 200 &&
          SEGMENT_CACHE_BYTES > 0 &&
          decompressed.length <= SEGMENT_MAX_ENTRY_BYTES
        ) {
          bodyCacheSet(cacheKey, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": decompressed.length,
              "access-control-allow-origin": "*",
              "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
              "access-control-allow-headers": "*",
            },
            body: decompressed,
          });
        }
        return reply.type("application/octet-stream").send(decompressed);
      }

      reply.header(
        "Cache-Control",
        "no-store, no-cache, must-revalidate, max-age=0",
      );
      reply.header("Pragma", "no-cache");

      const rawBody = decompressed.toString("utf-8");

      const trimmedStart = rawBody.trimStart();
      const sniffM3u8 = isPlain && /^#EXTM3U|^#EXT-X-/.test(trimmedStart);
      const sniffJson =
        isPlain &&
        (trimmedStart.startsWith("{") || trimmedStart.startsWith("["));

      if (isHtml && isRealHtml(rawBody)) {
        const rewritten = rewriteHtml(
          rawBody,
          currentUrl,
          proxyOrigin,
          proxyRoute,
        );
        reply.type("text/html; charset=utf-8");
        reply.raw.setHeader("Content-Type", "text/html; charset=utf-8");
        // CSP backs up the URL hooks for anything they miss.
        reply.header("Content-Security-Policy", relayCsp);
        reply.header("content-length", Buffer.byteLength(rewritten));
        reply.send(rewritten);
      } else if (isHtml) {
        // Not recognisable HTML; serve unmodified rather than as a download.
        reply.type("text/html; charset=utf-8");
        reply.raw.setHeader("Content-Type", "text/html; charset=utf-8");
        reply.header("Content-Security-Policy", relayCsp);
        reply.header("content-length", Buffer.byteLength(rawBody));
        reply.send(rawBody);
      } else if (isM3u8 || sniffM3u8) {
        const rewritten = rewriteM3u8(
          rawBody,
          currentUrl,
          customReferer,
          proxyRoute,
        );
        reply.type("application/vnd.apple.mpegurl");
        reply.raw.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        reply.header("content-length", Buffer.byteLength(rewritten));
        reply.send(rewritten);
      } else if (isJson || sniffJson) {
        const rewritten = rewriteJson(rawBody, currentUrl, proxyRoute);
        if (
          upstreamRes.statusCode === 200 &&
          req.method === "GET" &&
          isCachedVersionFile(currentUrl)
        ) {
          versionCache.set(currentUrl.host, {
            at: Date.now(),
            body: rewritten,
          });
        }
        reply.type("application/json");
        reply.raw.setHeader("Content-Type", "application/json");
        reply.header("content-length", Buffer.byteLength(rewritten));
        reply.send(rewritten);
      } else if (isCss) {
        const rewritten = rewriteCss(rawBody, currentUrl, proxyRoute);
        reply.type("text/css; charset=utf-8");
        reply.raw.setHeader("Content-Type", "text/css; charset=utf-8");
        reply.header("content-length", Buffer.byteLength(rewritten));
        reply.send(rewritten);
      } else if (isJs) {
        const rewritten = rewriteJsImports(rawBody, currentUrl, proxyRoute);
        reply.type("application/javascript; charset=utf-8");
        reply.raw.setHeader(
          "Content-Type",
          "application/javascript; charset=utf-8",
        );
        reply.header("content-length", Buffer.byteLength(rewritten));
        reply.send(rewritten);
      } else {
        // Keep text/plain as text: some players pick response.json()/text()/
        // blob() from this header. Vidy's encrypted sources come back as
        // text/plain; serving them as octet-stream made its client read a Blob
        // and the decrypt step rejected every source.
        const passthroughType = contentType.startsWith("text/")
          ? contentType
          : "application/octet-stream";
        reply.type(passthroughType);
        reply.raw.setHeader("Content-Type", passthroughType);
        reply.send(decompressed);
      }
    };

    for (const route of [PROXY_ROUTE, PROXY_ROUTE_V2]) {
      fastify.route({
        method: ["GET", "HEAD", "POST"],
        url: route,
        handler: handleMovieProxy,
      });
      fastify.options(route, (_req, reply) =>
        reply
          .header("Access-Control-Allow-Origin", "*")
          .header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
          .header("Access-Control-Allow-Headers", "Content-Type, Range, Accept")
          .code(204)
          .send(),
      );
    }

    // Videm fetches subtitles from a worker, outside the client hooks, so
    // `/api.php?a=sub&ref=...` lands here. Only subtitle requests are served.
    fastify.get("/api.php", async (req, reply) => {
      if (
        req.query.a !== "sub" ||
        typeof req.query.ref !== "string" ||
        !req.query.ref
      ) {
        return reply.code(404).send("Not found");
      }

      let subtitleUrl;
      try {
        // The ref starts with base64url JSON holding the VTT URL. Videm's API
        // rejects server-side calls, but the CDN URL itself is fetchable.
        const encodedPayload = req.query.ref.split(".", 1)[0];
        const payload = JSON.parse(
          Buffer.from(encodedPayload, "base64url").toString("utf8"),
        );
        if (!payload || typeof payload.u !== "string")
          throw new Error("Missing subtitle URL");
        subtitleUrl = payload.u;
      } catch {
        return reply.code(400).send("Invalid subtitle reference");
      }

      req.query = {
        url: subtitleUrl,
        referer: "https://videm.xyz/",
      };
      return handleMovieProxy(req, reply);
    });

    // For hls-player.html: resolve a TMDB id to a playlist via the hls.lol
    // (?via=hls) or P-Stream lul (?via=lul) API and serve it rewritten
    // through /movie-proxy. Params are strictly validated, so they can't
    // steer the API URL.
    fastify.get("/hls-resolve", async (req, reply) => {
      const signal = relaySignals.get(req.raw);
      const type = req.query.type;
      const id = req.query.id;
      const via = req.query.via || "hls";
      if (
        (type !== "movie" && type !== "tv") ||
        typeof id !== "string" ||
        !/^\d{1,10}$/.test(id) ||
        (via !== "hls" && via !== "lul")
      ) {
        return reply.code(400).send("Invalid type, id or via parameter");
      }
      let apiPath;
      let pickUrl;
      if (via === "lul") {
        apiPath = type === "movie" ? `/movie/${id}` : `/tv/${id}`;
        pickUrl = (payload) =>
          payload && typeof payload.stream === "string" ? payload.stream : null;
      } else {
        apiPath = `/content/${type}/${id}`;
        pickUrl = (payload) =>
          payload && payload.found === true && typeof payload.url === "string"
            ? payload.url
            : null;
      }
      if (type === "tv") {
        const s = Number(req.query.s);
        const e = Number(req.query.e);
        if (
          !Number.isInteger(s) ||
          !Number.isInteger(e) ||
          s < 0 ||
          e < 1 ||
          s > 100 ||
          e > 1000
        ) {
          return reply.code(400).send("Invalid season or episode parameter");
        }
        apiPath += `/${s}/${e}`;
      }
      const apiBase = via === "lul" ? lulApiBase : hlsApiBase;
      // lul 403s without a referer.
      const apiReferer = via === "lul" ? "https://aether.ist/" : null;
      let apiUrl;
      try {
        apiUrl = await validateUrl(`${apiBase}${apiPath}`, signal);
      } catch (err) {
        return reply.code(403).send(`SSRF validation failed: ${err.message}`);
      }
      let playlistHref;
      try {
        const apiRes = await fetchValidated(apiUrl, {
          accept: "application/json",
          referer: apiReferer,
          signal,
        });
        if (apiRes.status !== 200)
          throw new Error(`API answered ${apiRes.status}`);
        const playlistUrl = pickUrl(JSON.parse(apiRes.body.toString("utf-8")));
        if (!playlistUrl)
          return reply.code(404).send("No stream found for this title");
        playlistHref = playlistUrl;
      } catch (err) {
        return reply.code(502).send(`Stream lookup failed: ${err.message}`);
      }
      let playlistUrl;
      try {
        playlistUrl = await validateUrl(playlistHref, signal);
      } catch (err) {
        return reply.code(403).send(`SSRF validation failed: ${err.message}`);
      }
      try {
        // Throttled clients get a bounce page instead of a playlist; retry
        // once after a short pause.
        let playlistText = null;
        let finalUrl = null;
        for (let attempt = 0; attempt < 2 && !playlistText; attempt++) {
          if (attempt > 0)
            await new Promise((resolve) => setTimeout(resolve, 2000));
          const playlistRes = await fetchValidated(playlistUrl, {
            referer: TOTALLYACDN_REFERER,
            signal,
          });
          if (playlistRes.status !== 200)
            throw new Error(`Playlist answered ${playlistRes.status}`);
          const body = playlistRes.body.toString("utf-8");
          if (body.trimStart().startsWith("#EXTM3U")) {
            playlistText = body;
            finalUrl = playlistRes.url;
          }
        }
        if (!playlistText) throw new Error("Playlist is not an m3u8 document");
        // Rewrite against the post-redirect URL (the signed master).
        const rewritten = rewriteM3u8(
          playlistText,
          finalUrl || playlistUrl,
          undefined,
          proxyRouteFor(req),
        );
        console.log(
          `[movie-proxy] hls-resolve ${type} ${id} -> ${playlistUrl.host}${playlistUrl.pathname.slice(0, 32)}`,
        );
        reply.header(
          "Cache-Control",
          "no-store, no-cache, must-revalidate, max-age=0",
        );
        reply.header("Pragma", "no-cache");
        reply.type("application/vnd.apple.mpegurl");
        reply.send(rewritten);
      } catch (err) {
        return reply.code(502).send(`Playlist fetch failed: ${err.message}`);
      }
    });

    // Tells the movies page where the relay lives. An empty origin means
    // same-origin URLs.
    fastify.get("/movie-relay-config.js", (req, reply) => {
      let origin = "";
      if (relayHost) {
        let proto = "https";
        try {
          proto = new URL(requestOrigin(req)).protocol.slice(0, -1);
        } catch {
          /* malformed Host header; keep https */
        }
        origin = `${proto}://${relayHost}`;
      }
      const route = proxyRouteFor(req);
      reply
        .header(
          "Cache-Control",
          route === PROXY_ROUTE_V2 ? "no-store" : "no-cache",
        )
        .type("application/javascript; charset=utf-8")
        .send(
          `window.MOVIE_RELAY_ORIGIN = ${JSON.stringify(origin)};\n` +
            (route === PROXY_ROUTE_V2
              ? `window.MOVIE_RELAY_ROUTE = ${JSON.stringify(route)};\n`
              : ""),
        );
    });

    // Diagnostic beacon from the relay client and movies UI.
    fastify.get("/movie-ping", (req, reply) => {
      const q = req.query;
      const clean = (v, max = 120) =>
        String(v ?? "?")
          // eslint-disable-next-line no-control-regex -- stripping control characters is the entire point
          .replace(/[\r\n\t\x00-\x1f]+/g, " ")
          .slice(0, max);
      // Preserve playback diagnostics without logging titles or sample URLs.
      if (q.ui) {
        const label = (v) => String(v ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
        console.log(`[movie-ping] UI ev=${label(q.ev)} src=${label(q.src)} provider=${label(q.provider)}`);
      }
      if (q.ui && onUiEvent) {
        try {
          onUiEvent({
            ev: clean(q.ev, 40),
            name: q.name ? clean(q.name, 60) : "",
            src: clean(q.src, 8),
            provider: q.provider ? clean(q.provider, 30) : "",
            aid: q.aid ? clean(q.aid, 80) : "",
            season: q.season ? clean(q.season, 5) : "",
            episode: q.episode ? clean(q.episode, 5) : "",
            kind: clean(q.kind, 10),
            id: clean(q.id, 20),
            ip: rawClientIp(req.raw),
          });
        } catch (err) {
          console.error("[movie-ping] report hook failed:", err);
        }
      }
      reply.code(204).send();
    });
  });
}

export {
  rewriteM3u8,
  rewriteHtml,
  rewriteCss,
  rewriteJsImports,
  decompressBuffer,
  unwrapProxyUrl,
  localAnswer,
  remapOwnSubdomain,
};
