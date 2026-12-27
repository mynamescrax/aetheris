import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// Loads the real catalog script in a VM (stopping before it starts fetching)
// so the provider mappings and the merge can be exercised offline.
function catalog() {
  const source = readFileSync(
    new URL("../public/assets/data/games.js", import.meta.url),
    "utf8",
  );
  const sandbox = {
    console,
    Event: function () {},
    URL,
    URLSearchParams,
    Promise,
    Set,
    Map,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    source.slice(0, source.indexOf("window.gamesready")),
    sandbox,
  );
  const get = (name) => vm.runInContext(name, sandbox);
  const mergeName = vm.runInContext(
    "Object.getOwnPropertyNames(this).find(function (n) { return /^merg/.test(n); }, this)",
    sandbox,
  );
  return {
    sandbox,
    merge: get(mergeName),
    order: get("gamesourceorder"),
    normalize: get("normalizegame"),
    names: vm.runInContext(
      "gamesources.map(function (s) { return s.name; })",
      sandbox,
    ),
    urls: vm.runInContext(
      "gamesources.map(function (s) { return s.url; })",
      sandbox,
    ),
    map: {
      gnmath: get("gnmathcatalog"),
      truffled: get("truffledcatalog"),
      velara: get("velaracatalog"),
      selenite: get("selenitecatalog"),
    },
  };
}

test("catalogs are fetched live, aetheris first and in fallback order", () => {
  const game = catalog();
  assert.deepEqual(Array.from(game.names), [
    "aetheris",
    "gnmath",
    "truffled",
    "velara",
    "selenite",
  ]);
  assert.equal(game.urls[0], "assets/data/aetheris.json");
  for (const url of Array.from(game.urls).slice(1))
    assert.match(String(url), /^\/api\/games\/catalog\//);

  const order = ["aetheris", "gnmath", "truffled", "velara", "selenite"].map(
    (name) => game.order(name),
  );
  assert.deepEqual(
    order,
    order.slice().sort((a, b) => a - b),
    "priority must not reorder itself",
  );
});

test("provider catalogs are mapped onto the internal game shape", () => {
  const game = catalog();

  const gn = game.map.gnmath({
    id: 0,
    name: "Bowmasters",
    cover: "{COVER_URL}/0.png",
    url: "{HTML_URL}/0-fix2.html",
  });
  assert.equal(gn.url, "https://gn-math.github.io/html/0-fix2.html");
  assert.equal(
    gn.image,
    "https://cdn.jsdelivr.net/gh/freebuisness/covers@main/0.png",
  );
  assert.equal(game.map.gnmath({ id: -1, name: "[!] SUGGEST GAMES" }), null);

  const truffled = game.map.truffled({
    name: "1 on 1 Soccer",
    url: "/games/1on1soccer/index.html",
    thumbnail: "png/games/12.webp",
  });
  assert.equal(
    truffled.url,
    "https://truffled.lol/games/1on1soccer/index.html",
  );
  assert.equal(truffled.image, "https://truffled.lol/png/games/12.webp");

  const velara = game.map.velara({
    title: "10 Minutes Till Dawn",
    location: "assets/games/10minutestilldawn.html",
    image: "assets/games/10minutestilldawn.jpg",
  });
  assert.equal(
    velara.url,
    "https://velara.my/assets/games/10minutestilldawn.html",
  );

  const selenite = game.map.selenite({
    name: "Geometry Dash",
    image: "gd.webp",
    directory: "webdash",
    tags: ["top", "platformer"],
  });
  assert.equal(
    selenite.url,
    "https://selenite.cc/resources/semag/webdash/index.html",
  );
  assert.equal(
    selenite.image,
    "https://selenite.cc/resources/semag/webdash/gd.webp",
  );
  assert.deepEqual(Array.from(selenite.tags), ["top", "platformer"]);
  assert.equal(game.map.selenite({ name: "No directory" }), null);
});

test("a selenite cover in a subdirectory keeps its separators", () => {
  const game = catalog();
  const mapped = game.map.selenite({
    name: "Geometry Dash",
    image: "img/gd.webp",
    directory: "webdash",
  });
  assert.equal(
    mapped.image,
    "https://selenite.cc/resources/semag/webdash/img/gd.webp",
  );
});

test("the server accepts every catalog shape the client reader does", async () => {
  const { iscatalogpayload } = await import("../lib/game-catalogs.js");
  assert.equal(iscatalogpayload([{ name: "a" }]), true);
  assert.equal(iscatalogpayload({ games: [{ name: "a" }] }), true);
  assert.equal(iscatalogpayload({ a: { name: "A" }, b: { title: "B" } }), true);
  assert.equal(iscatalogpayload({}), false);
  assert.equal(iscatalogpayload({ a: "not a game" }), false);
  assert.equal(iscatalogpayload(null), false);
});

test("server catalog validation requires a usable target for the requested provider", async () => {
  const { iscatalogpayload } = await import("../lib/game-catalogs.js");
  for (const payload of [[], { games: [] }, [null], [{ title: "No URL" }],
    [{ name: "A", location: "javascript:void(0)" }], [{ title: " ", url: "/A" }]])
    assert.equal(iscatalogpayload(payload, "velara"), false);
  assert.equal(iscatalogpayload({ games: [null, { title: "A", location: "a.html" }] }, "velara"), true);
  assert.equal(iscatalogpayload([{ name: "B", html: "/b" }], "truffled"), true);
  assert.equal(iscatalogpayload({ c: { name: "C", url: "/c" } }, "selenite"), false);
  assert.equal(iscatalogpayload({ c: { name: "C", directory: "c" } }, "selenite"), true);
  assert.equal(iscatalogpayload([{ name: "[!] COMMENTS", url: "/promo" }], "gnmath"), false);
});

test("empty and unusable refreshes preserve the last working catalog and back off", async (t) => {
  const Fastify = (await import("fastify")).default;
  const { registerGameCatalogs } = await import("../lib/game-catalogs.js");
  const app = Fastify();
  t.after(() => app.close());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const good = [{ title: "World", location: "world.html" }];
  const updated = [{ title: "Space", location: "space.html" }];
  const replies = [good, [], [{ title: "Unavailable" }], updated];
  let calls = 0;
  registerGameCatalogs(app, { download: async () => replies[calls++] });
  const read = async () => (await app.inject("/api/games/catalog/velara")).json();
  assert.deepEqual(await read(), good);
  now += 15 * 60_000 + 1;
  for (const delay of [60_000, 120_000]) {
    assert.deepEqual(await read(), good);
    await new Promise(resolve => setImmediate(resolve));
    const before = calls;
    now += delay - 1;
    assert.deepEqual(await read(), good);
    assert.equal(calls, before);
    now++;
  }
  assert.deepEqual(await read(), good);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await read(), updated);
  assert.equal(calls, 4);
});

test("gnmath is served from the saved snapshot, not the network", async () => {
  const Fastify = (await import("fastify")).default;
  const { registerGameCatalogs } = await import("../lib/game-catalogs.js");
  const app = Fastify();
  registerGameCatalogs(app);
  await app.ready();
  try {
    const res = await app.inject({
      method: "GET",
      url: "/api/games/catalog/gnmath",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(
      res.headers["cache-control"],
      "public, max-age=300, stale-while-revalidate=3600",
    );
    const data = res.json();
    assert.ok(Array.isArray(data), "the snapshot stays in provider shape");
    assert.ok(data.length > 500, "the snapshot should carry the whole library");

    const unknown = await app.inject({
      method: "GET",
      url: "/api/games/catalog/not-a-source",
    });
    assert.equal(unknown.statusCode, 404);
  } finally {
    await app.close();
  }
});

test("a game carried by several providers becomes one card with ordered copies", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));

  const merged = game.merge([
    list("velara", [
      { title: "Alpha", url: "https://velara.my/a/", tags: ["Action"] },
    ]),
    list("truffled", [{ title: "Alpha", url: "https://truffled.lol/a/" }]),
    list("gnmath", [
      { title: "Alpha", url: "https://gn-math.github.io/html/1.html" },
    ]),
    list("aetheris", [
      {
        id: "alpha",
        title: "Alpha",
        html: "assets/games/alpha.html",
        tags: ["Skill"],
      },
    ]),
  ]);

  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, "alpha");
  assert.equal(merged[0].source, "aetheris");
  assert.deepEqual(
    Array.from(merged[0].sources, (source) => source.name),
    ["aetheris", "gnmath", "truffled", "velara"],
  );
  assert.deepEqual(Array.from(merged[0].tags).sort(), ["Action", "Skill"]);
});

test("duplicate titles fold into one card, including short and repeated rows", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));

  // "-3" is listed by three providers; it must be one card, not three.
  const short = game.merge([
    list("aetheris", [{ title: "-3", html: "assets/games/-3.html" }]),
    list("gnmath", [
      { title: "-3", url: "https://gn-math.github.io/html/816.html" },
    ]),
    list("truffled", [
      { title: "-3", url: "https://truffled.lol/games/minus3/index.html" },
    ]),
  ]);
  assert.equal(short.length, 1);
  assert.deepEqual(
    Array.from(short[0].sources, (source) => source.name),
    ["aetheris", "gnmath", "truffled"],
  );

  // One provider listing the same title twice keeps both copies on one card.
  const repeated = game.merge([
    list("truffled", [
      { title: "Alpha", url: "https://truffled.lol/a/" },
      { title: "Alpha", url: "https://truffled.lol/b/" },
    ]),
  ]);
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].sources.length, 2);

  // The exact same URL twice adds nothing.
  const exact = game.merge([
    list("truffled", [
      { title: "Alpha", url: "https://truffled.lol/a/" },
      { title: "Alpha", url: "https://truffled.lol/a/" },
    ]),
  ]);
  assert.equal(exact.length, 1);
  assert.equal(exact[0].sources.length, 1);

  // truffled appends a publisher to some titles; it is still the same game.
  const suffixed = game.merge([
    list("aetheris", [
      { title: "Academytale", html: "assets/games/academytale.html" },
    ]),
    list("truffled", [
      {
        title: "Academytale, Webport",
        url: "https://truffled.lol/games/academytale/",
      },
    ]),
  ]);
  assert.equal(suffixed.length, 1);
  assert.equal(suffixed[0].title, "Academytale");

  // Same title with different spacing is the same game.
  const spaced = game.merge([
    list("gnmath", [
      { title: "2048 Merge Run", url: "https://gn-math.github.io/html/1.html" },
    ]),
    list("velara", [
      {
        title: "2048 Mergerun",
        url: "https://velara.my/assets/games/2048.html",
      },
    ]),
  ]);
  assert.equal(spaced.length, 1);
  assert.deepEqual(
    Array.from(spaced[0].sources, (source) => source.name),
    ["gnmath", "velara"],
  );

  // Games whose titles only look similar still stay apart.
  const distinct = game.merge([
    list("aetheris", [
      { title: "10 Minutes Till Dawn", html: "assets/games/10.html" },
      { title: "20 Minutes Till Dawn", html: "assets/games/20.html" },
    ]),
  ]);
  assert.equal(distinct.length, 2);
});

test("provider spellings of one title fold into one card", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));

  const merged = game.merge([
    list("aetheris", [
      { title: "2048", html: "assets/games/2048.html" },
      { title: "Shapez.io", html: "assets/games/shapez.html" },
      { title: "GTA III", html: "assets/games/gta3.html" },
      { title: "The World's Hardest Game", html: "assets/games/twhg.html" },
      { title: "Red Ball 4: Volume 2", html: "assets/games/redball4vol2.html" },
    ]),
    list("velara", [
      {
        title: "2048 Game",
        url: "https://velara.my/assets/games/2048game.html",
      },
      { title: "Shapez", url: "https://velara.my/assets/games/shapez.html" },
      { title: "GTA 3", url: "https://velara.my/assets/games/gta3.html" },
      {
        title: "Worlds Hardest Game",
        url: "https://velara.my/assets/games/twhg.html",
      },
      {
        title: "Red Ball 4 Vol. 2",
        url: "https://velara.my/assets/games/redball42.html",
      },
    ]),
  ]);
  assert.equal(merged.length, 5);
  for (const card of merged) assert.equal(card.sources.length, 2);
});

test("remastered builds stay separate from the original", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));
  const merged = game.merge([
    list("aetheris", [
      { title: "Super Mario Bros", html: "assets/games/smb.html" },
      { title: "Super Mario Bros Remastered", html: "assets/games/smbr.html" },
    ]),
  ]);
  assert.equal(merged.length, 2);
});

test("one provider file under different names folds into one card", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));
  const merged = game.merge([
    list("aetheris", [
      { title: "Bloons Tower Defense 3", html: "assets/games/bloonsTD3.html" },
    ]),
    list("truffled", [
      { title: "Bloon TD3", url: "https://truffled.lol/games/btd3/index.html" },
    ]),
    list("velara", [
      { title: "Btd 3", url: "https://velara.my/assets/games/btd3.html" },
    ]),
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(
    Array.from(merged[0].sources, (source) => source.name),
    ["aetheris", "truffled", "velara"],
  );
});

test("provider compounds that hide articles still fold", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));
  const merged = game.merge([
    list("aetheris", [
      { title: "Bob the Robber 2", html: "assets/games/bobtherobber2.html" },
      {
        title: "The World's Hardest Game 3",
        html: "assets/games/theworldshardestgame3.html",
      },
    ]),
    list("velara", [
      {
        title: "Bobtherobber 2",
        url: "https://velara.my/assets/games/bobtherobber2.html",
      },
      {
        title: "Theworldshardestgame 3",
        url: "https://velara.my/assets/games/theworldshardestgame3.html",
      },
    ]),
  ]);
  assert.equal(merged.length, 2);
  for (const card of merged) assert.equal(card.sources.length, 2);
});

test("initials and split words still fold on the same provider file", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));
  const merged = game.merge([
    list("aetheris", [
      {
        title: "A Dance of Fire and Ice",
        html: "assets/games/adanceoffireandice.html",
      },
      { title: "Grow Denio", html: "assets/games/growdenio/index.html" },
    ]),
    list("selenite", [
      {
        title: "ADOFAI",
        url: "https://selenite.cc/resources/semag/adofai/index.html",
      },
    ]),
    list("velara", [
      {
        title: "Growden.io",
        url: "https://velara.my/assets/games/growdenio.html",
      },
    ]),
  ]);
  assert.equal(merged.length, 2);
  for (const card of merged) assert.equal(card.sources.length, 2);
});

test("acronyms and subtitles fold; sequels and different games stay apart", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));
  const merged = game.merge([
    list("aetheris", [
      { title: "Five Nights At Freddy's", html: "assets/games/FNAF.html" },
      {
        title: "Henry Stickmin: Escaping the Prison",
        html: "assets/games/escapingtheprison.html",
      },
      { title: "Rocket League", html: "assets/games/rl.html" },
      { title: "Moto X3M", html: "assets/games/moto.html" },
    ]),
    list("selenite", [
      {
        title: "FNAF",
        url: "https://selenite.cc/resources/semag/fnaf/index.html",
      },
      {
        title: "Rocket League Sideswipe",
        url: "https://nowgg.fun/apps/psyonix-studios/4656/rocket-league.html",
      },
      {
        title: "Moto X3M 2",
        url: "https://selenite.cc/resources/semag/motox3m2/index.html",
      },
    ]),
    list("velara", [
      {
        title: "Es Cap Ing The Prison",
        url: "https://velara.my/assets/games/escapingtheprison.html",
      },
    ]),
  ]);

  const bytitle = {};
  for (const card of merged) bytitle[card.title] = card;
  assert.ok(bytitle["Five Nights At Freddy's"]);
  assert.deepEqual(
    Array.from(bytitle["Five Nights At Freddy's"].sources, (s) => s.name),
    ["aetheris", "selenite"],
  );
  assert.deepEqual(
    Array.from(
      bytitle["Henry Stickmin: Escaping the Prison"].sources,
      (s) => s.name,
    ),
    ["aetheris", "velara"],
  );
  assert.ok(bytitle["Rocket League"]);
  assert.ok(bytitle["Rocket League Sideswipe"]);
  assert.ok(bytitle["Moto X3M"]);
  assert.ok(bytitle["Moto X3M 2"]);
  assert.equal(merged.length, 6);
});

test("different games that only share initials stay apart", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));

  // A fan game whose title has the same initials as FNAF 3.
  const fnaf = game.merge([
    list("aetheris", [
      { title: "Five Nights At Freddy's 3", html: "assets/games/FNAF3.html" },
    ]),
    list("gnmath", [
      {
        title: "Five Nights at Frickbear's 3",
        url: "https://gn-math.github.io/html/813-f3.html",
      },
    ]),
  ]);
  assert.equal(fnaf.length, 2);

  // Two installments whose initials match because both subtitles start with R.
  const isaac = game.merge([
    list("truffled", [
      {
        title: "The Binding Of Issac: Rebirth",
        url: "https://truffled.lol/games/psp/tboir/index.html",
      },
      {
        title: "The Binding Of Issac: Repentance",
        url: "https://truffled.lol/games/boi/index.html",
      },
    ]),
  ]);
  assert.equal(isaac.length, 2);
});

test("a bare title and its numbered first entry fold across providers", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));

  const merged = game.merge([
    list("aetheris", [
      { title: "Slope", html: "assets/games/slope.html" },
      { title: "Vex 1", html: "assets/games/vex1.html" },
      { title: "Slope 2", html: "assets/games/slope2.html" },
    ]),
    list("velara", [
      {
        title: "Slope 1",
        url: "https://velara.my/assets/games/slope1.html",
      },
    ]),
    list("truffled", [
      { title: "Vex", url: "https://truffled.lol/games/vex/index.html" },
    ]),
  ]);

  const bytitle = {};
  for (const card of merged) bytitle[card.title] = card;
  assert.ok(bytitle["Slope"]);
  assert.ok(bytitle["Slope 2"]);
  assert.ok(bytitle["Vex"]);
  assert.equal(bytitle["Slope"].sources.length, 2);
  assert.equal(bytitle["Vex"].sources.length, 2);
  assert.equal(bytitle["Slope 2"].sources.length, 1);
  assert.equal(merged.length, 3);
});

test("tags fold case-insensitively across providers", () => {
  const game = catalog();
  const list = (source, records) =>
    records.map((record) => game.normalize(record, source));

  const merged = game.merge([
    list("aetheris", [
      {
        title: "Alpha",
        html: "assets/games/alpha.html",
        tags: ["Action", "Skill"],
      },
    ]),
    list("selenite", [
      {
        title: "Alpha",
        url: "https://selenite.cc/resources/semag/alpha/index.html",
        tags: ["action", "platformer"],
      },
    ]),
  ]);

  assert.equal(merged.length, 1);
  assert.deepEqual(
    Array.from(merged[0].tags, (tag) => tag.toLowerCase()).sort(),
    ["action", "platformer", "skill"],
  );
});

test("the catalog script version matches in both loaders", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  const pick = (text) => /assets\/data\/games\.js\?v=([\w.-]+)/.exec(text);
  const maths = pick(read("../public/maths.html"));
  const player = pick(read("../public/js/player-data.js"));
  assert.ok(maths, "maths.html loads the catalog script");
  assert.ok(player, "player-data.js loads the catalog script");
  assert.equal(player[1], maths[1]);
});

test("a fast catalog failure does not resolve readiness before a working source", async () => {
  const { sandbox: c } = catalog();
  c.getcachedgames = async () => null;
  c.setcachedgames = () => {};
  c.dispatchEvent = () => {};
  c.console = { error() {} };
  let release;
  c.fetchjson = async (url) => {
    if (url !== "assets/data/aetheris.json") throw new Error("offline");
    return new Promise((resolve) => { release = resolve; });
  };
  let ready = false;
  const loading = c.loadgamesdata().then((games) => { ready = true; return games; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ready, false);
  release([{ id: "local-world", title: "World", html: "world.html" }]);
  assert.equal((await loading).length, 1);
});

test("empty and fully filtered providers remain retryable in a partial browser cache", async () => {
  const { sandbox: c, urls } = catalog();
  c.getcachedgames = async () => null;
  const writes = [];
  c.setcachedgames = (data, errors) => writes.push({ data, errors: Array.from(errors) });
  c.dispatchEvent = () => {};
  c.console = { error() {} };
  const payloads = [
    [{ id: "local", title: "Local", html: "local.html" }],
    [], { games: [{ name: "No target" }] }, [{ title: "Bad", location: "javascript:void(0)" }],
    { id: { name: "Missing directory" } },
  ];
  c.fetchjson = async url => payloads[urls.indexOf(url)];
  await c.loadgamesdata();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.games.length, 1);
  assert.deepEqual(writes.at(-1).errors.sort(), Array.from(urls).slice(1).sort());
  payloads[3] = [{ title: "Working", location: "working.html" }];
  await c.gamesretryfailed();
  assert.equal(c.games.length, 2);
  assert.deepEqual(writes.at(-1).errors.sort(), [urls[1], urls[2], urls[4]].sort());
  assert.equal(c.gamesLoading, false);
});

test("deep links refresh healthy providers during an outage and drop stale launch URLs", async () => {
  const { sandbox: c, urls, merge, normalize } = catalog();
  const seed = merge([[
    normalize({ title: "Saved", html: "old.html" }, "aetheris"),
    normalize({ title: "Gone", html: "gone.html" }, "aetheris"),
    normalize({ title: "Saved", url: "https://gn.test/backup" }, "gnmath"),
  ]]);
  c.getcachedgames = async () => ({ data: seed, errors: [urls[4]] });
  c.dispatchEvent = c.setcachedgames = () => {};
  c.console = { error() {} };
  await c.loadgamesdata();
  c.fetchjson = async url => url === urls[0] ? [
    { title: "Saved", html: "fresh.html" }, { title: "New", html: "new.html" },
  ] : [];
  await c.gamesretryfailed(true);
  assert.deepEqual(Array.from(c.games, game => game.title), ["New", "Saved"]);
  assert.equal(c.games[1].html, "fresh.html");
  assert.deepEqual(Array.from(c.games[1].sources, s => s.name), ["aetheris", "gnmath"]);
});

test("an incomplete forced refresh keeps the saved library until every provider recovers", async () => {
  const { sandbox: c, urls, merge, normalize } = catalog();
  const seed = merge([[normalize({ title: "Saved", html: "saved.html" }, "aetheris")]]);
  c.getcachedgames = async () => ({ data: seed, errors: [] });
  const writes = [];
  c.setcachedgames = data => writes.push(data);
  c.dispatchEvent = () => {};
  c.console = { error() {} };
  await c.loadgamesdata();
  const calls = [];
  c.fetchjson = async url => {
    calls.push(url);
    if (url === urls[0]) return [];
    return [{ name: "Other", url: "other.html", directory: "other" }];
  };
  await c.gamesretryfailed(true);
  assert.deepEqual(calls, Array.from(urls));
  assert.ok(c.games.some(game => game.title === "Saved"));
  assert.deepEqual(Array.from(c.gamesLoadErrors), [urls[0]]);
  assert.equal(writes.length, 0);
  c.fetchjson = async () => [{ title: "Fresh", html: "fresh.html" }];
  await c.gamesretryfailed();
  assert.deepEqual(Array.from(writes[0], game => game.title), ["Fresh", "Other"]);
});

test("retrying a partial cached library keeps usable cards and alternates through an outage", async () => {
  const { sandbox: c, merge, normalize } = catalog();
  const card = (source, name, href) => normalize({ title: name, id: href, url: href }, source);
  const seed = merge([
    [card("gnmath", "World", "https://gn.test/world"), card("gnmath", "Space", "https://gn.test/space")],
    [card("velara", "World", "https://vel.test/world")],
  ]);
  const urls = ["assets/data/aetheris.json", "/api/games/catalog/truffled"];
  c.getcachedgames = async () => ({ data: seed, errors: urls });
  const writes = [];
  c.setcachedgames = (data, errors) => writes.push({ data, errors: Array.from(errors) });
  c.dispatchEvent = () => {};
  c.console = { error() {} };
  await c.loadgamesdata();
  const calls = [];
  let offline = true;
  c.fetchjson = async url => {
    calls.push(url);
    if (offline || url !== urls[0]) throw new Error("offline");
    return [{ id: "local-world", title: "World", html: "world.html" }];
  };
  await c.gamesretryfailed();
  assert.equal(c.games, seed);
  assert.equal(writes.length, 0);
  offline = false;
  await c.gamesretryfailed();
  assert.deepEqual(calls, urls.concat(urls));
  assert.equal(c.games.length, 2);
  const world = c.games.find(g => g.title === "World");
  assert.equal(world.id, "local-world");
  assert.deepEqual(Array.from(world.sources, s => s.name), ["aetheris", "gnmath", "velara"]);
  assert.equal(writes.at(-1).data, c.games);
  assert.deepEqual(writes.at(-1).errors, [urls[1]]);
});
