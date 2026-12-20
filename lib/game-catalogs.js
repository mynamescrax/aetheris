import http from "node:http";
import https from "node:https";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pinnedLookup, resolvePublicUrl } from "./public-network.js";
import { prepareJson, sendJson } from "./cached-response.js";

// Live provider catalogs, fetched server-side because only gn-math sends CORS
// headers; the rest are same-origin-locked and the browser cannot read them.
//
// The source names are an allowlist, so a visitor can't aim this at another
// host. Each catalog is cached in memory: fresh copies answer directly, and a
// stale copy is served while a refresh runs in the background, so a slow or
// briefly dead provider never blanks the library.

const CATALOGS = new Map([
  [
    "gnmath",
    {
      label: "Gn-Math",
      // The provider's tokenized URL rotates and the old one 404s, so the
      // catalog is saved under public/assets/data instead of fetched. Update
      // the snapshot by replacing that file and restarting the app.
      file: "assets/data/gnmath.json",
    },
  ],
  [
    "truffled",
    { label: "Truffled", url: "https://truffled.lol/js/json/g.json" },
  ],
  ["velara", { label: "Velara", url: "https://velara.my/data/games.json" }],
  [
    "selenite",
    { label: "Selenite", url: "https://selenite.cc/resources/games.json" },
  ],
]);

const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const FRESH_MS = 15 * 60 * 1000;
// After a failed download, stop asking for a while: otherwise every visitor a
// dead provider turns away starts another outbound request, and each one holds
// a socket for the full timeout.
const FAIL_BACKOFF_MS = 60 * 1000;
const CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=3600";
const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));

const REQUEST_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  accept: "application/json,text/plain,*/*;q=0.8",
};

// Match catalogitems() and the provider mappings in public/assets/data/games.js.
// A provider can return a 200 error list during an outage. Never replace the
// last working copy unless at least one row will survive the client mapper.
export function iscatalogpayload(data, source) {
  let rows = Array.isArray(data) ? data : data?.games;
  if (!Array.isArray(rows)) {
    if (!data || typeof data !== "object") return false;
    rows = Object.values(data);
    if (!rows.every((row) =>
      row && typeof row === "object" && !Array.isArray(row) &&
      (row.title || row.name || row.label)
    )) return false;
  }
  return rows.some((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const title = source === "velara" ? row.title || row.name : row.name || row.title;
    if (typeof title !== "string" || !title.replace(/,\s*Webport\s*$/i, "").trim()) return false;
    if (!source) return true;
    if (source === "selenite")
      return typeof row.directory === "string" && !!row.directory.trim();
    if (source === "gnmath" && (row.id === -1 || /^\[!\]/.test(title)))
      return false;
    let target = row.url || row.html;
    if (source === "velara") target = row.location || target;
    if (source === "truffled") target = row.url || row.location || row.html;
    if (typeof target !== "string" || !target.trim()) return false;
    try {
      const url = new URL(target, CATALOGS.get(source).url || "https://gn-math.github.io/");
      return /^https?:$/.test(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  });
}

function prepareCatalog(name, data) {
  if (!iscatalogpayload(data, name))
    throw new Error("no playable games in catalog");
  return prepareJson(data);
}

async function downloadCatalog(raw) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let target = raw;
  for (let hop = 0; hop <= 3; hop++) {
    const resolved = await resolvePublicUrl(target);
    const response = await new Promise((resolve, reject) => {
      const transport = resolved.url.protocol === "https:" ? https : http;
      const request = transport.get(
        resolved.url,
        {
          lookup: pinnedLookup(resolved.addresses),
          signal,
          headers: REQUEST_HEADERS,
        },
        resolve,
      );
      request.on("error", reject);
    });
    if (
      response.statusCode >= 300 &&
      response.statusCode < 400 &&
      response.headers.location
    ) {
      target = new URL(response.headers.location, resolved.url).href;
      response.destroy();
      continue;
    }
    try {
      if (response.statusCode !== 200)
        throw new Error(`catalog returned ${response.statusCode}`);
      if (Number(response.headers["content-length"]) > MAX_BYTES)
        throw new Error("catalog exceeds the size limit");
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error("catalog exceeds the size limit");
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally {
      response.destroy();
    }
  }
  throw new Error("too many catalog redirects");
}

// Saved snapshots never leave the disk, so there is no backoff or refresh:
// the file only changes when a new one is committed and the app restarts.
const savedcache = new Map();

async function loadsavedcatalog(name, file) {
  if (!savedcache.has(name)) {
    const pending = readFile(join(PUBLIC_DIR, file), "utf8")
      .then((text) => prepareCatalog(name, JSON.parse(text)))
      .catch((error) => {
        savedcache.delete(name);
        throw error;
      });
    savedcache.set(name, pending);
  }
  return savedcache.get(name);
}

export function registerGameCatalogs(fastify, { download = downloadCatalog } = {}) {
  // Each source backs off independently until a successful refresh.
  const cache = new Map();

  function backingoff(entry) {
    return Date.now() < entry.retryAt;
  }

  function refresh(name, entry) {
    if (entry.pending) return entry.pending;
    entry.pending = download(CATALOGS.get(name).url)
      .then((data) => prepareCatalog(name, data))
      .then((data) => {
        entry.data = data;
        entry.fetchedAt = Date.now();
        entry.retryAt = 0;
        entry.delay = FAIL_BACKOFF_MS;
        return data;
      })
      .catch((error) => {
        entry.retryAt = Date.now() + entry.delay;
        entry.delay = Math.min(entry.delay * 2, 60 * 60 * 1000);
        console.warn(`[game-catalogs] ${name} failed: ${error.code || error.message}`);
        throw error;
      })
      .finally(() => {
        entry.pending = null;
      });
    return entry.pending;
  }

  fastify.get("/api/games/catalog/:source", async (req, reply) => {
    const name = String(req.params.source || "");
    const source = CATALOGS.get(name);
    if (!source)
      return reply.code(404).send({ ok: false, error: "Unknown catalog." });

    if (source.file) {
      try {
        return sendJson(
          req,
          reply,
          await loadsavedcatalog(name, source.file),
          CACHE_CONTROL,
        );
      } catch (error) {
        console.warn(
          `[game-catalogs] ${name} saved catalog failed: ${String((error && error.message) || error)}`,
        );
        return reply
          .code(502)
          .send({ ok: false, error: "Catalog could not be loaded." });
      }
    }

    let entry = cache.get(name);
    if (!entry) {
      entry = { data: null, fetchedAt: 0, retryAt: 0, delay: FAIL_BACKOFF_MS, pending: null };
      cache.set(name, entry);
    }

    if (entry.data) {
      if (Date.now() - entry.fetchedAt > FRESH_MS && !backingoff(entry))
        refresh(name, entry).catch(() => {});
      return sendJson(req, reply, entry.data, CACHE_CONTROL);
    }

    if (backingoff(entry))
      return reply
        .code(502)
        .send({ ok: false, error: "Catalog could not be loaded." });

    try {
      return sendJson(req, reply, await refresh(name, entry), CACHE_CONTROL);
    } catch {
      return reply
        .code(502)
        .send({ ok: false, error: "Catalog could not be loaded." });
    }
  });
}
