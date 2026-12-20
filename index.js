import "./lib/load-env.js";
import { createServer } from "node:http";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  readlinkSync,
  renameSync,
} from "node:fs";
import { writeFile, rename } from "node:fs/promises";
import { join, dirname } from "node:path";
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { hostname } from "node:os";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { WebSocket, WebSocketServer } from "ws";
import { createwispengine } from "./lib/wisp-engine.js";
import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { lcRelayUpgrade } from "./lc-relay.js";
import { createEosRelay } from "./eos-relay.js";
import { registerMovieRelay } from "./movie-relay.js";
import {
  handleTikTokRequest,
  upgradeTikTok,
} from "./lib/tiktok-gateway.js";
import { createmoviereport } from "./lib/movie-report.js";
import { createRateLimiter } from "./lib/rate-limit.js";
import { registerImageProxy } from "./lib/image-proxy.js";
import { registerGameCatalogs } from "./lib/game-catalogs.js";
import { prepareJson, sendJson } from "./lib/cached-response.js";
import { createTmdbClient } from "./lib/tmdb-client.js";
import { registerGameAssets } from "./lib/game-assets.js";
import { rewriteAssetUrls } from "./lib/asset-urls.js";
import { uniqueOnlineCount } from "./lib/online.js";
import { createPresence } from "./lib/presence.js";
import { messagesAfter, countUnread, latestUnread } from "./lib/chat-history.js";
import { createJsonStore } from "./lib/json-store.js";
import { lockDatabase } from "./lib/database-lock.js";
import {
  createGroupStore,
  cleanGroupName,
  GROUP_ID,
  GROUP_MAX_MEMBERS,
  GROUP_MAX_PER_USER,
  GROUP_MSG_MAX,
} from "./lib/groups.js";
import {
  countryFromCode,
  createGeoResolver,
  formattopcountries,
  normalizeip,
  topcountries,
} from "./lib/geo.js";
import { websocketOriginAllowed } from "./lib/ws-origin.js";
import { bunnyDelivery, publicHost } from "./lib/site-hosts.js";
import { createBunnyForwarder, rawClientIp } from "./lib/client-ip.js";

const _require = createRequire(import.meta.url);
const epoxypath = dirname(_require.resolve("@mercuryworkshop/epoxy-transport"));
// libcurl-transport and scramjet-controller don't export a path helper, so
// serve the directory their entry point resolves to.
const libcurlPath = dirname(
  _require.resolve("@mercuryworkshop/libcurl-transport"),
);
const scramjetControllerPath = dirname(
  _require.resolve("@mercuryworkshop/scramjet-controller"),
);
const scryptAsync = promisify(scrypt);

const publicpath = fileURLToPath(new URL("./public/", import.meta.url));

// --- password hashing ---

const KEYLEN = 64;
const SCRYPT_OPTS = { N: 2 ** 15, maxmem: 64 * 1024 * 1024 };

async function hashpw(pw) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scryptAsync(pw, salt, KEYLEN, SCRYPT_OPTS);
  return `scrypt:${salt}:${derived.toString("hex")}`;
}

async function verifypw(pw, stored) {
  if (
    typeof pw !== "string" ||
    typeof stored !== "string" ||
    !/^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/.test(stored)
  )
    return false;
  const [, salt, hash] = stored.split(":");
  const expected = Buffer.from(hash, "hex");
  const actual = await scryptAsync(pw, salt, expected.length, SCRYPT_OPTS);
  return timingSafeEqual(expected, actual);
}

// Logins for unknown usernames verify against this so they take as long as a
// wrong password; otherwise response timing reveals which usernames exist.
const DUMMY_HASH = await hashpw("aetheris-login-timing-equalizer");

// --- helpers ---

// Trust Cloudflare/forwarded headers only from local Caddy (see lib/client-ip.js).
function getclientip(req) {
  return rawClientIp(req.raw);
}

function isvaliddeviceid(id) {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}

function isvalidusername(value) {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_.-]{2,32}$/.test(value) &&
    !["__proto__", "prototype", "constructor"].includes(value.toLowerCase())
  );
}

function maketoken() {
  return randomBytes(36).toString("base64url");
}

// Sessions are stored under sha256(token) so a leaked user file never
// contains a working bearer token.
function tokenkey(token) {
  return createHash("sha256").update(token).digest("hex");
}

// Stored keys are 64-hex sha256 digests; real tokens are 48-char base64url.
// The legacy raw-key fallback must reject 64-hex input, or a leaked stored key
// would work as a bearer token.
const HASHED_KEY = /^[a-f0-9]{64}$/;

function islegacykey(value) {
  return typeof value === "string" && !HASHED_KEY.test(value);
}

function safefilename(name) {
  return name.toLowerCase().replace(/[^a-z0-9_\-.]/g, "_");
}

function gettoken(req) {
  const header = req.headers.authorization || "";
  return header.replace(/^Bearer\s+/i, "").trim();
}

// --- per-user file database (database/<username>.json) ---

const dbdir = join(process.cwd(), "database");
const releaseDatabase = await lockDatabase(dbdir);
const users = await createJsonStore(dbdir);

function readuser(username) {
  return users.read(safefilename(username));
}

// write-then-rename so a crash mid-write can't leave a truncated file
async function writeuser(data, options) {
  await users.write(safefilename(data.username), data, options);
  indexuser(data);
}

async function deleteuser(user) {
  if (!user?.username) return;
  const lc = user.username.toLowerCase();

  await users.remove(safefilename(user.username), { durable: true });
  usernames.delete(lc);
  if (user.deviceId && deviceindex.get(user.deviceId) === lc)
    deviceindex.delete(user.deviceId);
}

async function* allusers() {
  for (const key of await users.keys()) {
    const user = await users.read(key);
    if (user) yield user;
  }
}

const SESSION_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_SESSIONS = 10;

async function finduser(token) {
  const username = tokenlookup(token);
  if (!username) return null;

  const user = await readuser(username);
  // A concurrent logout/deletion may complete while the disk read is pending.
  if (tokenlookup(token) !== username || deletingUsers.has(username))
    return null;
  // raw-token keys only survive if the startup migration failed to write
  const session =
    user?.sessions?.[tokenkey(token)] ??
    (islegacykey(token) ? user?.sessions?.[token] : undefined);
  if (!user || !session) {
    forgettoken(token);
    return null;
  }

  // No write here: this runs outside the user lock. Expired sessions are
  // pruned from disk at the next login.
  if (
    !Number.isFinite(session.createdAt) ||
    Date.now() - session.createdAt > SESSION_TTL
  ) {
    forgettoken(token);
    return null;
  }

  return user;
}

// keep the newest MAX_SESSIONS unexpired sessions
function prunesessions(user, keeptoken) {
  if (!user?.sessions) return;
  const now = Date.now();
  const all = Object.entries(user.sessions);
  const entries = all
    .filter(
      ([t, s]) =>
        t === keeptoken ||
        (typeof s?.createdAt === "number" && now - s.createdAt <= SESSION_TTL),
    )
    .sort(
      (a, b) =>
        (b[1]?.createdAt || 0) - (a[1]?.createdAt || 0) ||
        Number(b[0] === keeptoken) - Number(a[0] === keeptoken),
    )
    .slice(0, MAX_SESSIONS);
  const kept = new Set(entries.map(([t]) => t));
  if (kept.size === all.length) return; // nothing dropped
  user.sessions = Object.fromEntries(entries);
  // these are storage keys, not bearer tokens, so bypass forgettoken()
  for (const [t] of all) if (!kept.has(t)) tokenindex.delete(t);
}

// --- per-user write serialization ---
// User files are read-modify-write, so every mutation runs inside a per-user
// promise chain. Two-user operations lock in sorted order to avoid deadlock.

const userlocks = new Map();
const deletingUsers = new Set();

function withuserlock(lc, fn) {
  const prev = userlocks.get(lc) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.catch(() => {});
  tail.then(() => {
    if (userlocks.get(lc) === tail) userlocks.delete(lc);
  });
  userlocks.set(lc, tail);
  return run;
}

function withuserlocks(a, b, fn) {
  if (a === b) return withuserlock(a, fn);
  const [first, second] = a < b ? [a, b] : [b, a];
  return withuserlock(first, () => withuserlock(second, fn));
}

// Membership changes lock accounts first, then the group. Deletion marks the
// account under its lock before visiting groups, so an async create/add cannot
// publish a membership after that account has already been deleted.
function withuserslocked(names, fn) {
  const keys = [...new Set(names)].sort();
  const next = (i) =>
    i === keys.length ? fn() : withuserlock(keys[i], () => next(i + 1));
  return next(0);
}

// --- in-memory indices (rebuilt on startup, kept in sync on writes) ---

const tokenindex = new Map(); // session storage key -> username (lowercase)
const usernames = new Map(); // lowercase name -> original case
const deviceindex = new Map(); // device fingerprint -> username (lowercase)

function indexuser(u) {
  if (!u?.username || u.deletionPending === true) return;
  const lc = u.username.toLowerCase();
  usernames.set(lc, u.username);
  if (u.deviceId) deviceindex.set(u.deviceId, lc);
}

function tokenlookup(token) {
  const hashed = tokenindex.get(tokenkey(token));
  if (hashed) return hashed;
  return islegacykey(token) ? tokenindex.get(token) : undefined;
}

function remembertoken(token, username) {
  tokenindex.set(tokenkey(token), username.toLowerCase());
}

function forgettoken(token) {
  tokenindex.delete(tokenkey(token));
  if (islegacykey(token)) tokenindex.delete(token);
}

async function rebuildindices() {
  tokenindex.clear();
  usernames.clear();
  deviceindex.clear();
  let migrated = 0;
  for await (const u of allusers()) {
    if (u.deletionPending === true) {
      deletingUsers.add(u.username.toLowerCase());
      continue;
    }
    indexuser(u);
    if (!u.sessions) continue;

    // re-key sessions still stored under the raw token
    let changed = false;
    for (const key of Object.keys(u.sessions)) {
      if (!islegacykey(key)) continue;
      u.sessions[tokenkey(key)] = u.sessions[key];
      delete u.sessions[key];
      changed = true;
      migrated++;
    }
    if (changed) {
      try {
        await writeuser(u);
      } catch (err) {
        // finduser's legacy fallback keeps the raw key working meanwhile
        console.error(`could not migrate sessions for ${u.username}:`, err);
      }
    }

    for (const key of Object.keys(u.sessions)) {
      tokenindex.set(key, u.username.toLowerCase());
    }
  }
  console.log(
    `indices loaded: ${usernames.size} users, ${tokenindex.size} sessions, ${deviceindex.size} devices` +
      (migrated ? ` (${migrated} legacy sessions migrated)` : ""),
  );
}
await rebuildindices();

// --- play counts (gameplays.json), catalog ids only ---

const gamesfile = join(publicpath, "assets/data/aetheris.json");

function loadids() {
  try {
    const games = JSON.parse(readFileSync(gamesfile, "utf8"));
    return new Set(games.map((g) => String(g.id)));
  } catch (err) {
    console.warn(
      "couldn't load aetheris.json for play filtering:",
      err.message,
    );
    return null;
  }
}

const aetherisids = loadids();
console.log(
  `plays allowlist: ${aetherisids ? aetherisids.size + " games" : "disabled (file missing)"}`,
);

function isgame(id) {
  return aetherisids ? aetherisids.has(String(id)) : false;
}

const playsfile = join(process.cwd(), "gameplays.json");
const FLUSH_DELAY = 5_000;

let playscache = null;
let playsdirty = false;
let playsflushing = false;
let flushtimer = null;

function loadplays() {
  if (playscache) return playscache;
  try {
    playscache = JSON.parse(readFileSync(playsfile, "utf8"));
  } catch {
    playscache = {};
  }
  return playscache;
}

function flushplayssync() {
  if (!playsdirty || !playscache) return;
  try {
    const tmp = `${playsfile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(playscache));
    renameSync(tmp, playsfile);
    playsdirty = false;
  } catch (err) {
    console.error("failed to flush plays:", err);
  }
}

async function flushplays() {
  if (!playsdirty || !playscache || playsflushing) return;
  playsflushing = true;
  playsdirty = false;
  const payload = JSON.stringify(playscache);
  try {
    const tmp = `${playsfile}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, payload);
    await rename(tmp, playsfile);
  } catch (err) {
    playsdirty = true;
    console.error("failed to flush plays:", err);
  } finally {
    playsflushing = false;
    if (playsdirty) scheduleflush();
  }
}

function scheduleflush() {
  playsdirty = true;
  if (flushtimer || playsflushing) return;
  flushtimer = setTimeout(() => {
    flushtimer = null;
    void flushplays();
  }, FLUSH_DELAY);
  flushtimer.unref?.();
}

function bumpplay(id) {
  const plays = loadplays();
  plays[id] = (plays[id] || 0) + 1;
  scheduleflush();
}

if (!existsSync(playsfile)) {
  playscache = {};
  playsdirty = true;
  flushplayssync();
}

// --- wisp / proxy ---

// wispurr workers by default, in-process wisp-js as fallback (see
// lib/wisp-engine.js). The family-filter DNS also blocks adult subdomains.
const wispengine = createwispengine({
  blockedDomains: [
    "pornhub.com",
    "xvideos.com",
    "xhamster.com",
    "xnxx.com",
    "redtube.com",
    "youporn.com",
    "tube8.com",
    "spankbang.com",
    "beeg.com",
    "eporner.com",
    "porntube.com",
    "drtuber.com",
    "txxx.com",
    "sunporno.com",
    "bravotube.com",
    "porntrex.com",
    "ixxx.com",
    "nuvid.com",
    "thumbzilla.com",
    "wankoz.com",
    "anysex.com",
    "pornoxo.com",
    "mrdeepfakes.com",
    "fapello.com",
    "thothub.tv",
    "coomer.su",
    "nekohouse.su",
    "simpcity.su",
  ],
  // SMTP (spam relay) and the local app port
  blockedPorts: [25, 465, 587, 8080],
  dnsServers: ["1.1.1.3", "1.0.0.3"],
});

// Public game relay for any Rexcomp web port (see eos-relay.js): players point their page at
// wss://<this host>/eos-relay, so nobody hosts an inbound port.
const eosrelay = createEosRelay();

// --- online counter (SSE) ---

const clients = new Set();
const clientids = new Map(); // SSE stream -> per-browser id from ?c=
let broadcastpending = null;

// Every SSE stream holds a socket. The per-IP cap is generous because a whole
// school can share one NAT IP; the total cap is the real protection.
function envcount(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const MAX_SSE_CLIENTS = envcount("MAX_SSE_CLIENTS", 2000);
const MAX_SSE_PER_IP = envcount("MAX_SSE_PER_IP", 128);
const sseperip = new Map();

function dropclient(res) {
  if (!clients.delete(res)) return;
  clientids.delete(res);
  const ip = res.aetherisip;
  const n = (sseperip.get(ip) || 1) - 1;
  if (n <= 0) sseperip.delete(ip);
  else sseperip.set(ip, n);
}

function onlinecount() {
  return uniqueOnlineCount(clients, clientids);
}

function broadcastcount() {
  if (broadcastpending) return;
  // coalesce rapid connect/disconnect bursts into a single write
  broadcastpending = setTimeout(() => {
    broadcastpending = null;
    const msg = `data: ${onlinecount()}\n\n`;
    for (const res of clients) {
      try {
        res.write(msg);
      } catch {
        dropclient(res);
      }
    }
  }, 50);
}

// keep SSE connections alive through proxies that kill idle streams
setInterval(() => {
  for (const res of clients) {
    try {
      res.write(": heartbeat\n\n");
    } catch {
      dropclient(res);
    }
  }
}, 30_000);

// --- fastify ---

const forwardBunnyIp = createBunnyForwarder();
function handleupgrade(req, socket, head) {
  // Upgrades leave Node's HTTP error handler before the worker accepts the socket.
  socket.once("error", () => socket.destroy());
  forwardBunnyIp(req);
  // TikTok gateway relay (see lib/tiktok-gateway.js)
  if (upgradeTikTok(req, socket, head)) return;

  if (req.url.endsWith("/rt/")) {
    // otherwise any website could use visitors' browsers to drive our TCP relay
    if (!websocketOriginAllowed(req)) {
      console.log(
        `[wisp] rejected cross-origin upgrade origin=${req.headers?.origin} host=${req.headers?.host}`,
      );
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    wispengine.route(req, socket, head);
    return;
  }

  if (req.url.startsWith("/wsproxy/")) {
    proxywsconnection(req, socket, head);
    return;
  }

  // Lethal Company relay; deliberately open to any origin (see lc-relay.js)
  if (req.url === "/lc-relay" || req.url.startsWith("/lc-relay/")) {
    lcRelayUpgrade(req, socket, head);
    return;
  }

  // Public game relay; open to any origin on purpose (see eos-relay.js). /relay is the same-origin
  // default of a game page served from here.
  if (
    req.url === "/eos-relay" ||
    req.url.startsWith("/eos-relay?") ||
    req.url === "/relay"
  ) {
    eosrelay.upgrade(req, socket, head);
    return;
  }

  socket.end();
}

// growden.io-only WebSocket proxy for bare /wsproxy/<host> URLs, which the
// Caddyfile's @wsproxy matcher (it needs a path after the host) misses.
// Keep the two in sync.
const WSPROXY_MAX = 128;
const WSPROXY_MAX_PER_IP = 16;
const WSPROXY_IDLE_MS = 60_000;
const wsproxyServer = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
});
const wsproxyPerIp = new Map();
let wsproxyCount = 0;

function proxywsconnection(req, socket, head) {
  if (!websocketOriginAllowed(req)) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const ip = rawClientIp(req);
  const fromIp = wsproxyPerIp.get(ip) || 0;
  if (wsproxyCount >= WSPROXY_MAX || fromIp >= WSPROXY_MAX_PER_IP) {
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    return;
  }
  const path = req.url.slice("/wsproxy/".length);
  const slash = path.indexOf("/");
  const hostport = slash === -1 ? path : path.slice(0, slash);
  const rest = slash === -1 ? "" : path.slice(slash);

  const host = hostport.split(":")[0];
  if (host !== "growden.io" && !host.endsWith(".growden.io")) {
    socket.end();
    return;
  }

  let upstream;
  try {
    const target = new URL(`wss://${hostport}${rest}`);
    if (
      target.username ||
      target.password ||
      (target.port && target.port !== "443")
    )
      throw new Error("Invalid WebSocket target");
    upstream = new WebSocket(target, {
      headers: { origin: "https://growden.io" },
      maxPayload: 1024 * 1024,
    });
  } catch {
    socket.destroy();
    return;
  }

  wsproxyCount++;
  wsproxyPerIp.set(ip, fromIp + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    wsproxyCount--;
    const n = (wsproxyPerIp.get(ip) || 1) - 1;
    if (n <= 0) wsproxyPerIp.delete(ip);
    else wsproxyPerIp.set(ip, n);
  };

  let idleTimer = null;
  const bumpIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      upstream.terminate();
      socket.end();
    }, WSPROXY_IDLE_MS);
    idleTimer.unref?.();
  };

  const timeout = setTimeout(() => {
    upstream.terminate();
    socket.end();
  }, 10_000);

  upstream.on("open", () => {
    clearTimeout(timeout);
    bumpIdle();
    wsproxyServer.handleUpgrade(req, socket, head, (browser) => {
      browser.on("message", (data, isBinary) => {
        bumpIdle();
        if (upstream.readyState === WebSocket.OPEN)
          upstream.send(data, { binary: isBinary });
      });
      upstream.on("message", (data, isBinary) => {
        bumpIdle();
        if (browser.readyState === WebSocket.OPEN)
          browser.send(data, { binary: isBinary });
      });
      browser.on("close", () => upstream.close());
      upstream.on("close", () => browser.close());
      browser.on("error", () => upstream.close());
      upstream.on("error", () => browser.close());
    });
  });
  socket.once("close", () => {
    clearTimeout(timeout);
    clearTimeout(idleTimer);
    release();
    upstream.terminate();
  });

  upstream.on("error", (err) => {
    clearTimeout(timeout);
    clearTimeout(idleTimer);
    release();
    console.error("ws proxy error:", err.message);
    socket.end();
  });
}

const fastify = Fastify({
  // only the local Caddy; `true` would let clients spoof req.ip
  trustProxy: ["127.0.0.1", "::1"],
  serverFactory: (handler) =>
    createServer()
      .on("request", (req, res) => {
        forwardBunnyIp(req);
        // iOS Safari blocks AudioContext.resume() in iframes without this
        res.setHeader("Permissions-Policy", "autoplay=*, fullscreen=*");
        // The gateway needs the raw body stream, Range passthrough and its own
        // response headers, so it runs before Fastify's parser/router.
        if (handleTikTokRequest(req, res)) return;
        handler(req, res);
      })
      .on("upgrade", handleupgrade),
});

// Movie source failures -> Discord (MOVIE_WEBHOOK_URL); see lib/movie-report.js.
const moviereportfile = join(process.cwd(), "movie-report.json");
const moviereport = createmoviereport();
try {
  moviereport.restore(JSON.parse(readFileSync(moviereportfile, "utf8")));
} catch {
  /* first run */
}
moviereport.start();
function savemoviereport() {
  if (!moviereport.enabled) return;
  try {
    const tmp = `${moviereportfile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(moviereport.serialize()));
    renameSync(tmp, moviereportfile);
  } catch (err) {
    console.error("failed to save movie report:", err);
  }
}
if (moviereport.enabled) {
  let savingReport = false;
  setInterval(async () => {
    if (savingReport) return;
    savingReport = true;
    try {
      const tmp = `${moviereportfile}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(moviereport.serialize()));
      await rename(tmp, moviereportfile);
    } catch (err) {
      console.error("failed to save movie report:", err);
    } finally {
      savingReport = false;
    }
  }, 10 * 60_000).unref?.();
}

// MOVIE_RELAY_HOST moves the relay to its own origin; see movie-relay.js.
registerMovieRelay(fastify, {
  onUiEvent: (e) => moviereport.record(e),
  relayHost: process.env.MOVIE_RELAY_HOST || "",
  embedders: (process.env.MOVIE_RELAY_EMBEDDERS || "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean),
});
registerImageProxy(fastify);
registerGameCatalogs(fastify);
registerGameAssets(fastify);

// Returns { group, limit, windowMs, perAccount } for metered requests, or null.
// Relay and image routes fetch upstream, and authenticated GETs read records,
// so those are capped alongside the POST APIs.
function ratelimitfor(method, path) {
  if (method === "OPTIONS") return null;
  if (
    path === "/movie-proxy" ||
    path.startsWith("/movie-proxy/") ||
    path === "/hls-resolve" ||
    path === "/api.php"
  )
    // a classroom behind one NAT IP streams a few hundred HLS requests a minute
    return { group: "movie-proxy", limit: 600 };

  if (method === "GET") {
    if (path === "/img") return { group: "img-proxy", limit: 6000 };
    if (path.startsWith("/api/games/catalog/"))
      return { group: "game-catalogs", limit: 600 };
    if (path === "/movie-ping") return { group: "movie-ping", limit: 60 };
    if (path.startsWith("/api/tmdb/")) return { group: "tmdb", limit: 120 };
    if (path === "/api/ai/models") return { group: "ai-models", limit: 30 };
    // chat polling is ~40 requests/min per account
    if (path.startsWith("/api/"))
      return { group: "api-get", limit: 300, perAccount: true };
    return null;
  }

  if (method === "POST" && path === "/api/accounts/password")
    return { group: "account-password", limit: 5, perAccount: true, ipLimit: 60 };
  if (method === "POST" && ["/api/accounts/recovery-question", "/api/accounts/reset-password"].includes(path))
    return { group: "account-recovery", limit: 20 };
  if (method === "POST" && path === "/api/accounts/logout-others")
    return { group: "account-sessions", limit: 30, perAccount: true, ipLimit: 300 };
  if (method !== "POST") return null;
  if (path === "/api/chess-diagnostic") return { group: path, limit: 90 };
  if (path === "/api/accounts/register") return { group: path, limit: 30 };
  if (path === "/api/accounts/login") return { group: path, limit: 60 };
  if (path === "/api/report")
    return { group: path, limit: 10, windowMs: 120_000 };
  // schools share one IP, so sends are metered per account; the IP ceiling
  // only stops one client farming many accounts
  if (/^\/api\/dm\/[^/]+\/block$/.test(path))
    return { group: "dm-block", limit: 30, perAccount: true, ipLimit: 300 };
  if (path.startsWith("/api/dm/"))
    return { group: "dm-send", limit: 60, perAccount: true, ipLimit: 600 };
  if (path.startsWith("/api/dm-inbox/read/"))
    return { group: "dm-read", limit: 300, perAccount: true };
  if (path === "/api/groups")
    return { group: "group-create", limit: 10, perAccount: true };
  if (path.startsWith("/api/groups/")) {
    if (path.endsWith("/read"))
      return { group: "dm-read", limit: 300, perAccount: true };
    // group sends, adds and leaves share the DM send budget
    return { group: "dm-send", limit: 60, perAccount: true, ipLimit: 600 };
  }
  if (path === "/api/presence")
    return { group: "presence", limit: 20, perAccount: true };
  // per IP, so rotating deviceIds can't inflate play counts
  if (path.startsWith("/api/plays/")) return { group: "plays", limit: 60 };
  if (path === "/api/ai/chat") return { group: path, limit: 30 };
  if (path === "/api/ai/images") return { group: path, limit: 6 };
  return null;
}

const consumeRate = createRateLimiter();
fastify.addHook("onRequest", async (req, reply) => {
  const path = req.routeOptions.url === "/api/ai/chat" ? req.routeOptions.url : req.url.split("?")[0];
  if (path.startsWith("/api/")) {
    reply.header("Cache-Control", "no-store");
    markpresence(req);
  }
  const rule = ratelimitfor(req.method, path);
  if (!rule) return;

  const ip = getclientip(req);
  const windowms = rule.windowMs || 60_000;
  if (rule.group === "/api/ai/chat") {
    // Reserve before buffering a large prompt. Busy requests spend no generation quota.
    if (!acquireAiSlot(ip))
      return reply.header("Retry-After", "1").code(429).send({
        ok: false,
        error: "Too many AI requests in flight. Try again in a moment.",
      });
    const bodyTimer = setTimeout(() => req.raw.destroy(), 60_000).unref();
    req.raw.once("end", () => clearTimeout(bodyTimer));
    reply.raw.once("close", () => {
      clearTimeout(bodyTimer);
      releaseAiSlot(ip);
    });
  }
  let ratekey = ip;
  if (rule.perAccount) {
    // key by resolved account, so garbage tokens share the IP bucket instead
    // of minting a limiter entry each
    const token = gettoken(req);
    const account = token ? tokenlookup(token) : null;
    if (account) ratekey = `acct:${account}`;
  }
  let result = consumeRate(`${rule.group}:${ratekey}`, rule.limit, windowms);
  // only allowed requests count toward the IP ceiling, so one noisy account
  // can't use up the budget of everyone else behind the same IP
  if (result.allowed && rule.ipLimit && ratekey !== ip)
    result = consumeRate(`${rule.group}:ip:${ip}`, rule.ipLimit, windowms);
  if (!result.allowed)
    return reply
      .header("Retry-After", result.retryAfter)
      .code(429)
      .send({
        ok: false,
        error: `Too many requests. Try again in ${result.retryAfter}s.`,
      });
});

fastify.get("/online", (req, reply) => {
  const ip = getclientip(req);
  if (
    clients.size >= MAX_SSE_CLIENTS ||
    (sseperip.get(ip) || 0) >= MAX_SSE_PER_IP
  ) {
    return reply
      .code(503)
      .header("Retry-After", "30")
      .send("Too many online-counter connections. Try again shortly.");
  }
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "CDN-Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
  });
  // detect dead peers instead of counting them until the OS TCP timeout
  try {
    req.raw.socket.setKeepAlive(true, 30_000);
  } catch {
    // socket already gone; the close handler below cleans up
  }
  let clientid = "";
  try {
    clientid = String(
      new URL(req.url, "http://localhost").searchParams.get("c") || "",
    ).slice(0, 64);
  } catch {
    // malformed URL counts as an anonymous connection
  }
  clients.add(res);
  res.aetherisip = ip;
  const edgeCode =
    req.headers["cf-connecting-ip"]
      ? req.headers["cf-ipcountry"]
      : bunnyDelivery(req)
        ? req.headers["cdn-requestcountrycode"]
        : "";
  res.aetheriscountry = countryFromCode(edgeCode);
  sseperip.set(ip, (sseperip.get(ip) || 0) + 1);
  if (clientid) clientids.set(res, clientid);
  broadcastcount();
  req.raw.on("close", () => {
    dropclient(res);
    broadcastcount();
  });
});

fastify.get("/healthz", (_req, reply) => reply.header("Cache-Control", "no-store").send({
  ok: true,
  release: process.env.AETHERIS_RELEASE || null,
}));

fastify.get("/online-count", (_req, reply) => {
  reply.header("Access-Control-Allow-Origin", "*");
  reply.send({ count: onlinecount() });
});

// Proxy engine state for deploy.sh's health check. Loopback only: anything
// that came through Caddy carries X-Forwarded-For.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
fastify.get("/wisp-status", (req, reply) => {
  if (
    req.headers["x-forwarded-for"] ||
    !LOOPBACK.has(req.socket.remoteAddress)
  ) {
    reply.code(404).send({ error: "Not found" });
    return;
  }
  reply.header("Cache-Control", "no-store").send(wispengine.status());
});

// Discovery for the public relay: what it is, where the docs are, and the limits it enforces.
fastify.get("/eos-relay", (req, reply) => {
  reply.header("Cache-Control", "no-store").send({
    relay: "eos",
    protocol: 1,
    docs: "/relay-api.html",
    endpoint: "wss://" + publicHost(req) + "/eos-relay",
    alias: "/relay",
    options: ["room", "maxSessions", "idle"],
    limits: eosrelay.limits(),
  });
});

fastify.get("/eos-relay-status", (req, reply) => {
  if (
    req.headers["x-forwarded-for"] ||
    !LOOPBACK.has(req.socket.remoteAddress)
  ) {
    reply.code(404).send({ error: "Not found" });
    return;
  }
  reply.header("Cache-Control", "no-store").send(eosrelay.status());
});

// top/counts responses are recalculated at most every 10s
let toppopular = null;
let topstale = 0;
let countscache = null;
let countsstale = 0;
const CACHE_TTL = 10_000;

fastify.get("/api/plays/top", async (req, reply) => {
  const now = Date.now();
  if (!toppopular || now - topstale > CACHE_TTL) {
    toppopular = prepareJson(
      Object.entries(loadplays())
        .filter(([id]) => isgame(id))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id]) => id),
    );
    topstale = now;
  }
  return sendJson(
    req, reply, await toppopular,
    "public, max-age=10, stale-while-revalidate=30",
  );
});

fastify.get("/api/plays/counts", async (req, reply) => {
  const now = Date.now();
  if (!countscache || now - countsstale > CACHE_TTL) {
    const counts = {};
    for (const [id, count] of Object.entries(loadplays())) {
      if (isgame(id)) counts[id] = count;
    }
    countscache = prepareJson(counts);
    countsstale = now;
  }
  return sendJson(
    req, reply, await countscache,
    "public, max-age=10, stale-while-revalidate=30",
  );
});

// one bump per (fingerprint, game) per minute
const BUMP_WINDOW = 60_000;
const consumePlayBump = createRateLimiter({ maxEntries: 20_000 });

// Accept only fixed categories. Never log client-supplied messages or URLs.
const chessDiagnostic = /^(?:started|challenge|csp|inspection-error|(?:board|piece):(?:absent|visible|zero|plain|styled)|resource:(?:IMG|LINK|SCRIPT|SOURCE)|js:(?:invalid-url|missing-source|fetch-failed|TypeError|ReferenceError|SyntaxError|RangeError|SecurityError|NetworkError|InvalidStateError|other)|http:(?:themes|images|assets|site):(?:piece|board|image|script|style|font|worker|document|iframe|other):[1-5]\d\d)$/;
fastify.post("/api/chess-diagnostic", { bodyLimit: 128 }, (req, reply) => {
  const code = req.body?.code;
  if (typeof code !== "string" || !chessDiagnostic.test(code))
    return reply.code(400).send();
  console.log("[chess-diagnostic]", new Date().toISOString(), code);
  return reply.code(204).send();
});

fastify.post("/api/plays/:id", (req, reply) => {
  const { id } = req.params;
  if (!id || id.length > 128) return reply.code(400).send({ ok: false });
  if (!isgame(id))
    return reply.code(400).send({ ok: false, error: "Game not tracked." });

  const deviceid = req.body?.deviceId;
  const fp = isvaliddeviceid(deviceid)
    ? `dev:${deviceid}`
    : `ip:${getclientip(req)}`;
  if (!consumePlayBump(`${fp}|${id}`, 1, BUMP_WINDOW).allowed)
    return reply.send({ ok: true, throttled: true });

  bumpplay(id);
  reply.send({ ok: true });
});

// --- discord webhooks ---

const REPORT_WEBHOOK_URL = process.env.REPORT_WEBHOOK_URL || "";
const STATS_WEBHOOK_URL = process.env.STATS_WEBHOOK_URL || "";

const STATS_INTERVAL = 5 * 60 * 1000;
const georesolver = createGeoResolver();

// one entry per distinct online person, deduped the same way as onlinecount()
function onlinepeople() {
  const people = new Map();
  for (const res of clients) {
    const key = clientids.get(res) || res;
    if (!people.has(key))
      people.set(key, { ip: res.aetherisip, country: res.aetheriscountry || null });
  }
  return [...people.values()];
}
const REPORT_COOLDOWN = 2 * 60 * 1000; // 2min between reports per fingerprint
// Login limits are keyed by IP, never by account alone: an account-wide
// limit would let anyone lock a known user out from everywhere.
const LOGIN_WINDOW = 5 * 60 * 1000;
const MAX_LOGIN_PER_IP_USER = 10; // attempts per (IP, username) per window
const MAX_LOGIN_FAILS_PER_IP = 50; // failed attempts per IP per window

const consumeReport = createRateLimiter({ maxEntries: 5000 });
const consumeLogin = createRateLimiter({ maxEntries: 10_000 });

fastify.post("/api/report", async (req, reply) => {
  const { game, issue, steps, notes, url, deviceId: deviceid } = req.body || {};

  const ratelimitkey = isvaliddeviceid(deviceid)
    ? `fp:${deviceid}`
    : `ip:${getclientip(req)}`;
  const reportState = consumeReport.check(ratelimitkey, 1);
  if (reportState.blocked)
    return reply.code(429).send({
      ok: false,
      error: `Too many reports. Try again in ${reportState.retryAfter}s.`,
    });

  if (
    typeof issue !== "string" ||
    typeof steps !== "string" ||
    !issue.trim() ||
    !steps.trim()
  )
    return reply
      .code(400)
      .send({ ok: false, error: "Missing required fields." });
  if (
    steps.length > 2000 ||
    issue.length > 256 ||
    (notes !== undefined &&
      (typeof notes !== "string" || notes.length > 1000)) ||
    (game !== undefined && (typeof game !== "string" || game.length > 256)) ||
    (url !== undefined && (typeof url !== "string" || url.length > 2048))
  )
    return reply
      .code(400)
      .send({ ok: false, error: "Invalid or oversized report fields." });

  if (!REPORT_WEBHOOK_URL)
    return reply.code(503).send({
      ok: false,
      error: "Bug reporting is not configured on this server.",
    });

  consumeReport(ratelimitkey, 1, REPORT_COOLDOWN);

  const fields = [
    {
      name: "🎮 Game",
      value: String(game || "Unknown").slice(0, 256),
      inline: true,
    },
    { name: "❌ Issue", value: String(issue).slice(0, 256), inline: true },
    {
      name: "🔁 How to recreate",
      value: String(steps).slice(0, 1024),
      inline: false,
    },
    {
      name: "🌐 URL",
      value: String(url || "Unknown").slice(0, 512),
      inline: false,
    },
  ];
  if (notes)
    fields.splice(3, 0, {
      name: "📝 Extra notes",
      value: String(notes).slice(0, 1024),
      inline: false,
    });

  const payload = {
    username: "Aetheris Bug Reporter",
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: "🚩 New Game Report",
        color: 0xa855f7,
        fields,
        timestamp: new Date().toISOString(),
        footer: { text: "Aetheris • Game Report" },
      },
    ],
  };

  try {
    const res = await fetch(REPORT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.error("report webhook failed:", res.status);
      return reply
        .code(502)
        .send({ ok: false, error: "Failed to send report." });
    }
    reply.send({ ok: true });
  } catch (e) {
    console.error("report webhook error:", e);
    reply.code(502).send({ ok: false, error: "Failed to send report." });
  }
});

async function poststats() {
  if (!STATS_WEBHOOK_URL) return;

  const plays = loadplays();
  const totalplays = Object.values(plays).reduce((a, b) => a + b, 0);
  const medals = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣"];
  const top5 = Object.entries(plays)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id, count], i) => `${medals[i]} **${id}** — ${count} plays`)
    .join("\n");

  let countriesvalue = "No location data yet";
  try {
    const people = onlinepeople();
    const missing = people.filter((p) => !p.country).map((p) => p.ip);
    const lookup = missing.length ? await georesolver.resolve(missing) : new Map();
    const top = topcountries(
      people.map((p) => p.country || lookup.get(normalizeip(p.ip))),
      5,
    );
    countriesvalue = formattopcountries(top);
  } catch (e) {
    console.error("stats country lookup error:", e);
  }

  const payload = {
    username: "aetheris stats",
    embeds: [
      {
        title: "📊 Site Stats",
        color: 0xa855f7,
        fields: [
          { name: "👥 Online Now", value: String(onlinecount()), inline: true },
          { name: "🎮 Total Plays", value: String(totalplays), inline: true },
          {
            name: "🌍 Top 5 Countries (online now)",
            value: countriesvalue.slice(0, 1024),
            inline: false,
          },
          {
            name: "🔥 Top 5 Games",
            value: top5 || "No plays yet",
            inline: false,
          },
        ],
        timestamp: new Date().toISOString(),
        footer: { text: "Aetheris • Auto Stats" },
      },
    ],
  };

  try {
    const res = await fetch(STATS_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) console.error("stats webhook failed:", res.status);
    else console.log("stats posted to discord");
  } catch (e) {
    console.error("stats webhook error:", e);
  }
}

poststats();
setInterval(poststats, STATS_INTERVAL);

// returns the user object or null (after sending an error response)
async function requireauth(req, reply) {
  const token = gettoken(req);
  if (!token) {
    reply.code(401).send({ ok: false, error: "Not authenticated." });
    return null;
  }
  const user = await finduser(token);
  if (!user) {
    reply.code(401).send({ ok: false, error: "Invalid or expired session." });
    return null;
  }
  return user;
}

// Removes the account and its conversations from the other side. Takes one
// lock at a time (never nested) so withuserlocks() ordering stays deadlock-free.
async function deleteaccount(lc, token) {
  const victim = await withuserlock(lc, async () => {
    const user = await finduser(token);
    if (!user || deletingUsers.has(lc)) return null;
    deletingUsers.add(lc);
    // Keep the account reserved on failure. Startup can resume once storage
    // is healthy, without restoring access to a partially deleted account.
    await users.write(safefilename(lc), { ...user, deletionPending: true }, {
      durable: true,
    });
    for (const key of Object.keys(user.sessions || {})) tokenindex.delete(key);
    return user;
  });
  if (!victim) return false;
  await finishaccountdeletion(lc, victim);
  return true;
}

async function finishaccountdeletion(lc, victim) {
  for (const otherlower of Object.keys(victim.dms || {})) {
    await withuserlock(otherlower, async () => {
      const other = await readuser(otherlower);
      if (other?.dms) {
        delete other.dms[lc];
        if (other.lastRead) delete other.lastRead[lc];
        await writeuser(other, { durable: true });
      }
    });
  }
  for (const id of groups.groupsOf(lc))
    await leavegroup(id, lc, "deleted their account", { durable: true });
  presence.forget(lc);

  await withuserlock(lc, async () => {
    const fresh = await readuser(lc);
    if (!fresh) return;
    for (const key of Object.keys(fresh.sessions || {})) tokenindex.delete(key);
    await deleteuser(fresh);
  });
  deletingUsers.delete(lc);
}

// --- account creation rate limiting (each account is a file on disk) ---
const REGISTER_WINDOW = 60 * 1000;
const MAX_REGISTER_PER_FP = 3;
const consumeRegister = createRateLimiter({ maxEntries: 10_000 });

function registerallowed(req) {
  const { deviceId: deviceid } = req.body || {};
  const fp = isvaliddeviceid(deviceid)
    ? `dev:${deviceid}`
    : `ip:${getclientip(req)}`;
  return consumeRegister(fp, MAX_REGISTER_PER_FP, REGISTER_WINDOW).allowed;
}

// new passwords only; login still accepts the old 4-character minimum
const MIN_PASSWORD_LENGTH = 6;

function validRecoveryAnswer(answer) {
  return typeof answer === "string" && answer.length <= 128 && answer.trim().length > 0;
}

function normalizeRecoveryAnswer(answer) {
  return answer.trim().normalize("NFKC").toLowerCase();
}

function recoveryMatches(recovery, code) {
  return typeof recovery?.codeHash === "string" && HASHED_KEY.test(recovery.codeHash) && timingSafeEqual(
    Buffer.from(recovery.codeHash, "hex"),
    Buffer.from(tokenkey(code), "hex"),
  );
}

fastify.post("/api/accounts/register", async (req, reply) => {
  const ip = getclientip(req);
  const { username, password, deviceId: deviceid, recoveryQuestion, recoveryAnswer } = req.body || {};
  const enrollRecovery = recoveryQuestion !== undefined || recoveryAnswer !== undefined;

  if (enrollRecovery && (
    typeof recoveryQuestion !== "string" || recoveryQuestion.length > 120 ||
    !recoveryQuestion.trim() || !validRecoveryAnswer(recoveryAnswer)
  ))
    return reply.code(400).send({ ok: false, error: "Enter a recovery question and answer." });

  if (!isvalidusername(username) || typeof password !== "string")
    return reply.code(400).send({
      ok: false,
      error: "Use a valid 2–32 character username and a text password.",
    });
  if (password.length < MIN_PASSWORD_LENGTH || password.length > 128)
    return reply.code(400).send({
      ok: false,
      error: `Password must be ${MIN_PASSWORD_LENGTH}–128 characters.`,
    });
  if (!isvaliddeviceid(deviceid))
    return reply.code(400).send({
      ok: false,
      error:
        "Missing or invalid device fingerprint. Please enable cookies/localStorage.",
    });
  if (!registerallowed(req)) {
    const wait = Math.ceil(REGISTER_WINDOW / 1000);
    return reply.code(429).send({
      ok: false,
      error: `Too many accounts created from this device/network. Try again in ${wait}s.`,
    });
  }

  const loweruser = username.toLowerCase();

  // Stale-index cleanup also holds the device lock: an async read must not
  // remove an index entry installed by a newer registration on the same device.
  const result = await withuserlock("device:" + deviceid, async () => {
    const existinglc = deviceindex.get(deviceid);
    if (existinglc) {
      const existing = await readuser(existinglc);
      if (existing) return { deviceConflict: true, existing: existing.username };
      if (deviceindex.get(deviceid) === existinglc) deviceindex.delete(deviceid);
    }
    return withuserlock(loweruser, async () => {
      if (deviceindex.has(deviceid)) return { deviceConflict: true };
      if (deletingUsers.has(loweruser)) return { conflict: true };
      if (usernames.has(loweruser) || (await readuser(loweruser)))
        return { conflict: true };

      const user = {
        username,
        passwordHash: await hashpw(password),
        ip,
        deviceId: deviceid,
        createdAt: Date.now(),
        sessions: {},
        dms: Object.create(null),
      };
      let recoveryCode;
      if (enrollRecovery) {
        recoveryCode = randomBytes(16).toString("hex");
        user.recovery = {
          question: recoveryQuestion.trim(),
          answerHash: await hashpw(normalizeRecoveryAnswer(recoveryAnswer)),
          codeHash: tokenkey(recoveryCode),
        };
      }
      const token = maketoken();
      user.sessions[tokenkey(token)] = { ip, createdAt: Date.now() };
      await writeuser(user);
      remembertoken(token, user.username);
      return { token, recoveryCode };
    });
  });

  if (result.deviceConflict)
    return reply.code(403).send({
      ok: false,
      error: result.existing
        ? `This device already has an account (${result.existing}). Log in or delete it first.`
        : "This device already has an account. Log in or delete it first.",
    });
  if (result.conflict)
    return reply
      .code(409)
      .send({ ok: false, error: "Username already taken." });
  reply.send({ ok: true, token: result.token, username, recoveryCode: result.recoveryCode });
});

function recoveryCredentials(body) {
  const { username, recoveryCode } = body || {};
  if (!isvalidusername(username) || typeof recoveryCode !== "string" || recoveryCode.length > 64)
    return null;
  const code = recoveryCode.trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(code) ? { lc: username.toLowerCase(), code } : null;
}

function invalidRecovery(reply) {
  return reply.code(403).send({ ok: false, error: "The recovery details did not match." });
}

fastify.post("/api/accounts/recovery-question", async (req, reply) => {
  const credentials = recoveryCredentials(req.body);
  if (!credentials) return invalidRecovery(reply);
  const { lc, code } = credentials;
  const user = !deletingUsers.has(lc) && await readuser(lc);
  if (!recoveryMatches(user?.recovery, code)) return invalidRecovery(reply);
  return { ok: true, question: user.recovery.question };
});

fastify.post("/api/accounts/reset-password", async (req, reply) => {
  const credentials = recoveryCredentials(req.body);
  if (!credentials) return invalidRecovery(reply);
  const { recoveryAnswer, password } = req.body;
  if (!validRecoveryAnswer(recoveryAnswer) || typeof password !== "string" ||
      password.length < MIN_PASSWORD_LENGTH || password.length > 128)
    return reply.code(400).send({ ok: false, error: "Enter your recovery answer and a new password of 6–128 characters." });

  const { lc, code } = credentials;
  return withuserlock(lc, async () => {
    const user = !deletingUsers.has(lc) && await readuser(lc);
    if (!recoveryMatches(user?.recovery, code)) return invalidRecovery(reply);

    // Only holders of a valid code can spend the account's guessing budget.
    const rate = consumeRate(`recovery-answer:${lc}`, 5, 15 * 60_000);
    if (!rate.allowed)
      return reply.header("Retry-After", rate.retryAfter).code(429).send({
        ok: false, error: `Too many attempts. Try again in ${rate.retryAfter}s.`,
      });
    if (!(await verifypw(normalizeRecoveryAnswer(recoveryAnswer), user.recovery.answerHash)))
      return invalidRecovery(reply);

    const recoveryCode = randomBytes(16).toString("hex");
    const sessions = Object.keys(user.sessions || {});
    user.passwordHash = await hashpw(password);
    user.recovery.codeHash = tokenkey(recoveryCode);
    user.sessions = {};
    await writeuser(user, { durable: true });
    for (const key of sessions) tokenindex.delete(key);
    return { ok: true, recoveryCode };
  });
});

fastify.post("/api/accounts/login", async (req, reply) => {
  const ip = getclientip(req);
  const { username, password } = req.body || {};
  // older accounts may have passwords shorter than MIN_PASSWORD_LENGTH
  if (
    !isvalidusername(username) ||
    typeof password !== "string" ||
    password.length < 4 ||
    password.length > 128
  )
    return reply
      .code(400)
      .send({ ok: false, error: "Invalid username or password format." });

  const userlc = String(username).toLowerCase();
  const pairkey = `pair:${ip}|${userlc}`;
  const failkey = `fail:${ip}`;

  const pairState = consumeLogin.check(pairkey, MAX_LOGIN_PER_IP_USER);
  const ipState = pairState.blocked
    ? pairState
    : consumeLogin.check(failkey, MAX_LOGIN_FAILS_PER_IP);
  if (ipState.blocked) {
    return reply
      .code(429)
      .header("Retry-After", ipState.retryAfter)
      .send({
        ok: false,
        error: `Too many login attempts. Try again in ${ipState.retryAfter}s.`,
      });
  }
  consumeLogin(pairkey, MAX_LOGIN_PER_IP_USER, LOGIN_WINDOW);

  const user = await withuserlock(userlc, async () => {
    const u = await readuser(userlc);
    if (!u || deletingUsers.has(userlc)) {
      // same cost as a wrong password
      await verifypw(password, DUMMY_HASH);
      return null;
    }
    if (!(await verifypw(password, u.passwordHash))) return null;

    const token = maketoken();
    u.sessions ??= {};
    const key = tokenkey(token);
    u.sessions[key] = { ip, createdAt: Date.now() };
    u.ip = ip;
    prunesessions(u, key);
    await writeuser(u);
    remembertoken(token, u.username);
    return { user: u, token };
  });

  if (!user) {
    consumeLogin(failkey, MAX_LOGIN_FAILS_PER_IP, LOGIN_WINDOW);
    return reply
      .code(401)
      .send({ ok: false, error: "Invalid username or password." });
  }

  consumeLogin.reset(pairkey);
  reply.send({ ok: true, token: user.token, username: user.user.username });
});

fastify.post("/api/accounts/logout", async (req, reply) => {
  const token = gettoken(req);
  if (!token) return reply.code(400).send({ ok: false, error: "No token." });

  const lc = tokenlookup(token);
  if (lc) {
    await withuserlock(lc, async () => {
      const user = await readuser(lc);
      if (user?.sessions) {
        const key = tokenkey(token);
        if (user.sessions[key] || user.sessions[token]) {
          delete user.sessions[key];
          delete user.sessions[token];
          await writeuser(user);
        }
      }
    });
  }
  forgettoken(token);
  if (lc) presence.forget(lc);
  reply.send({ ok: true });
});

fastify.delete("/api/accounts/delete", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  if (!(await deleteaccount(me.username.toLowerCase(), gettoken(req))))
    return reply.code(409).send({ ok: false, error: "The account or session is no longer available." });
  reply.send({ ok: true });
});

fastify.delete("/api/accounts/delete-all-mine", async (req, reply) => {
  // The device id alone is not proof of ownership (it is readable from a shared
  // browser and included in settings exports), so require a session too.
  const me = await requireauth(req, reply);
  if (!me) return;

  const { deviceId: deviceid } = req.body || {};
  if (!isvaliddeviceid(deviceid))
    return reply
      .code(400)
      .send({ ok: false, error: "Missing device fingerprint." });
  if (me.deviceId !== deviceid)
    return reply.code(403).send({
      ok: false,
      error: "This account was not created on that device.",
    });

  if (!(await deleteaccount(me.username.toLowerCase(), gettoken(req))))
    return reply.code(409).send({ ok: false, error: "The account or session is no longer available." });
  reply.send({ ok: true, deleted: 1 });
});

fastify.get("/api/accounts/me", async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  const user = await requireauth(req, reply);
  if (!user) return;
  reply.send({
    ok: true, username: user.username, createdAt: user.createdAt,
    activeSessions: Object.values(user.sessions || {}).filter(session =>
      Number.isFinite(session.createdAt) && Date.now() - session.createdAt <= SESSION_TTL).length,
  });
});

async function revokeOtherSessions(user, token) {
  const keep = user.sessions[tokenkey(token)] ? tokenkey(token) : token;
  const removed = Object.keys(user.sessions).filter(key => key !== keep);
  user.sessions = { [keep]: user.sessions[keep] };
  await writeuser(user);
  for (const key of removed) tokenindex.delete(key);
}

fastify.post("/api/accounts/logout-others", async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  const me = await requireauth(req, reply);
  if (!me) return;
  await withuserlock(me.username.toLowerCase(), async () => {
    const user = await requireauth(req, reply);
    if (!user) return;
    await revokeOtherSessions(user, gettoken(req));
    reply.send({ ok: true, activeSessions: 1 });
  });
});

fastify.post("/api/accounts/password", async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  const me = await requireauth(req, reply);
  if (!me) return;
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== "string" || !currentPassword || currentPassword.length > 128 ||
      typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > 128)
    return reply.code(400).send({ ok: false, error: `Enter your current password and a new password of ${MIN_PASSWORD_LENGTH}–128 characters.` });
  if (currentPassword === newPassword)
    return reply.code(400).send({ ok: false, error: "Choose a different new password." });
  await withuserlock(me.username.toLowerCase(), async () => {
    // Authentication is checked again after waiting for concurrent account writes.
    const user = await requireauth(req, reply);
    if (!user) return;
    if (!(await verifypw(currentPassword, user.passwordHash)))
      return reply.code(403).send({ ok: false, error: "Your current password is incorrect." });
    user.passwordHash = await hashpw(newPassword);
    await revokeOtherSessions(user, gettoken(req));
    reply.send({ ok: true, activeSessions: 1 });
  });
});

fastify.get("/api/accounts/search", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;

  const q = String(req.query.q || "")
    .trim()
    .toLowerCase();
  if (q.length < 2) return reply.send({ ok: true, users: [] });

  const mylower = me.username.toLowerCase();
  const prefixMatches = [];
  const substringMatches = [];

  for (const [lc, original] of usernames) {
    if (lc === mylower) continue;
    if (lc.startsWith(q)) {
      prefixMatches.push(original);
    } else if (lc.includes(q)) {
      substringMatches.push(original);
    }
    if (prefixMatches.length + substringMatches.length >= 20) break;
  }
  reply.send({
    ok: true,
    users: [...prefixMatches, ...substringMatches].slice(0, 20),
  });
});

const DM_MAX = 500;

// --- chat presence + group chat storage ---
const presence = createPresence();
const groups = await createGroupStore(join(dbdir, "groups"));

// any authenticated API request (chat polling, site-core.js heartbeat) counts
function markpresence(req) {
  const token = gettoken(req);
  const account = token ? tokenlookup(token) : null;
  if (account && !deletingUsers.has(account)) presence.seen(account);
}

function displayname(lc) {
  return usernames.get(lc) ?? lc;
}

fastify.get("/api/dm/:recipient", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;

  const recipientlower = req.params.recipient.toLowerCase();
  if (!usernames.has(recipientlower))
    return reply.code(404).send({ ok: false, error: "User not found." });

  const msgs = (me.dms || {})[recipientlower] || [];
  const after = parseInt(req.query.after || "0", 10);
  reply.send(after ? messagesAfter(msgs, after) : msgs);
});

fastify.get("/api/dm/:recipient/block", async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  const me = await requireauth(req, reply);
  if (!me) return;
  const other = req.params.recipient.toLowerCase();
  return { blocked: me.blockedUsers?.includes(other) ?? false };
});

fastify.post("/api/dm/:recipient/block", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const lc = me.username.toLowerCase();
  const other = req.params.recipient.toLowerCase();
  const { blocked } = req.body || {};
  if (typeof blocked !== "boolean" || !isvalidusername(other) || other === lc)
    return reply.code(400).send({ error: "Invalid block request." });

  return withuserlocks(lc, other, async () => {
    const user = await requireauth(req, reply);
    if (!user) return;
    if (blocked && (!usernames.has(other) || deletingUsers.has(other)))
      return reply.code(404).send({ error: "User not found." });
    const list = user.blockedUsers || [];
    if (list.includes(other) !== blocked) {
      user.blockedUsers = blocked
        ? [...list, other]
        : list.filter((name) => name !== other);
      await writeuser(user);
    }
    return { blocked };
  });
});

fastify.post("/api/dm/:recipient", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;

  const recipientlower = req.params.recipient.toLowerCase();
  const { message } = req.body || {};

  if (typeof message !== "string" || !message.trim())
    return reply
      .code(400)
      .send({ ok: false, error: "Empty or invalid message." });
  if (message.length > 3000)
    return reply
      .code(400)
      .send({ ok: false, error: "Message too long (max 3000 characters)." });

  if (!usernames.has(recipientlower))
    return reply.code(404).send({ ok: false, error: "User not found." });

  const senderlower = me.username.toLowerCase();
  if (senderlower === recipientlower)
    return reply.code(400).send({ ok: false, error: "Cannot DM yourself." });

  const delivered = await withuserlocks(senderlower, recipientlower, async () => {
    const [sender, recipient] = await Promise.all([
      finduser(gettoken(req)),
      readuser(recipientlower),
    ]);
    if (
      !sender ||
      !recipient ||
      deletingUsers.has(senderlower) ||
      deletingUsers.has(recipientlower)
    )
      return false;
    if (
      sender.blockedUsers?.includes(recipientlower) ||
      recipient.blockedUsers?.includes(senderlower)
    )
      return "blocked";
    const sent = sender.dms?.[recipientlower];
    const received = recipient.dms?.[senderlower];
    // Strictly increasing per conversation: same-millisecond sends must
    // never disappear behind the client's ?after= timestamp cursor.
    const time = Math.max(
      Date.now(),
      (Array.isArray(sent) ? sent.at(-1)?.time || 0 : 0) + 1,
      (Array.isArray(received) ? received.at(-1)?.time || 0 : 0) + 1,
    );
    const msg = { from: senderlower, message: message.trim(), time };

    sender.dms ??= {};
    sender.dms[recipientlower] ??= [];
    sender.dms[recipientlower].push(msg);
    if (sender.dms[recipientlower].length > DM_MAX) {
      sender.dms[recipientlower] = sender.dms[recipientlower].slice(-DM_MAX);
    }
    recipient.dms ??= {};
    recipient.dms[senderlower] ??= [];
    recipient.dms[senderlower].push(msg);
    if (recipient.dms[senderlower].length > DM_MAX) {
      recipient.dms[senderlower] = recipient.dms[senderlower].slice(-DM_MAX);
    }
    await users.writeMany([
      [safefilename(sender.username), sender],
      [safefilename(recipient.username), recipient],
    ]);
    indexuser(sender);
    indexuser(recipient);
    return true;
  });

  if (delivered === "blocked")
    return reply.code(403).send({
      ok: false,
      error: "Direct messages are unavailable for this conversation.",
    });
  if (!delivered)
    return reply.code(409).send({
      ok: false,
      error: "The conversation or session is no longer available.",
    });
  reply.send({ ok: true });
});

function inboxnotification(messages, after, include) {
  const message = latestUnread(messages, after, include);
  return message ? { from: displayname(message.from.toLowerCase()), message: message.message.slice(0, 240), time: message.time } : null;
}

fastify.get("/api/dm-inbox", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;

  const mylc = me.username.toLowerCase();
  const lastread = me.lastRead || {};
  const conversations = [];

  for (const [otherlower, msgs] of Object.entries(me.dms || {})) {
    if (!msgs.length) continue;
    const last = msgs[msgs.length - 1];
    const readts = lastread[otherlower] || 0;
    const unread = countUnread(msgs, readts, (m) => m.from.toLowerCase() === otherlower);
    conversations.push({
      with: usernames.get(otherlower) ?? otherlower,
      lastMessage: last.message,
      lastTime: last.time,
      unread,
      notification: inboxnotification(msgs, readts, (m) => m.from.toLowerCase() === otherlower),
      online: presence.isOnline(otherlower),
    });
  }

  const inboxGroups = await Promise.all(
    groups.groupsOf(mylc).map((id) => groupformember(id, mylc)),
  );
  for (const group of inboxGroups) {
    if (!group) continue;
    const last = group.messages.at(-1);
    const readts = group.lastRead?.[mylc] || 0;
    conversations.push({
      group: group.id,
      with: group.name,
      members: group.members.length,
      onlineCount: group.members.filter(
        (lc) => lc !== mylc && presence.isOnline(lc),
      ).length,
      lastMessage: last
        ? displayname(last.from) + (last.system ? " " : ": ") + last.message
        : "",
      lastTime: last?.time || group.createdAt || 0,
      unread: countUnread(group.messages, readts, (m) => !m.system && m.from !== mylc),
      notification: inboxnotification(group.messages, readts, (m) => !m.system && m.from !== mylc),
    });
  }

  conversations.sort((a, b) => b.lastTime - a.lastTime);
  reply.send({ ok: true, conversations });
});

fastify.post("/api/dm-inbox/read/:other", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;

  const lc = me.username.toLowerCase();
  await withuserlock(lc, async () => {
    const fresh = await requireauth(req, reply);
    if (!fresh) return;
    const other = req.params.other.toLowerCase();
    if (!isvalidusername(other)) return;
    const messages = fresh.dms?.[other];
    // no conversation: don't let arbitrary names accumulate in lastRead
    if (!Array.isArray(messages) || !messages.length) return;
    const latest = messages.at(-1)?.time || 0;
    const requested = Number(req.body?.through);
    const through =
      Number.isFinite(requested) && requested >= 0
        ? Math.min(requested, latest)
        : latest;
    fresh.lastRead ??= {};
    const next = Math.max(fresh.lastRead[other] || 0, through);
    if (next === fresh.lastRead[other]) return;
    fresh.lastRead[other] = next;
    await writeuser(fresh);
  });
  if (reply.sent) return;
  reply.send({ ok: true });
});

// --- presence: "is the person I'm chatting with online?" ---

// GET /api/presence?users=a,b -> { users: { a: { online, lastSeen } } }
fastify.get("/api/presence", async (req, reply) => {
  if (!(await requireauth(req, reply))) return;
  const users = {};
  for (const name of String(req.query.users || "")
    .split(",")
    .slice(0, 50)) {
    const lc = name.trim().toLowerCase();
    if (isvalidusername(lc) && usernames.has(lc))
      users[lc] = presence.status(lc);
  }
  reply.send({ ok: true, users });
});

// heartbeat from site-core.js; the onRequest hook records it
fastify.post("/api/presence", async (req, reply) => {
  if (!(await requireauth(req, reply))) return;
  reply.send({ ok: true });
});

// --- group chats (database/groups/<id>.json) ---

function withgrouplock(id, fn) {
  // usernames can't contain ":", so these never collide with user locks
  return withuserlock(`group:${id}`, fn);
}

async function groupformember(id, lc) {
  const group = await groups.read(id);
  return group && group.members.includes(lc) ? group : null;
}

function groupnotfound(reply) {
  return reply.code(404).send({ ok: false, error: "Group not found." });
}

// Strictly increasing per group, like DMs, so ?after= never skips a message.
function pushgroupmessage(group, msg) {
  msg.time = Math.max(Date.now(), (group.messages.at(-1)?.time || 0) + 1);
  group.messages.push(msg);
  if (group.messages.length > GROUP_MSG_MAX)
    group.messages = group.messages.slice(-GROUP_MSG_MAX);
  return msg.time;
}

function defaultgroupname(members) {
  const names = members.slice(0, 3).map(displayname).join(", ");
  return cleanGroupName(
    members.length > 3 ? `${names} +${members.length - 3}` : names,
  );
}

async function leavegroup(id, lc, note = "left the group", options) {
  return withgrouplock(id, async () => {
    const group = await groups.read(id);
    if (!group || !group.members.includes(lc)) {
      groups.unindex(id, lc);
      return false;
    }
    group.members = group.members.filter((m) => m !== lc);
    if (group.lastRead) delete group.lastRead[lc];
    if (!group.members.length) {
      await groups.remove(id, options);
      groups.unindex(id, lc);
      return true;
    }
    if (group.owner === lc) group.owner = group.members[0];
    pushgroupmessage(group, { from: lc, message: note, system: true });
    await groups.write(group, options);
    groups.unindex(id, lc);
    return true;
  });
}

// Resume interrupted deletions after the group index and locks are ready.
for (const lc of deletingUsers) {
  const victim = await readuser(lc);
  if (victim) await finishaccountdeletion(lc, victim);
}

fastify.post("/api/groups", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const mylc = me.username.toLowerCase();
  const { name, members } = req.body || {};
  if (!Array.isArray(members) || members.length > GROUP_MAX_MEMBERS * 2)
    return reply
      .code(400)
      .send({ ok: false, error: "Pick who to add to the group." });
  const others = [
    ...new Set(
      members.map((m) => (typeof m === "string" ? m.trim().toLowerCase() : "")),
    ),
  ].filter((lc) => lc !== mylc);
  if (!others.length)
    return reply
      .code(400)
      .send({ ok: false, error: "Add at least one other person." });
  if (others.some((lc) => !isvalidusername(lc) || !usernames.has(lc)))
    return reply
      .code(404)
      .send({ ok: false, error: "One of those users doesn't exist." });
  if (others.length + 1 > GROUP_MAX_MEMBERS)
    return reply.code(400).send({
      ok: false,
      error: `Groups can have up to ${GROUP_MAX_MEMBERS} people.`,
    });
  const all = [mylc, ...others];
  return withuserslocked(all, async () => {
    if (!(await requireauth(req, reply))) return;
    if (all.some((lc) => deletingUsers.has(lc) || !usernames.has(lc)))
      return reply.code(404).send({
        ok: false,
        error: "One of those users doesn't exist.",
      });
    if (all.some((lc) => groups.groupsOf(lc).length >= GROUP_MAX_PER_USER))
      return reply.code(400).send({
        ok: false,
        error: "One of those users is in too many groups. Leave one first.",
      });
    const group = {
      id: await groups.newId(),
      name: cleanGroupName(name) || defaultgroupname(all),
      owner: mylc,
      members: all,
      createdAt: Date.now(),
      lastRead: {},
      messages: [],
    };
    group.lastRead[mylc] = pushgroupmessage(group, {
      from: mylc,
      message: "created the group",
      system: true,
    });
    return withgrouplock(group.id, async () => {
      await groups.write(group);
      for (const lc of all) groups.index(group.id, lc);
      reply.send({ ok: true, id: group.id, name: group.name });
    });
  });
});

fastify.get("/api/groups/:id", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const group = await groupformember(req.params.id, me.username.toLowerCase());
  if (!group) return groupnotfound(reply);
  const after = parseInt(req.query.after || "0", 10);
  reply.send(
    after ? messagesAfter(group.messages, after) : group.messages,
  );
});

fastify.get("/api/groups/:id/info", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const group = await groupformember(req.params.id, me.username.toLowerCase());
  if (!group) return groupnotfound(reply);
  reply.send({
    ok: true,
    id: group.id,
    name: group.name,
    owner: displayname(group.owner),
    members: group.members.map((lc) => ({
      username: displayname(lc),
      ...presence.status(lc),
    })),
  });
});

fastify.post("/api/groups/:id", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const { id } = req.params;
  const { message } = req.body || {};
  if (typeof message !== "string" || !message.trim())
    return reply
      .code(400)
      .send({ ok: false, error: "Empty or invalid message." });
  if (message.length > 3000)
    return reply
      .code(400)
      .send({ ok: false, error: "Message too long (max 3000 characters)." });
  if (!GROUP_ID.test(id)) return groupnotfound(reply);

  const mylc = me.username.toLowerCase();
  const sent = await withuserlock(mylc, () =>
    withgrouplock(id, async () => {
      const group = await groupformember(id, mylc);
      if (!group || !(await finduser(gettoken(req)))) return false;
      const time = pushgroupmessage(group, {
        from: mylc,
        message: message.trim(),
      });
      group.lastRead ??= {};
      group.lastRead[mylc] = time;
      await groups.write(group);
      return true;
    }),
  );
  if (!sent) return groupnotfound(reply);
  reply.send({ ok: true });
});

fastify.post("/api/groups/:id/read", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const { id } = req.params;
  if (!GROUP_ID.test(id)) return groupnotfound(reply);
  const mylc = me.username.toLowerCase();
  await withuserlock(mylc, () =>
    withgrouplock(id, async () => {
      if (!(await requireauth(req, reply))) return;
      const group = await groupformember(id, mylc);
      if (!group) return;
      const latest = group.messages.at(-1)?.time || 0;
      const requested = Number(req.body?.through);
      const through =
        Number.isFinite(requested) && requested >= 0
          ? Math.min(requested, latest)
          : latest;
      group.lastRead ??= {};
      if (through <= (group.lastRead[mylc] || 0)) return;
      group.lastRead[mylc] = through;
      await groups.write(group);
    }),
  );
  if (reply.sent) return;
  reply.send({ ok: true });
});

fastify.post("/api/groups/:id/members", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const { id } = req.params;
  if (!GROUP_ID.test(id)) return groupnotfound(reply);
  const lc = String(req.body?.username || "")
    .trim()
    .toLowerCase();
  if (!isvalidusername(lc) || !usernames.has(lc))
    return reply.code(404).send({ ok: false, error: "User not found." });

  const mylc = me.username.toLowerCase();
  const error = await withuserslocked([mylc, lc], () =>
    withgrouplock(id, async () => {
      if (!(await requireauth(req, reply))) return;
      if (deletingUsers.has(lc) || !usernames.has(lc)) return "missing";
      const group = await groupformember(id, mylc);
      if (!group) return "missing";
      if (group.members.includes(lc))
        return "That person is already in the group.";
      if (group.members.length >= GROUP_MAX_MEMBERS)
        return `Groups can have up to ${GROUP_MAX_MEMBERS} people.`;
      if (groups.groupsOf(lc).length >= GROUP_MAX_PER_USER)
        return "That person is in too many groups.";
      group.members.push(lc);
      pushgroupmessage(group, {
        from: mylc,
        message: `added ${displayname(lc)}`,
        system: true,
      });
      await groups.write(group);
      groups.index(id, lc);
      return null;
    }),
  );
  if (reply.sent) return;
  if (error === "missing") return groupnotfound(reply);
  if (error) return reply.code(400).send({ ok: false, error });
  reply.send({ ok: true });
});

fastify.post("/api/groups/:id/leave", async (req, reply) => {
  const me = await requireauth(req, reply);
  if (!me) return;
  const { id } = req.params;
  if (!GROUP_ID.test(id)) return groupnotfound(reply);
  const left = await withuserlock(me.username.toLowerCase(), async () => {
    if (!(await requireauth(req, reply))) return false;
    return leavegroup(id, me.username.toLowerCase());
  });
  if (reply.sent) return;
  if (!left) return groupnotfound(reply);
  reply.send({ ok: true });
});

// --- crax-gpt AI proxy (keeps the API key server-side) ---

const CRAX_GPT_KEY = process.env.CRAX_GPT_KEY || "";
const CRAX_GPT_BASE = (
  process.env.CRAX_GPT_BASE_URL || "https://gpt.crax.lol/v1"
).replace(/\/+$/, "");
const AI_CHAT_MODELS = new Set((process.env.AI_CHAT_MODELS ?? "claude-haiku-5-5,gpt-6-luna")
  .split(",").map(id => id.trim()).filter(Boolean));
const CRAX_GPT_MODEL = process.env.CRAX_GPT_MODEL || "";
const AI_MODELS_TIMEOUT_MS = 15 * 1000;
// A game page is rewritten to opaque relay URLs only when it fits in memory.
const MAX_HTML_REWRITE_BYTES = 2 * 1024 * 1024;
const AI_CHAT_TIMEOUT_MS = 5 * 60 * 1000;

// Anonymous AI is allowed by default (AI_REQUIRE_LOGIN=true opts into a login
// gate). These caps bound what one visitor can spend without an account:
// total prompt text per chat request and concurrent upstream requests.
const AI_MAX_TEXT_CHARS = 200_000;
const AI_MAX_CONCURRENT_PER_IP = 3;
const AI_MAX_CONCURRENT = 24;

// The provider's model list changes over time, so it is cached briefly instead
// of being pinned in code or re-fetched for every chat request.
const AI_MODEL_CACHE_TTL_MS = 10 * 60 * 1000;
const aiactive = new Map(); // client ip -> in-flight upstream requests
let aiactiveTotal = 0;

function acquireAiSlot(ip) {
  if (aiactiveTotal >= AI_MAX_CONCURRENT) return false;
  if ((aiactive.get(ip) || 0) >= AI_MAX_CONCURRENT_PER_IP) return false;
  aiactive.set(ip, (aiactive.get(ip) || 0) + 1);
  aiactiveTotal++;
  return true;
}

function releaseAiSlot(ip) {
  const n = (aiactive.get(ip) || 1) - 1;
  if (n <= 0) aiactive.delete(ip);
  else aiactive.set(ip, n);
  if (aiactiveTotal > 0) aiactiveTotal--;
}

// Characters of user-visible text in a chat request, ignoring base64 image
// parts (those are bounded by the 20 MB body limit and the client trimmer).
function chatTextSize(messages) {
  let total = 0;
  for (const message of messages) {
    if (typeof message.content === "string") {
      total += message.content.length;
      continue;
    }
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (typeof part?.text === "string") total += part.text.length;
      }
    }
  }
  return total;
}

function isTimeoutError(error) {
  return (
    error && (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

async function readAiResponse(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: text.slice(0, 500) } };
  }
}

function upstreamerror(data, res) {
  return (
    (data.error && (data.error.message || data.error.code)) ||
    `Upstream ${res.status}`
  );
}

// 401/403/429/5xx from an upstream are our problem, not the caller's
function isupstreamfault(status) {
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

// An upstream 401/403 means the server key or config is wrong. Passing it on
// would look like the user's own session expired, so it becomes a 502.
function sendUpstreamError(reply, res, data, label, service = "AI service") {
  const detail = upstreamerror(data, res);
  if (res.status === 401 || res.status === 403) {
    const code = data && data.error && data.error.code;
    console.error(
      `[${label}] upstream rejected our credentials (${res.status})${
        code === "read_only_key"
          ? " — CRAX_GPT_KEY is read-only; generation needs a read+write key"
          : ""
      }:`,
      detail,
    );
    return reply.code(502).send({
      ok: false,
      error: `${service} misconfigured on this server. Please try again later.`,
    });
  }
  if (res.status === 429 || res.status === 503) {
    const retry = res.headers?.get?.("retry-after");
    const httpDate = retry?.endsWith(" GMT") && new Date(retry).toUTCString() === retry;
    if (httpDate || /^\d+$/.test(retry)) reply.header("Retry-After", retry);
  }
  if (res.status === 429) {
    return reply.code(429).send({
      ok: false,
      error: `${service} is busy right now. Please try again in a moment.`,
    });
  }
  if (res.status >= 500) {
    console.error(`[${label}] upstream ${res.status}:`, detail);
    return reply.code(502).send({
      ok: false,
      error: `${service} had a problem. Please try again.`,
    });
  }
  return reply.code(res.status).send({ ok: false, error: detail });
}

function sendUpstreamFailure(reply, error, label, service = "the AI service") {
  console.error(`[${label}] error:`, error);
  if (isTimeoutError(error))
    return reply.code(504).send({
      ok: false,
      error: `The request to ${service} timed out. Please try again.`,
    });
  return reply.code(502).send({
    ok: false,
    error: `Could not reach ${service}. Please try again.`,
  });
}

function aiModelId(entry) {
  if (typeof entry === "string") return entry;
  return entry && typeof entry.id === "string" ? entry.id : "";
}

function aiDefaultModel(models, preferred) {
  if (models.some((model) => aiModelId(model) === preferred)) return preferred;
  const first = models.find((model) => aiModelId(model));
  return first ? aiModelId(first) : "";
}

let aiModelCache = null; // last successful /models response
let aiModelInflight = null;

// Fetches and caches the provider's model list. A stale list beats a hard
// failure, so a brief provider outage doesn't disable AI entirely.
async function aiModelCatalog() {
  if (aiModelCache && Date.now() - aiModelCache.at < AI_MODEL_CACHE_TTL_MS)
    return aiModelCache;
  if (aiModelInflight) return aiModelInflight;
  aiModelInflight = (async () => {
    try {
      const res = await fetch(`${CRAX_GPT_BASE}/models`, {
        headers: { Authorization: `Bearer ${CRAX_GPT_KEY}` },
        signal: AbortSignal.timeout(AI_MODELS_TIMEOUT_MS),
      });
      const data = await readAiResponse(res);
      if (!res.ok) {
        const error = new Error(upstreamerror(data, res));
        error.status = res.status;
        error.headers = res.headers;
        error.data = data;
        throw error;
      }
      if (!Array.isArray(data?.data) || !data.data.some(aiModelId))
        throw new Error("The provider returned an invalid AI model list.");
      const models = data.data.filter((model) =>
        AI_CHAT_MODELS.has(aiModelId(model)),
      );
      aiModelCache = {
        at: Date.now(),
        data: models,
        default_model: aiDefaultModel(models, CRAX_GPT_MODEL),
        default_image_model: "",
      };
      return aiModelCache;
    } catch (error) {
      if (aiModelCache) {
        console.warn(
          "[ai models] refresh failed, serving cached list:",
          error.message,
        );
        return aiModelCache;
      }
      throw error;
    } finally {
      aiModelInflight = null;
    }
  })();
  return aiModelInflight;
}

// Sends the error and returns false when AI is unavailable to this request.
async function aiallowed(req, reply) {
  if (!CRAX_GPT_KEY) {
    reply
      .code(503)
      .send({ ok: false, error: "AI is not configured on this server." });
    return false;
  }
  if (process.env.AI_REQUIRE_LOGIN === "true" && !(await requireauth(req, reply)))
    return false;
  return true;
}

if (!CRAX_GPT_KEY) {
  console.warn(
    "[ai] CRAX_GPT_KEY is not set — /api/ai/* endpoints will return 503. Set it in .env to enable AI.",
  );
}

// Streaming responses are piped straight through.
fastify.post(
  "/api/ai/chat",
  { bodyLimit: 20 * 1024 * 1024 },
  async (req, reply) => {
    if (!(await aiallowed(req, reply))) return;
    const abort = new AbortController();
    const stop = () => {
      if (!reply.raw.writableFinished) abort.abort();
    };
    reply.raw.once("close", stop);
    try {
      const { messages, stream, model, include_reasoning } = req.body || {};
      if (
        !Array.isArray(messages) ||
        messages.length === 0 ||
        messages.length > 200 ||
        messages.some(
          (message) =>
            !message ||
            typeof message !== "object" ||
            !["system", "developer", "user", "assistant", "tool"].includes(
              message.role,
            ) ||
            (typeof message.content !== "string" &&
              !Array.isArray(message.content)),
        )
      ) {
        return reply
          .code(400)
          .send({ ok: false, error: "messages must be a non-empty array." });
      }
      if (chatTextSize(messages) > AI_MAX_TEXT_CHARS)
        return reply.code(413).send({
          ok: false,
          error: `Message text is too large (max ${AI_MAX_TEXT_CHARS.toLocaleString("en-US")} characters).`,
        });
      if (
        (model !== undefined &&
          (typeof model !== "string" || model.length > 200)) ||
        (stream !== undefined && typeof stream !== "boolean")
      )
        return reply
          .code(400)
          .send({ ok: false, error: "Invalid model or stream option." });
      if (model && !AI_CHAT_MODELS.has(model))
        return reply.code(400).send({ ok: false, error: "Unsupported AI model." });
      const chosen = model || (await aiModelCatalog()).default_model;
      if (!chosen)
        return reply.code(503).send({
          ok: false,
          error:
            "No AI models are available right now. Please try again later.",
        });
      const payload = {
        model: chosen,
        messages,
        // The provider streams by default, so non-stream callers must opt out
        // explicitly or they receive an SSE body.
        stream: stream === true,
        ...(include_reasoning === true ? { include_reasoning: true } : {}),
      };
      const res = await fetch(`${CRAX_GPT_BASE}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${CRAX_GPT_KEY}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([
          abort.signal,
          AbortSignal.timeout(AI_CHAT_TIMEOUT_MS),
        ]),
      });

      if (stream === true) {
        if (!res.ok) {
          const data = await readAiResponse(res);
          return sendUpstreamError(reply, res, data, "ai chat");
        }
        reply.hijack();
        reply.raw.writeHead(res.status, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        if (!res.body) {
          reply.raw.end();
          return;
        }
        try {
          await pipeline(Readable.fromWeb(res.body), reply.raw);
        } catch (error) {
          if (!abort.signal.aborted)
            console.warn("[ai] stream interrupted:", error.message);
        }
        return;
      }

      const data = await readAiResponse(res);
      if (!res.ok) return sendUpstreamError(reply, res, data, "ai chat");
      reply.send(data);
    } catch (e) {
      if (!reply.raw.destroyed && !reply.sent)
        sendUpstreamFailure(reply, e, "ai chat");
    } finally {
      reply.raw.removeListener("close", stop);
    }
  },
);

fastify.get("/api/ai/models", async (req, reply) => {
  if (!(await aiallowed(req, reply))) return;
  try {
    const catalog = await aiModelCatalog();
    reply.send({
      ok: true,
      data: catalog.data,
      default_model: catalog.default_model,
      default_image_model: catalog.default_image_model,
    });
  } catch (e) {
    if (e && e.status)
      return sendUpstreamError(
        reply,
        { status: e.status, headers: e.headers },
        e.data || {},
        "ai models",
      );
    sendUpstreamFailure(reply, e, "ai models");
  }
});

fastify.post("/api/ai/images", async (req, reply) => {
  if (!(await aiallowed(req, reply))) return;
  return reply.code(400).send({ ok: false, error: "Image generation is unavailable." });
});

// --- tmdb passthrough (GET only, keeps the key out of client code) ---
const TMDB_KEY = process.env.TMDB_API_KEY || "";
const TMDB_BASE = (
  process.env.TMDB_BASE_URL || "https://api.themoviedb.org/3"
).replace(/\/+$/, "");
const tmdb = createTmdbClient();

if (!TMDB_KEY) {
  console.warn(
    "[tmdb] TMDB_API_KEY is not set - /api/tmdb/* will return 503 and movie search is disabled.",
  );
}

fastify.get("/api/tmdb/*", async (req, reply) => {
  if (!TMDB_KEY)
    return reply
      .code(503)
      .send({ ok: false, error: "Movies search not configured." });

  let url;
  try {
    url = new URL(`${TMDB_BASE}/${req.params["*"]}`);
  } catch {
    url = null;
  }
  // ".." segments must not climb out of the API base path
  const basepath = new URL(TMDB_BASE).pathname.replace(/\/+$/, "");
  if (!url || !url.pathname.startsWith(basepath + "/"))
    return reply.code(400).send({ ok: false, error: "Invalid TMDB path." });
  // forward the caller's query, but always with our api_key
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query)) {
    if (k === "api_key" || typeof v !== "string") continue;
    params.set(k, v);
  }
  params.set("api_key", TMDB_KEY);
  url.search = params.toString();

  try {
    const res = await tmdb.request(url, url.pathname.slice(basepath.length + 1));
    const data = res.data;
    if (isupstreamfault(res.status))
      return sendUpstreamError(reply, res, data, "tmdb", "Movies search");
    if (res.prepared) {
      reply.header("X-TMDB-Cache", res.cache);
      return sendJson(req, reply, res.prepared, "public, max-age=300");
    }
    // don't let browsers cache upstream errors such as 404s
    // or responses that depend on a session/query outside the public allowlist.
    return reply.code(res.status).send(data);
  } catch (e) {
    if (e.code === "TMDB_BUSY")
      return reply.header("Retry-After", "1").code(503).send({ ok: false, error: "Movies search is busy. Please try again shortly." });
    sendUpstreamFailure(reply, e, "tmdb", "TMDB");
  }
});

fastify.get("/recover", (_req, reply) => reply.redirect("/recover.html", 302));
fastify.get("/sw-recover", (_req, reply) =>
  reply.redirect("/recover.html", 302),
);

fastify.addHook("onSend", async (req, reply, payload) => {
  const path = req.url.split("?")[0];

  if (reply.statusCode >= 400) {
    reply.header("Cache-Control", "no-store").header("CDN-Cache-Control", "no-store");
    return payload;
  }

  // Threaded games need an isolated top-level player, including its proxy frames.
  if (path === "/load.html" && new URL(req.url, "http://localhost").searchParams.get("isolated") === "1") {
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    reply.header("Cross-Origin-Embedder-Policy", "require-corp");
  }

  // A path-only pull-zone cache would otherwise reuse one search, cover or script version.
  if (bunnyDelivery(req) && req.url.includes("?")) {
    reply.header("CDN-Cache-Control", "no-store");
    const control = String(reply.getHeader("Cache-Control") || "");
    if (!control.includes("no-store")) reply.header("Cache-Control", "private, no-cache");
  } else if (path === "/v/w.js" || path === "/register-sw.js") {
    reply.header("Cache-Control", "no-store");
  } else if (path.startsWith("/assets/games/")) {
    // game builds are large (30MB+ Unity wasm) and rarely change. The page
    // itself can be 34MB, so keeping it in the browser's cache for a day
    // saves pulling all of it from the origin on every visit. The
    // stale-while-revalidate window means an updated game still lands on the
    // next load.
    if (/\.html?$/i.test(path)) {
      reply.header(
        "Cache-Control",
        "public, max-age=86400, stale-while-revalidate=604800",
      );
    } else {
      reply.header(
        "Cache-Control",
        "public, max-age=604800, stale-while-revalidate=86400",
      );
    }
  } else if (/^\/v\/(?:c|r|t1|t2)\//.test(path)) {
    // Proxy engine bundles. The client asks for them with a ?v= that changes
    // with the serve-time patches (PROXY_ENGINE_VERSION in
    // scramjet-init.js). An unversioned URL is still requested by clients that
    // cached the old bundle, so it must never be stored: Cloudflare's Browser
    // Cache TTL rewrites max-age and would otherwise hand out a pre-patch
    // copy for hours.
    reply.header(
      "Cache-Control",
      /[?&]v=/.test(req.url)
        ? "public, max-age=31536000, immutable"
        : "no-store",
    );
  } else if (
    path === "/js/movie-proxy-client.js.v2.js" ||
    path === "/js/movie-sources.js.v2.js"
  ) {
    // Query strings do not vary a pull-zone cache key; keep these dynamic
    // movie scripts uncached so old copies cannot pin clients to an old route.
    reply.header("Cache-Control", "no-store");
  } else if (
    !String(reply.getHeader("Cache-Control") || "").includes("no-store") &&
    String(reply.getHeader("content-type") || "").includes("text/html")
  ) {
    reply.header("Cache-Control", "no-cache");
  } else if (path.startsWith("/css/") || path.startsWith("/js/")) {
    // A ?v= stamp changes whenever its file does (`pnpm stamp`, checked by
    // tests/asset-stamps.test.js), so a stamped URL never has to be asked
    // for again. Unstamped and failed requests keep the short cache.
    const stamped =
      /[?&]v=/.test(req.url) &&
      (reply.statusCode === 200 || reply.statusCode === 304);
    reply.header(
      "Cache-Control",
      stamped
        ? "public, max-age=31536000, immutable"
        : "public, max-age=600, stale-while-revalidate=604800",
    );
  } else if (path.startsWith("/assets/data/")) {
    reply.header(
      "Cache-Control",
      "public, max-age=300, stale-while-revalidate=86400",
    );
  } else if (
    path.startsWith("/assets/images/") ||
    path.startsWith("/assets/fonts/")
  ) {
    reply.header(
      "Cache-Control",
      "public, max-age=86400, stale-while-revalidate=604800",
    );
  }

  const brotliTypes = {
    ".wasm.br": "application/wasm",
    ".framework.js.br": "application/javascript",
    ".data.br": "application/octet-stream",
  };
  for (const [ext, mime] of Object.entries(brotliTypes)) {
    if (path.endsWith(ext)) {
      reply.header("Content-Type", mime).header("Content-Encoding", "br");
      break;
    }
  }
  if (path.endsWith(".loader.js"))
    reply.header("Content-Type", "application/javascript");
  if (path.endsWith(".wasm")) reply.header("Content-Type", "application/wasm");

  // match the path only, so a query string can't add CORS headers to /api/*
  if (/^\/v\/(?:c|r|t1|t2)\//.test(path)) {
    reply.header("Cross-Origin-Resource-Policy", "cross-origin");
    reply.header("Access-Control-Allow-Origin", "*");
  }

  // Show the pages an opaque relay URL: a game page should not advertise
  // which CDN it pulls from. Only game HTML pages small enough to hold in
  // memory are rewritten; site shell pages never carry relay URLs.
  const contenttype = String(reply.getHeader("content-type") || "");
  if (
    path.startsWith("/assets/games/") &&
    contenttype.includes("text/html") &&
    payload &&
    typeof payload.pipe === "function"
  ) {
    const size = Number(reply.getHeader("content-length") || 0);
    if (size > 0 && size <= MAX_HTML_REWRITE_BYTES) {
      const chunks = [];
      // A HEAD request gets an empty string stream (Readable.from("")), and
      // Buffer.concat() refuses a string chunk - that turned every HEAD on a
      // page into a 500. Coerce instead of pushing the raw chunk.
      for await (const chunk of payload) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const text = body.toString("utf8");
      if (text.includes("/game-assets/m/")) {
        const rewritten = Buffer.from(rewriteAssetUrls(text), "utf8");
        reply.removeHeader("content-length");
        reply.header("content-length", rewritten.length);
        return rewritten;
      }
      return body;
    }
  }

  return payload;
});

// --- serve-time patches for pinned proxy dependencies ---
// Replaces one minified snippet; warns instead of failing if the dependency
// version changed and the snippet is gone.
function patchsource(raw, broken, fixed, label) {
  if (!raw.includes(broken)) {
    console.warn(
      `[scramjet-patch] ${label} pattern not found; shipping it unpatched (did the dependency version change?)`,
    );
    return raw;
  }
  return raw.split(broken).join(fixed);
}

// Cloudflare caches by file extension, and .mjs is not on its default list, so
// both transports were fetched from the origin for every cold client even
// though they are immutable. These .js aliases serve the identical module from
// a path the edge caches; the .mjs routes stay for anything already using them.
function sendtransport(reply, source) {
  reply
    .header("Cache-Control", "public, max-age=31536000, immutable")
    .header("CDN-Cache-Control", "public, max-age=31536000")
    .type("application/javascript")
    .send(source);
}

// Epoxy 3.0.1 iterates headers with for..of, but BareHeaders is a plain object.
let patchedepoxy = null;
function epoxytransport() {
  if (!patchedepoxy) {
    const raw = readFileSync(join(epoxypath, "index.mjs"), "utf8");
    patchedepoxy = raw.replace(
      "for (let [key, value] of headers) {",
      'for (let [key, value] of (headers != null && typeof headers[Symbol.iterator] === "function" ? headers : Object.entries(headers || {}))) {',
    );
  }
  return patchedepoxy;
}

fastify.get("/v/t1/index.js", (_req, reply) =>
  sendtransport(reply, epoxytransport()),
);

// libcurl 2.0.5 pools Wisp sockets at module scope. Releasing the last client
// must evict its connection synchronously, before another launch can reuse it.
function releaseLibcurl(client, clients, connections) {
  client.disposed = true;
  if (!clients.delete(client)) return;
  const session = client.session;
  client.session = null;
  client.ready = false;
  const socket = connections[client.wisp];
  if (socket && ![...clients].some(other => other.wisp === client.wisp)) {
    delete connections[client.wisp];
    socket.ws.close();
  }
  if (!session) return;
  // curl schedules handle removal after its callbacks. Let those handles drain
  // before freeing the WASM session and stopping its event loop.
  function dispose() {
    clearInterval(session.event_loop);
    session.close();
  }
  if (!session.requests_list.length) return dispose();
  const remove = session.remove_request_now.bind(session);
  session.remove_request_now = handle => {
    remove(handle);
    if (!session.requests_list.length) dispose();
  };
}

let libcurltransport = null;
fastify.get("/v/t2/index.js", (_req, reply) => {
  if (!libcurltransport) {
    let raw = readFileSync(join(libcurlPath, "index.mjs"), "utf8");
    raw = patchsource(raw, "delete _wisp_connections[this.real_url];",
      "if (_wisp_connections[this.real_url] === this.connection) delete _wisp_connections[this.real_url];",
      "libcurl late socket close");
    raw = patchsource(raw, "libcurl.set_websocket(this.wisp);",
      "if (this.disposed) return; liveClients.add(this); libcurl.set_websocket(this.wisp);",
      "libcurl session lifetime");
    libcurltransport = raw + `\nconst liveClients = new Set();
      ${releaseLibcurl.toString()}
      LibcurlClient.prototype.close = function () {
        releaseLibcurl(this, liveClients, libcurl.wisp.wisp_connections);
      };`;
  }
  sendtransport(reply, libcurltransport);
});

// The pinned engine calls these APIs before it can send a request on older Safari.
const legacybrowsercompat =
  "(()=>{" +
  'if(typeof Object.hasOwn!=="function"){' +
  'Object.defineProperty(Object,"hasOwn",{value:function(o,p){return Object.prototype.hasOwnProperty.call(o,p)},writable:true,configurable:true})}' +
  'if(typeof URL!=="undefined"&&typeof URL.canParse!=="function"){' +
  'Object.defineProperty(URL,"canParse",{value:function(url,base){try{if(base===undefined)new URL(url);else new URL(url,base);return true}catch(e){return false}},writable:true,configurable:true})}' +
  'if(typeof BroadcastChannel==="undefined"){' +
  "var B=function(){};" +
  "B.prototype.postMessage=function(){};" +
  "B.prototype.close=function(){};" +
  "B.prototype.addEventListener=function(){};" +
  "B.prototype.removeEventListener=function(){};" +
  "globalThis.BroadcastChannel=B}" +
  "})();\n";

function stripSourceMap(source) {
  return source.replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/, "");
}

let scramjetwasm = null;
fastify.get("/v/c/core.wasm", (_req, reply) => {
  if (!scramjetwasm) scramjetwasm = readFileSync(join(scramjetPath, "scramjet.wasm"));
  reply.type("application/wasm").send(scramjetwasm);
});

let patchedscramjetcore = null;
fastify.get("/v/c/core.js", (_req, reply) => {
  if (!patchedscramjetcore) {
    let raw = readFileSync(join(scramjetPath, "scramjet.js"), "utf8");

    // Scoped regexp modifiers are too new for Safari and older Firefox.
    raw = patchsource(raw, "(?i:url)", "[uU][rR][lL]", "CSS regexp compatibility");

    // A new iframe has no previous navigation, but still has an embedding
    // referrer. Keep native no-referrer decisions and strip cross-origin paths.
    raw = patchsource(
      raw,
      'e.Trap("Document.prototype.referrer",{get(){if(!e.history||e.history.length<2)return"";',
      'e.Trap("Document.prototype.referrer",{get(a){if(!e.history||e.history.length<2){let t=a.get();if(!t)return"";try{return(0,s.tV)(new n.xP(e.unrewriteUrl(t)),e.url,"strict-origin-when-cross-origin")}catch{return""}}',
      "document.ts initial iframe referrer",
    );

    // Compile the wrapper with ordinary Function, even when the requested
    // constructor is async/generator: calling those wrappers returns an object.
    raw = patchsource(
      raw,
      "e.return(e.fn(n)())",
      'e.return(t.natives.call("Function",null,n)())',
      "function.ts async/generator constructors",
    );

    // Reuse the wrapper for repeated registrations and match capture on remove,
    // as native EventTarget does. Distinct wrappers defeat browser deduplication.
    raw = patchsource(
      raw,
      "let r=t.args[1],i=a(r);t.args[1]=i;let n=e.eventcallbacks.get(t.this);(n||=[]).push({event:t.args[0],originalCallback:r,proxiedCallback:i}),e.eventcallbacks.set(t.this,n)",
      'let r=t.args[1],c=typeof t.args[2]==="boolean"?t.args[2]:!!t.args[2]?.capture,n=e.eventcallbacks.get(t.this)||[],o=n.find(e=>e.event===t.args[0]&&e.originalCallback===r&&e.capture===c),i=o?o.proxiedCallback:a(r);t.args[1]=i;if(!o)n.push({event:t.args[0],originalCallback:r,proxiedCallback:i,capture:c});e.eventcallbacks.set(t.this,n)',
      "event.ts duplicate listener",
    );
    raw = patchsource(
      raw,
      "let i=r.findIndex(e=>e.event===t.args[0]&&e.originalCallback===t.args[1]);",
      'let c=typeof t.args[2]==="boolean"?t.args[2]:!!t.args[2]?.capture,i=r.findIndex(e=>e.event===t.args[0]&&e.originalCallback===t.args[1]&&e.capture===c);',
      "event.ts capture removal",
    );

    // history.replaceState(state, title) without a url became a navigation to
    // "/undefined". Fixed upstream in scramjet@98c1864 but never published.
    raw = patchsource(
      raw,
      "s=(0,n.Qf)(t.args[2]);",
      "s=t.args[2]?(0,n.Qf)(t.args[2]):void 0;",
      "history.ts undefined-url",
    );

    // Rewritten resources can never match their original SRI hash, so remove
    // integrity attributes instead of emptying them (an empty attribute still
    // failed on discord.com).
    raw = patchsource(
      raw,
      '{fn:()=>"",integrity:["script","link"]}',
      '{fn:()=>null,integrity:["script","link"]}',
      "htmlRules integrity",
    );

    // Same for fetch(url, { integrity }) calls.
    const fetchrewrite =
      "let r=(0,n.Qf)(t.args[0]);t.args[0]=e.rewriteUrl(r,s(t.args[1]))";
    raw = patchsource(
      raw,
      fetchrewrite,
      fetchrewrite +
        ';if(t.args[1]&&t.args[1].integrity)t.args[1]={...t.args[1],integrity:""}',
      "fetch()/Request() rewrite",
    );

    // And for `Link: <url>; rel=preload; integrity=...` response headers, which
    // is what actually broke discord.com's CSS.
    raw = patchsource(
      raw,
      'A.replace(/<([^>]+)>/gi,(e,t)=>`<${(0,i.Oy)(t,l,c)}>`));s.set("link",t)}',
      'A.replace(/<([^>]+)>/gi,(e,t)=>`<${(0,i.Oy)(t,l,c)}>`).replace(/;\\s*integrity\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^;,]*)/gi,""));s.set("link",t)}',
      "Link-header rewrite",
    );

    // Blob/data URLs can arrive percent-encoded (blob%3Ahttps%3A...), miss the
    // literal "blob:" check and 404 against our origin (seen on Bing, GitHub).
    raw = patchsource(
      raw,
      'c=t.rawUrl.pathname.substring(e.context.prefix.pathname.length);c.startsWith("blob:")?(',
      'c=t.rawUrl.pathname.substring(e.context.prefix.pathname.length);if(/^(blob|data)%3a/i.test(c))try{c=decodeURIComponent(c)}catch(_){}c.startsWith("blob:")?(',
      "blob/data path",
    );

    // Aetheris-served games are proxied as well (see load.js), so the page's
    // own requests reach the multiplayer/SDK servers through wisp. scramjet
    // refuses any fetch whose target is the proxy's own origin, which is
    // exactly what a local game page is. The frame hook in
    // public/js/scramjet-init.js answers those requests from the page itself,
    // so the transport never dials our public host; dropping the guard only
    // lets the virtual origin match the real one.
    raw = patchsource(
      raw,
      'if(u.origin===new i.xP(e.rawUrl).origin)throw new i.$D("attempted to fetch from same origin - this means the site has obtained a reference to the real origin, aborting");',
      "",
      "fetch/parse.ts same-origin guard",
    );

    // A synchronous XHR never reaches the service worker, so a rewritten
    // /~/sj/ URL can never answer one. Some games depend on it: 1games' GM SDK
    // fetches its keysigned verification signature that way and locks the game
    // ("Game is locked: Get Veryfied Signature is not called") when it fails,
    // and Unity's lazy/streaming file loader uses sync HEAD/GET too. The pinned
    // bundle also guards the path with the non-existent client.getFlag(), so
    // send() threw a TypeError first.
    //
    // For every sync request, resolve the real absolute URL (rewrite then
    // unrewrite keeps the query and applies the document/base URL) and send it
    // natively instead of through the proxy. A remote proxied page must never
    // reach our own origin that way: those requests stay rewritten and keep the
    // old ignore-and-warn behaviour. An aetheris-served game is the exception -
    // our origin is its actual static host.
    raw = patchsource(
      raw,
      'e.Proxy("XMLHttpRequest.prototype.open",{apply(t){t.args[1]&&(t.args[1]=e.rewriteUrl(t.args[1])),void 0===t.args[2]&&(t.args[2]=!0),t.this[i]=t.args}})',
      'e.Proxy("XMLHttpRequest.prototype.open",{apply(t){if(t.args[1]){if(t.args[2]===!1){let u=t.args[1];try{u=e.unrewriteUrl(e.rewriteUrl(u))}catch(_){}if((""+u).indexOf(self.location.origin+"/")===0&&e.url.origin!==self.location.origin)u=e.rewriteUrl(t.args[1]);t.args[1]=u}else t.args[1]=e.rewriteUrl(t.args[1])}void 0===t.args[2]&&(t.args[2]=!0),t.this[i]=t.args}})',
      "xmlhttprequest.ts sync open",
    );
    raw = patchsource(
      raw,
      'if(!e.getFlag("syncxhr"))return console.warn("ignoring request - sync xhr disabled in flags"),t.return(void 0);',
      'if(!e.flagEnabled("syncxhr")&&(!s[1]||(""+s[1]).indexOf(e.context.prefix.href)===0))return console.warn("ignoring request - sync xhr disabled in flags"),t.return(void 0);if(!e.flagEnabled("syncxhr"))return;',
      "xmlhttprequest.ts sync xhr flag",
    );

    // The runtime base used to rewrite URLs a script builds (s.src = "./x")
    // resolved a relative <base href> against the origin, not the document
    // URL, so everything landed on the site root. Pages at a subdirectory
    // only worked while they were loaded directly; our proxied games live at
    // /assets/games/<game>/, and 2v2.io sets <base href="./">.
    raw = patchsource(
      raw,
      "return new g.xP(t,r.url.origin)",
      "return new g.xP(t,r.url)",
      "snapshot.ts relative base href",
    );

    // The four fixes below are unpublished upstream commits newer than the
    // pinned 2.0.67-alpha.2 release, ported to the minified bundle.

    // HTMLAnchorElement.prototype.toString() serializes the anchor's
    // underlying (still rewritten) href, so stringifying a link leaked the
    // /~/sj/ proxy URL. Upstream scramjet@591ca35.
    raw = patchsource(
      raw,
      'e.Trap(["HTMLIFrameElement.prototype.contentWindow",',
      'e.Proxy("HTMLAnchorElement.prototype.toString",{apply(t){let r=t.call();if(!r)return r;return t.return((0,l.v2)(r,e.context))}}),e.Trap(["HTMLIFrameElement.prototype.contentWindow",',
      "element.ts anchor toString",
    );

    // img.currentSrc had no trap and returned the rewritten URL. Upstream
    // scramjet@d5bea53.
    raw = patchsource(
      raw,
      'for(let t of["protocol","hash","host","hostname","origin","pathname","port","search"])for(let r in f){',
      'e.Trap("HTMLImageElement.prototype.currentSrc",{get(t){let r=t.get();return r?(0,l.v2)(r,e.context):r}});for(let t of["protocol","hash","host","hostname","origin","pathname","port","search"])for(let r in f){',
      "element.ts img currentSrc",
    );

    // tryset() only recognized raw Location instances, but the rewriter hands
    // it the location proxy, so `location = url` assignments silently did
    // nothing. Upstream scramjet@8cfd0c5.
    raw = patchsource(
      raw,
      "value:function(r,i,n){return r instanceof t.Location&&(e.locationProxy.href=n,!0)}",
      "value:function(r,i,n){return e.box.locations.has(r)&&(r.href=n,!0)}",
      "wrap.ts tryset location",
    );

    // The URL rewriter calls String.prototype.startsWith on every URL, so a
    // page patching startsWith (fingerprinting scripts do) corrupts rewriting
    // globally. Take a pristine bound copy at snapshot time and route every
    // check in the rewriter through it. Upstream scramjet@e9ff92d.
    raw = patchsource(
      raw,
      "z$:()=>b});let i=globalThis.String,",
      "z$:()=>b,AeSw:()=>AeSw});let AeSw=globalThis.Function.prototype.call.bind(globalThis.String.prototype.startsWith),i=globalThis.String,",
      "snapshot.ts String.startsWith",
    );
    for (const [i, [broken, fixed]] of [
      [
        'function c(e,t,r,o){if((e=(0,s.Qf)(e)).startsWith("javascript:"))',
        'function c(e,t,r,o){if((0,s.AeSw)(e=(0,s.Qf)(e),"javascript:"))',
      ],
      [
        'if(e.startsWith("blob:"))return t.prefix.href+e;',
        'if((0,s.AeSw)(e,"blob:"))return t.prefix.href+e;',
      ],
      [
        'if(e.startsWith("data:")){if(e.length+t.prefix.href.length+1024>2097152)',
        'if((0,s.AeSw)(e,"data:")){if(e.length+t.prefix.href.length+1024>2097152)',
      ],
      [
        'l.some(e=>e.toLowerCase().startsWith("charset="))',
        'l.some(e=>(0,s.AeSw)(e.toLowerCase(),"charset="))',
      ],
      [
        'if(e.startsWith("mailto:")||e.startsWith("about:"))return e;let i=r.base.href;i.startsWith("about:")&&',
        'if((0,s.AeSw)(e,"mailto:")||(0,s.AeSw)(e,"about:"))return e;let i=r.base.href;(0,s.AeSw)(i,"about:")&&',
      ],
      [
        'function h(e,t){if((e=(0,s.Qf)(e)).startsWith("javascript:")||e.startsWith("blob:"))',
        'function h(e,t){if((0,s.AeSw)(e=(0,s.Qf)(e),"javascript:")||(0,s.AeSw)(e,"blob:"))',
      ],
      [
        'if(e.startsWith(t.prefix.href+"blob:"))return e.substring(t.prefix.href.length);',
        'if((0,s.AeSw)(e,t.prefix.href+"blob:"))return e.substring(t.prefix.href.length);',
      ],
      [
        'if(e.startsWith(t.prefix.href+"data:"))return e.substring(t.prefix.href.length);',
        'if((0,s.AeSw)(e,t.prefix.href+"data:"))return e.substring(t.prefix.href.length);',
      ],
      [
        'if(e.startsWith("mailto:")||e.startsWith("about:"))return e;else{',
        'if((0,s.AeSw)(e,"mailto:")||(0,s.AeSw)(e,"about:"))return e;else{',
      ],
      [
        'if(!(e.startsWith("http:")||e.startsWith("https:")))',
        'if(!((0,s.AeSw)(e,"http:")||(0,s.AeSw)(e,"https:")))',
      ],
      [
        "if(!r.href.startsWith(t.prefix.href))",
        "if(!(0,s.AeSw)(r.href,t.prefix.href))",
      ],
    ].entries()) {
      raw = patchsource(raw, broken, fixed, "url.ts startsWith [" + i + "]");
    }

    // A detached window or a frame still at the bare proxy prefix can
    // decode to an empty location. Keep a valid opaque URL for flag lookups.
    raw = patchsource(
      raw,
      "get url(){return new g.xP(this.unrewriteUrl(this.global.location.href))}",
      'get url(){return new g.xP(this.unrewriteUrl(this.global.location.href)||"about:blank")}',
      "empty frame location",
    );
    // Dynamic imports accept URL objects and import-map names. Resolve only
    // URL-like specifiers, and decode proxy URLs before encoding them once.
    raw = patchsource(
      raw,
      'value:function(t,n){let s=new i.xP(n,t).href;return n.includes(":")||n.startsWith("/")||n.startsWith(".")||n.startsWith("..")?r(e.rewriteUrl(s,{isModule:!0})):r(n)}',
      `value:async function(t,n){
        n=(0,i.Qf)(n);
        if(!/^(?:[a-z][a-z0-9+.-]*:|\\/|\\.\\.?\\/)/i.test(n))return r(n);
        let target;
        try{target=new i.xP(n)}
        catch{
          let base;
          try{base=new i.xP(e.unrewriteUrl(t||""))}
          catch{base=e.meta.base}
          target=new i.xP(n,base);
        }
        return r(e.rewriteUrl(e.unrewriteUrl(target.href),{isModule:!0}))
      }`,
      "dynamic module URL resolution",
    );
    // URL.revokeObjectURL accepts non-blob values as no-ops. In an opaque
    // frame a valid blob:null/id also has no parseable inner URL.
    raw = patchsource(
      raw,
      'function l(e,t,r){let i=new s.xP(e.substring(5));return"blob:"+t.prefix.origin+i.pathname}',
      'function l(e,t,r){if(!(0,s.AeSw)(e,"blob:"))return e;if((0,s.AeSw)(e,"blob:null/"))return "blob:"+t.prefix.origin+e.slice(9);let i=a(e.substring(5));return i?"blob:"+t.prefix.origin+i.pathname:e}',
      "safe blob URL revocation",
    );
    raw = patchsource(
      raw,
      'function A(e,t,r){let i=new s.xP(e.substring(5));return"blob:"+r.origin.origin+i.pathname}',
      'function A(e,t,r){let i=a(e.substring(5));return i?"blob:"+r.origin.origin+i.pathname:e}',
      "opaque blob URL creation",
    );
    // Static module imports resolve against <base href>, which may be a CDN.
    // A path-only prefix sends the proxy request to that CDN instead of us.
    raw = patchsource(
      raw,
      "prefix:r.prefix.pathname",
      "prefix:r.prefix.href",
      "JavaScript rewriter absolute module prefix",
    );
    // Unproxied URLs (referrers, DOM attributes) need no decoding. They are
    // normal inputs, and logging every read floods the console with stacks.
    raw = patchsource(
      raw,
      'return""==e||o.error("unrewriteurl: unexpected url",e),e',
      "return e",
      "URL decoder unproxied relative input",
    );
    raw = patchsource(
      raw,
      'return o.error("unrewriteurl: unexpected url",e),e',
      "return e",
      "URL decoder unproxied absolute input",
    );

    // Web components use ShadowRoot's own innerHTML descriptor. CSS loaders
    // also append Text nodes directly, skipping the style.textContent setter.
    raw = patchsource(
      raw,
      'e.Trap("Element.prototype.innerHTML",{',
      `e.Proxy(["Node.prototype.appendChild","Node.prototype.insertBefore","Node.prototype.replaceChild"],{
        apply(ctx){
          const node=ctx.args[0];
          if(node && node.nodeType===3 && e.box.instanceof(ctx.this,"HTMLStyleElement") &&
             /url\\s*\\(|@import/i.test(node.data)){
            const css=node.data;
            node.data=(0,o.s)(css,e.context,e.meta);
            try { ctx.return(ctx.call()); }
            catch(error){ node.data=css; throw error; }
          }
        }
      }),e.Trap(["Element.prototype.innerHTML","ShadowRoot.prototype.innerHTML"],{`,
      "dynamic styles and shadow DOM",
    );
    patchedscramjetcore = legacybrowsercompat + stripSourceMap(raw);
  }
  reply.type("application/javascript").send(patchedscramjetcore);
});

// The controller also gets the compat prefix. "No frame found for request" is
// expected when a frame is torn down with requests in flight, so stop it
// logging a stack trace each time.
let patchedcontrollerapi = null;
// Safari cannot transfer streams over MessagePort. Probe the capability rather
// than the UA, and buffer responses only when streaming cannot cross the RPC.
function cantransferstream() {
  let channel;
  try {
    channel = new MessageChannel();
    const stream = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
    channel.port1.postMessage(stream, [stream]);
    return true;
  } catch {
    return false;
  } finally {
    if (channel) {
      channel.port1.close();
      channel.port2.close();
    }
  }
}
fastify.get("/v/r/api.js", (_req, reply) => {
  if (!patchedcontrollerapi) {
    let raw = readFileSync(
      join(scramjetControllerPath, "controller.api.js"),
      "utf8",
    );
    // A worker's synchronous importScripts must not round-trip through the
    // page/controller RPC to get WASM: Firefox can deadlock on that request.
    raw = patchsource(
      raw,
      "s+=r(this.prefix+this.controller.config.virtualWasmPath),",
      's+=r(this.controller.wasmPayload?"data:text/javascript;charset=utf-8;base64,"+btoa(this.controller.wasmPayload):this.prefix+this.controller.config.virtualWasmPath),',
      "controller worker WASM bootstrap",
    );
    raw = patchsource(
      raw,
      "return[{body:s.body,status:s.status,statusText:s.statusText,headers:s.headers.toRawHeaders()},s.body instanceof ReadableStream||s.body instanceof ArrayBuffer?[s.body]:[]]",
      "if(!aetherisCanTransferStream&&s.body instanceof ReadableStream){let b=await new Response(s.body).arrayBuffer();return[{body:b,status:s.status,statusText:s.statusText,headers:s.headers.toRawHeaders()},[b]]}return[{body:s.body,status:s.status,statusText:s.statusText,headers:s.headers.toRawHeaders()},s.body instanceof ReadableStream||s.body instanceof ArrayBuffer?[s.body]:[]]",
      "controller Safari response stream transfer",
    );
    raw =
      "var aetherisCanTransferStream=(" +
      cantransferstream.toString() +
      ")();\n" +
      raw;
    raw = patchsource(
      raw,
      't.suppressError||console.error("Error in controller request handler:",o)',
      't.suppressError||/No frame found/.test((o&&o.message)||"")||console.error("Error in controller request handler:",o)',
      "controller error-log",
    );
    // the RPC layer logs the same rejection separately
    raw = patchsource(
      raw,
      ".catch(e=>{console.error(e),this.sendRaw(",
      '.catch(e=>{(e&&e.message==="No frame found for request")||console.error(e),this.sendRaw(',
      "controller RPC log",
    );
    patchedcontrollerapi = legacybrowsercompat + stripSourceMap(raw);
  }
  reply.type("application/javascript").send(patchedcontrollerapi);
});

let controllersw = null;
fastify.get("/v/r/sw.js", (_req, reply) => {
  if (!controllersw) {
    controllersw = stripSourceMap(
      readFileSync(join(scramjetControllerPath, "controller.sw.js"), "utf8"),
    );
  }
  reply.type("application/javascript").send(controllersw);
});

let controllerinject = null;
fastify.get("/v/r/inject.js", (_req, reply) => {
  if (!controllerinject) {
    controllerinject = stripSourceMap(
      readFileSync(join(scramjetControllerPath, "controller.inject.js"), "utf8"),
    );
  }
  reply.type("application/javascript").send(controllerinject);
});

const shopPage = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");
const shellPage = readFileSync(new URL("./views/app-shell.html", import.meta.url));
const shellKey = randomBytes(32);
const shellCookie = "fm_session";
const shellWait = 200;
const shellMaxAge = 24 * 60 * 60;

function signShellVisit(visit) {
  return createHmac("sha256", shellKey).update(visit).digest();
}

function parseShellVisit(token) {
  const match = /^(\d{13}-[0-9a-f]{16})\.([0-9a-f]{64})$/.exec(token || "");
  if (!match || !timingSafeEqual(signShellVisit(match[1]), Buffer.from(match[2], "hex")))
    return null;
  const age = Date.now() - Number(match[1].slice(0, 13));
  return age >= 0 && age < shellMaxAge * 1000 ? { id: match[1], age } : null;
}

function shellVisit(req) {
  const cookie = /(?:^|;\s*)fm_session=([^;]+)/.exec(req.headers.cookie || "");
  return parseShellVisit(cookie?.[1]);
}

function shellChallenge(visitId) {
  return createHmac("sha256", shellKey).update("challenge:" + visitId).digest("hex");
}

function serveShop(req, reply) {
  const bunny = bunnyDelivery(req);
  let visitId = bunny ? null : shellVisit(req)?.id;
  let ticket;
  if (req.method === "GET" && !visitId) {
    visitId = Date.now() + "-" + randomBytes(8).toString("hex");
    ticket = `${visitId}.${signShellVisit(visitId).toString("hex")}`;
    if (!bunny) {
      const secure = req.protocol === "https" ? "; Secure" : "";
      reply.header("Set-Cookie", `${shellCookie}=${ticket}; Path=/; Max-Age=${shellMaxAge}; HttpOnly; SameSite=Lax${secure}`);
    }
  }
  let challenge = visitId ? shellChallenge(visitId) : "";
  if (bunny && ticket) challenge += "." + ticket;
  return reply.header("Cache-Control", "no-store").type("text/html; charset=utf-8")
    .send(shopPage.replace("SHELL_VISIT_CHALLENGE", challenge));
}

function serveShell(reply, visit, proof) {
  reply.header("Cache-Control", "no-store");
  if (
    !visit ||
    typeof proof !== "string" ||
    !/^[0-9a-f]{64}$/.test(proof) ||
    !timingSafeEqual(createHash("sha256").update(shellChallenge(visit.id)).digest(), Buffer.from(proof, "hex"))
  )
    return reply.code(403).send("Start at the homepage.");
  if (visit.age < shellWait) return reply.header("Retry-After", "1").code(425).send("Please wait.");
  return reply.type("text/html; charset=utf-8").send(shellPage);
}

fastify.get("/", serveShop);
fastify.get("/index.html", serveShop);
fastify.get("/favicon.ico", (_req, reply) => reply.code(204).send());
fastify.get("/robots.txt", (_req, reply) =>
  reply.type("text/plain; charset=utf-8").send("User-agent: *\nDisallow: /\n"),
);
fastify.get("/sw.js", (_req, reply) =>
  reply.code(404).type("text/plain; charset=utf-8").send("Not found"),
);
fastify.get("/v/w.js", (_req, reply) =>
  reply
    .header("Service-Worker-Allowed", "/")
    .header("Cache-Control", "no-store")
    .sendFile("sw.js"),
);
fastify.get("/catalog/view", (req, reply) => {
  const site = req.headers["sec-fetch-site"];
  const visit = (site === "same-origin" || (site === undefined && sameOriginReferer(req))) && shellVisit(req);
  return serveShell(reply, visit, req.headers["x-catalog-token"]);
});
fastify.get("/catalog/view/:ticket/:proof", (req, reply) => {
  const visit = bunnyDelivery(req) && parseShellVisit(req.params.ticket);
  return serveShell(reply, visit, req.params.proof);
});

function sameOriginReferer(req) {
  const raw = req.headers.referer;
  if (typeof raw !== "string" || !raw) return false;
  try {
    const protocol = bunnyDelivery(req) ? "https" : req.protocol;
    return new URL(raw).origin === new URL(`${protocol}://${publicHost(req)}`).origin;
  } catch {
    return false;
  }
}

for (const page of ["/links.html", "/home.html", "/search.html", "/cheats.html", "/settings.html"]) {
  fastify.get(page, (req, reply) => {
    const allowed =
      req.headers["sec-fetch-site"] === "same-origin" ||
      !!shellVisit(req) ||
      sameOriginReferer(req) ||
      (page === "/search.html" && Boolean(req.query?.q));
    if (!allowed)
      return reply
        .header("Cache-Control", "no-store")
        .header("CDN-Cache-Control", "no-store")
        .redirect("/#" + page.slice(1, -5), 302);
    return reply.sendFile(page.slice(1));
  });
}

fastify.register(fastifyStatic, { root: publicpath, decorateReply: true });
fastify.setNotFoundHandler((_req, reply) =>
  reply.code(404).type("text/html").sendFile("404.html"),
);

fastify.server.on("listening", () => {
  const a = fastify.server.address();
  const host = a.family === "IPv6" ? `[${a.address}]` : a.address;
  console.log("listening on:");
  console.log(`\thttp://localhost:${a.port}`);
  console.log(`\thttp://${hostname()}:${a.port}`);
  console.log(`\thttp://${host}:${a.port}`);
});

async function shutdown() {
  console.log("shutting down");
  flushplayssync();
  savemoviereport();
  // open WebSockets can keep close() pending
  setTimeout(() => process.exit(0), 3000).unref();
  await wispengine.stop();
  await fastify.close();
  await releaseDatabase();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// workers must never outlive the app (crash, process.exit, PM2 kill)
process.on("exit", () => wispengine.killnow());

// --- port ownership detection + duplicate-instance recovery ---
// On EADDRINUSE, report which process holds the port. With
// RECOVER_DUPLICATE_INSTANCE=true, a stale copy of this app (same cwd, running
// index.js) is terminated; any other owner is never touched.

function findPortOwnerPid(port) {
  try {
    const hexport = port.toString(16).toUpperCase().padStart(4, "0");
    let inode = null;
    for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      let txt;
      try {
        txt = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const line of txt.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 10) continue;
        // /proc/net/tcp* fields are: sl, local_address, rem_address,
        // st, tx_queue:rx_queue, tr:tm->when, retrnsmt, uid,
        // timeout, inode. Keep these explicit so `sl` cannot shift them.
        const local = parts[1],
          st = parts[3],
          socketinode = parts[9];
        if (st === "0A" /* LISTEN */ && local.endsWith(":" + hexport)) {
          inode = socketinode;
          break;
        }
      }
      if (inode) break;
    }
    if (!inode) return null;
    const needle = `socket:[${inode}]`;
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        for (const fd of readdirSync(`/proc/${pid}/fd`)) {
          try {
            if (readlinkSync(`/proc/${pid}/fd/${fd}`) === needle)
              return parseInt(pid, 10);
          } catch {
            /* fd vanished mid-scan */
          }
        }
      } catch {
        /* process exited mid-scan */
      }
    }
  } catch {
    /* /proc unavailable — caller handles null */
  }
  return null;
}

function isDuplicateOfOurs(pid) {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .join(" ")
      .trim();
    const cwd = readlinkSync(`/proc/${pid}/cwd`);
    return cmdline.includes("index.js") && cwd === process.cwd();
  } catch {
    return false;
  }
}

function describeProcess(pid) {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .join(" ")
      .trim();
    const cwd = readlinkSync(`/proc/${pid}/cwd`);
    return `PID ${pid} (${cmdline || "unknown cmdline"} — cwd ${cwd})`;
  } catch {
    return `PID ${pid} (gone)`;
  }
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    } // ESRCH — gone
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

const port = Number(process.env.PORT || 8080);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error("PORT must be an integer from 0 to 65535.");
const MAX_LISTEN_ATTEMPTS = 3;

async function start() {
  for (let attempt = 1; attempt <= MAX_LISTEN_ATTEMPTS; attempt++) {
    try {
      // Loopback by default: Caddy is the only public entrypoint. Set HOST to
      // bind a wider interface on purpose.
      await fastify.listen({ port, host: process.env.HOST || "127.0.0.1" });
      return;
    } catch (err) {
      if (err?.code !== "EADDRINUSE") {
        console.error("STARTUP FAILED:", err);
        process.exit(1);
      }

      const owner = findPortOwnerPid(port);
      if (
        owner &&
        isDuplicateOfOurs(owner) &&
        process.env.RECOVER_DUPLICATE_INSTANCE === "true"
      ) {
        console.error(
          `[port] :::${port} held by a stale duplicate instance — ${describeProcess(owner)}. Terminating it and retrying.`,
        );
        try {
          process.kill(owner, "SIGTERM");
        } catch {
          /* already gone */
        }
        const exited = await waitForPidExit(owner, 4000);
        if (!exited) {
          console.error(`[port] duplicate ignored SIGTERM — sending SIGKILL`);
          try {
            process.kill(owner, "SIGKILL");
          } catch {
            /* already gone */
          }
          await waitForPidExit(owner, 2000);
        }
        continue; // retry the bind
      }

      console.error(
        `STARTUP FAILED: ${process.env.HOST || "127.0.0.1"}:${port} is in use by ${owner ? describeProcess(owner) : "an unknown process (could not read /proc)"}. No eligible duplicate recovery is enabled; the existing process will not be terminated.`,
      );
      if (attempt < MAX_LISTEN_ATTEMPTS) {
        console.error(
          `[port] retrying (attempt ${attempt}/${MAX_LISTEN_ATTEMPTS})…`,
        );
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      process.exit(1);
    }
  }
}

// not awaited: upgrades use wisp-js until a worker reports healthy
wispengine
  .start()
  .catch((err) => console.error("[wisp] engine start failed:", err));
await start();
