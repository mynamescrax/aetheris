import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Execute the shipped playback state machine with deterministic timers, without
// loading third-party players or adding hooks/exports to production code.
function harness() {
  const listeners = {}, timers = new Map(), beacons = [], storage = new Map();
  let timerId = 0;
  const state = {
    document: { hidden: false, activeElement: null },
    window: {
      addEventListener(name, fn) {
        (listeners[name] ||= []).push(fn);
      },
    },
    player: {
      contentWindow: {},
      cloneNode() { return { ...this, contentWindow: null }; },
      replaceWith(next) {
        this.contentWindow = null;
        next.contentWindow = {};
      },
      focus() {
        state.document.activeElement = this;
        listeners.blur[0]();
      },
    },
    playerStatus: { textContent: "", classList: { add() {}, remove() {} } },
    hint: { textContent: "" }, source: { value: "0" },
    currentItem: { type: "movie", id: 550 }, currentEpisode: null,
    playerTimer: null, Date, Math, URL,
    location: { href: "https://aetheris.win/movies.html" },
    Aetheris: { storage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) } },
    uiBeacon: p => beacons.push(p), dbg() {}, urlHost: () => "test.invalid",
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const ctx = vm.createContext(state);
  vm.runInContext(fs.readFileSync(new URL("../public/js/movie-sources.js.v2.js", import.meta.url), "utf8"), ctx);
  // Open the provider the movies UI treats as the default.
  state.source.value = String(ctx.MOVIES_SOURCES.findIndex((p) => p.default === true));
  const source = fs.readFileSync(new URL("../public/js/movies-ui.js", import.meta.url), "utf8");
  const start = source.indexOf("  // Auto-fallback.");
  const end = source.indexOf("  function openPlayer(", start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end), ctx);
  ctx.setIframe();
  function message(state, extra = {}, sender = ctx.player.contentWindow) {
    for (const fn of listeners.message || [])
      fn({ source: sender, data: { type: "aetheris-movie-playback", state, ...extra } });
  }
  function pageError(status, attempt = ctx.attempt) {
    for (const fn of listeners.message || [])
      fn({
        source: ctx.player.contentWindow,
        data: { type: "aetheris-movie-page-error", aid: attempt.aid, status },
      });
  }
  function tick() {
    const [id, timer] = [...timers].at(-1);
    timers.delete(id);
    timer.fn();
  }
  return { ctx, message, pageError, tick, timers, beacons, listeners };
}

test("fallback prioritizes the ranked sources without reindexing", () => {
  const { ctx } = harness();
  const ids = [ctx.MOVIES_SOURCES[ctx.attempt.index].id];
  for (let i = 1; i < ctx.MOVIES_SOURCES.length; i++) {
    ctx.sourceFailed(ctx.attempt, "timeout");
    ids.push(ctx.MOVIES_SOURCES[ctx.attempt.index].id);
  }
  assert.deepEqual(ids, ["vidrock", "2embed", "vidapi"]);
  assert.equal(ctx.MOVIES_SOURCES.find((p) => p.default === true).id, "vidrock");
  assert.ok(
    !ctx.MOVIES_SOURCES.some((p) => p.id === "flixer"),
    "the dead provider must not be selectable",
  );
});

test("metadata does not permanently disable startup recovery", () => {
  const { ctx, message, tick, beacons } = harness();
  message("starting");
  message("ready", { paused: false });
  assert.equal(ctx.attempt.ready, true);
  tick();
  assert.equal(ctx.attempt.index, 1);
  assert.ok(beacons.some(b => b.ev === "startup-stall"));
});

test("late playback from a previous source cannot confirm or cancel recovery for its fallback", () => {
  const { ctx, message, tick, timers } = harness();
  const outgoing = ctx.player.contentWindow;
  tick();
  const watchdog = ctx.playerTimer;
  message("playing", {}, outgoing);
  message("ready", {}, { parent: outgoing });
  assert.equal(ctx.attempt.playing, false);
  assert.equal(ctx.attempt.ready, false);
  assert.equal(ctx.Aetheris.storage.getItem("movieSourceId"), undefined);
  assert.ok(timers.has(watchdog));

  message("playing", {}, { parent: ctx.player.contentWindow });
  assert.equal(ctx.attempt.playing, true);
  assert.equal(ctx.Aetheris.storage.getItem("movieSourceId"), "2embed");
  assert.equal(timers.size, 0);
});

test("restoring player focus during fallback does not count as a new click", () => {
  const { ctx, pageError, timers } = harness();
  ctx.player.focus();
  pageError(404);
  for (const timer of timers.values()) if (timer.ms === 0) timer.fn();
  assert.equal(ctx.document.activeElement, ctx.player);
  assert.equal(ctx.attempt.interacted, false);
  assert.equal(timers.get(ctx.playerTimer).ms, ctx.WATCHDOG_MS);
});

test("a paused ready player waits for a tap instead of counting idle time as failure", () => {
  const { message, timers } = harness();
  message("ready", { paused: true });
  assert.equal(timers.size, 0);
  message("starting");
  assert.equal(timers.size, 1);
});

test("a final time update at the stalled position cannot cancel fallback", () => {
  const { ctx, message, tick, timers } = harness();
  message("playing");
  message("buffering", { position: 100 });
  message("progress", { position: 101 });
  assert.equal(timers.size, 0);
  message("buffering", { position: 102 });
  message("progress", { position: 102 });
  tick();
  assert.equal(ctx.attempt.index, 1);
});

test("a cached movie page restores pagination and the selected episode", () => {
  const code = fs.readFileSync(new URL("../public/js/movies-ui.js", import.meta.url), "utf8");
  const events = {}, calls = [];
  const state = {
    window: { addEventListener(name, fn) { events[name] = fn; } },
    isLoading: false, more: { disabled: false }, nextPage: 2, searchTimer: null, clearTimeout,
    playerVersion: 0, seasonVersion: 0, detailsController: null, seasonController: null,
    invalidateListing() { state.more.disabled = true; }, stopPlayer() {},
    currentItem: { type: "tv" }, currentEpisode: { season: 2, episode: 3 },
    setIframe() { calls.push(state.currentEpisode.episode); }, loadListing(append) { calls.push(append); },
  };
  const start = code.indexOf("  var resumeListing");
  vm.runInNewContext(code.slice(start, code.indexOf("  document\n", start)), state);
  events.pagehide();
  events.pageshow({ persisted: true });
  assert.equal(state.more.disabled, false);
  state.isLoading = true;
  events.pagehide();
  events.pageshow({ persisted: true });
  assert.deepEqual(calls, [3, true, 3]);
});

test("ongoing progress clears stall recovery but persistent buffering switches source", () => {
  const { ctx, message, timers, tick, beacons } = harness();
  message("playing");
  assert.equal(timers.size, 0);
  message("buffering");
  assert.equal(timers.size, 1);
  const timer = [...timers.keys()][0];
  message("buffering");
  assert.equal([...timers.keys()][0], timer, "repeated waiting cannot postpone recovery forever");
  message("progress");
  assert.equal(timers.size, 0);
  message("buffering");
  tick();
  assert.equal(ctx.attempt.index, 1);
  assert.ok(beacons.some(b => b.ev === "stall"));
  assert.ok(beacons.every(b => b.aid && b.provider));
});

test("pause clears recovery and background tabs do not trigger false failures", () => {
  const { ctx, message, timers, tick } = harness();
  const start = ctx.attempt.index;
  message("playing"); message("buffering"); message("paused");
  assert.equal(timers.size, 0);
  message("buffering"); ctx.document.hidden = true; tick();
  assert.equal(ctx.attempt.index, start);
  assert.equal(timers.size, 1);
});

test("exhaustion is counted once and never says nothing played after confirmed playback", () => {
  const { ctx, message, beacons } = harness();
  message("playing");
  for (let i = 0; i < 5; i++) ctx.sourceFailed(ctx.attempt, "stall");
  ctx.sourceFailed(ctx.attempt, "stall");
  assert.equal(beacons.filter(b => b.ev === "exhausted").length, 0);
  const again = harness();
  for (let i = 0; i < 6; i++) again.ctx.sourceFailed(again.ctx.attempt, "timeout");
  assert.equal(again.beacons.filter(b => b.ev === "exhausted").length, 1);
});

test("a tagged provider page that is legally blocked ends the attempt immediately", () => {
  const { ctx, pageError, beacons } = harness();
  pageError(451);
  assert.equal(ctx.attempt.index, 1, "a legal block must not wait for the watchdog");
  assert.ok(beacons.some((b) => b.ev === "legal" && b.provider === "vidrock"));
  assert.match(ctx.hint.textContent, /legal restriction/);
});

test("a stale error page from an older attempt is ignored", () => {
  const { ctx, pageError } = harness();
  const previous = { aid: ctx.attempt.aid };
  ctx.setIframe();
  const index = ctx.attempt.index;
  pageError(451, previous);
  assert.equal(ctx.attempt.index, index);
});
