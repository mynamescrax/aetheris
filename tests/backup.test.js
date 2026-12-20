import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Browser helpers run against isolated storage fixtures.
function loadBackup(overrides = {}) {
  const context = {
    Buffer,
    Blob,
    File,
    URL,
    atob,
    btoa,
    TextEncoder,
    document: { getElementById: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    indexedDB: {},
    Aetheris: {
      httpUrl: (value) =>
        typeof value === "string" && /^https?:\/\//.test(value) ? value : null,
      readList: () => [],
      storage: { getItem: () => null, setItem() {}, removeItem() {} },
    },
    ...overrides,
  };
  context.window = context;
  context.window.addEventListener = () => {};
  vm.runInNewContext(fs.readFileSync(new URL("../public/js/cache-reset.js", import.meta.url), "utf8"), context);
  vm.runInNewContext(
    fs.readFileSync(
      new URL("../public/js/data-transfer.js", import.meta.url),
      "utf8",
    ),
    context,
  );
  return context;
}

test("backup import rejects unknown formats and absurd database versions", () => {
  const backup = loadBackup().AetherisBackup;

  assert.throws(
    () => backup.prepare({ format: "not-aetheris", localStorage: {} }),
    /not an Aetheris backup/,
  );

  assert.throws(
    () =>
      backup.prepare({
        format: "aetheris-backup",
        version: 2,
        indexedDB: {
          game: { version: Number.MAX_SAFE_INTEGER, stores: {} },
        },
      }),
    /unreasonably high/,
  );

  const prepared = backup.prepare({
    format: "aetheris-backup",
    version: 2,
    localStorage: { "aetheris-theme": "dark" },
    indexedDB: { game: { version: 3, stores: {} } },
  });
  assert.equal(prepared.databases.game.version, 3);
  assert.equal(prepared.settings["aetheris-theme"], "dark");
});

test("backup values round-trip supported structured types", async () => {
  const context = loadBackup();
  // Values are built inside the VM realm so `instanceof` checks match the
  // helper's own constructors (cross-realm Dates/Maps would not).
  vm.runInNewContext(
    '__value = { date: new Date("2026-01-02T03:04:05.000Z"),' +
      ' map: new Map([["a", 1]]), bytes: new Uint8Array([1, 2, 3]), big: 10n };',
    context,
  );
  const encoded = await context.AetherisBackup.encode(context.__value);
  const decoded = context.AetherisBackup.decode(encoded);
  assert.equal(decoded.date.toISOString(), "2026-01-02T03:04:05.000Z");
  assert.equal(decoded.map.get("a"), 1);
  assert.deepEqual(Array.from(decoded.bytes), [1, 2, 3]);
  assert.equal(decoded.big, 10n);
});

test("export always probes the game save databases, even without a browser list", async () => {
  // A browser that does not implement indexedDB.databases() (older Firefox,
  // Safari) used to export an empty "indexedDB" section, so a backup silently
  // contained no game saves. The known save databases must always be probed.
  const context = loadBackup({
    indexedDB: {
      open: () => {
        throw new Error("not implemented");
      },
    },
  });
  const names = await context.AetherisBackup.list();
  assert.ok(names.includes("/idbfs"), "must probe /idbfs");
  assert.ok(names.includes("/userfs"), "must probe /userfs");
  assert.ok(names.includes("localforage"), "must probe localforage");
});

test("export probes the game save databases when the browser reports none", async () => {
  // A browser can list zero databases (opaque origin, partitioned storage)
  // even though the saves exist. The known list must still be probed.
  const context = loadBackup({
    indexedDB: {
      databases: async () => [],
    },
  });
  const names = await context.AetherisBackup.list();
  assert.ok(names.includes("/idbfs"), "must probe /idbfs");
  assert.ok(names.includes("/userfs"), "must probe /userfs");
});

test("export keeps the databases the browser reports", async () => {
  const context = loadBackup({
    indexedDB: {
      databases: async () => [{ name: "/idbfs" }, { name: "mygame" }],
    },
  });
  const names = await context.AetherisBackup.list();
  assert.ok(names.includes("mygame"), "must keep browser-reported databases");
  assert.ok(names.includes("/idbfs"), "must probe /idbfs");
});

test("export excludes known downloads but keeps unfamiliar cache-named databases", async () => {
  const context = loadBackup({
    indexedDB: {
      databases: async () => [
        { name: "UnityCache" },
        { name: "aetheris-games-cache" },
        { name: "somegamecache" },
        { name: "/idbfs" },
      ],
    },
  });
  const names = await context.AetherisBackup.list();
  assert.ok(!names.includes("UnityCache"), "must skip UnityCache");
  assert.ok(!names.includes("aetheris-games-cache"), "must skip the site cache");
  assert.ok(names.includes("somegamecache"), "an unknown database can contain saves");
  assert.ok(names.includes("/idbfs"), "must keep /idbfs");
});

test("export and import recognize only exact download names and serialized web origins", async () => {
  const downloads = [
    "UnityCache",
    "https://cdn.example@UnityCache",
    "http://localhost:8080@CachedXMLHttpRequests",
    "https://[::1]:8443@gameFilesDB",
  ];
  const saves = [
    "https://cdn.example@/idbfs",
    "https://cdn.example@/userfs",
    "https://cdn.example@WorldCacheSaves",
    "https://cdn.example@UnityCache-v2",
    "https://cdn.example@save@UnityCache",
    "https://cdn.example/path@UnityCache",
    "https://cdn.example?save@UnityCache",
    "https://@UnityCache",
    "file://@UnityCache",
    "player@UnityCache",
  ];
  const all = downloads.concat(saves);
  const { AetherisBackup: backup } = loadBackup({
    indexedDB: { databases: async () => all.map(name => ({ name })) },
  });
  const listed = await backup.list();
  assert.deepEqual(all.filter(name => listed.includes(name)), saves);
  const indexedDB = Object.fromEntries(all.map(name => [name, { version: 1, stores: {} }]));
  const prepared = backup.prepare({ format: "aetheris-backup", version: 2, indexedDB });
  assert.deepEqual(Object.keys(prepared.databases), saves);
});

test("download cleanup uses tracked origins when enumeration fails and never deletes saves", async () => {
  const download = "https://games.example@UnityCache";
  const tracked = [download, download, "https://games.example@/idbfs", "player@UnityCache"];
  const deleted = [];
  const { AetherisCache } = loadBackup({
    setTimeout, clearTimeout,
    localStorage: { getItem: () => JSON.stringify(tracked) },
    indexedDB: {
      databases: async () => { throw new Error("Unavailable"); },
      deleteDatabase(name) {
        deleted.push(name);
        const request = {};
        queueMicrotask(() => request.onsuccess({ oldVersion: name === download ? 1 : 0 }));
        return request;
      },
    },
  });
  assert.equal((await AetherisCache.resetDownloadedGames()).databases, 1);
  assert.deepEqual(deleted, ["UnityCache", "CachedXMLHttpRequests", "gameFilesDB", download]);
});
