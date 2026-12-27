// Provider definitions are loaded immediately before this script.
(function () {
  "use strict";
  var grid = document.getElementById("grid");
  var status = document.getElementById("status");
  var search = document.getElementById("search");
  var more = document.getElementById("movies-more");
  var retry = document.getElementById("movies-retry");
  var modal = document.getElementById("modal");
  var player = document.getElementById("player");
  var playerStatus = document.getElementById("playerStatus");
  var hint = document.getElementById("playerHint");
  var source = document.getElementById("sourceSel");
  var season = document.getElementById("seasonSel");
  var episodes = document.getElementById("epBtns");
  var currentType = "all";
  var items = [];
  var nextPage = 1;
  var hasMore = true;
  var listingVersion = 0;
  var listingController = null;
  var isLoading = false;
  var searchTimer = null;
  var currentItem = null;
  var currentEpisode = null;
  var playerVersion = 0;
  var seasonVersion = 0;
  var detailsController = null;
  var seasonController = null;
  var playerTimer = null;
  var focusBeforeModal = null;
  var overflowBeforeModal = "";
  var featured = document.getElementById("featured");
  var featuredIndex = 0;
  var recentItems = readRecent();

  function readRecent() {
    try {
      var saved = JSON.parse(Aetheris.storage.getItem("moviesRecent") || "[]");
      return Array.isArray(saved)
        ? saved
            .filter(function (item) {
              return (
                item &&
                Number.isInteger(item.id) &&
                item.id > 0 &&
                (item.media_type === "movie" || item.media_type === "tv") &&
                typeof item.title === "string"
              );
            })
            .slice(0, 20)
        : [];
    } catch (_) {
      return [];
    }
  }

  function savedEpisode(id) {
    var record = recentItems.find(function (entry) { return entry.id === id && entry.media_type === "tv"; });
    var saved = record && record.resume;
    return saved && Number.isInteger(saved.season) && saved.season >= 0 &&
      Number.isInteger(saved.episode) && saved.episode > 0 ? saved : null;
  }

  function rememberItem(id, type, playingEpisode) {
    var item = items.concat(recentItems).find(function (entry) {
      return (
        entry.id === id &&
        (entry.media_type || (entry.title ? "movie" : "tv")) === type
      );
    });
    if (!item) return;
    var resume = type === "tv" && (playingEpisode || savedEpisode(id));
    recentItems = recentItems.filter(function (entry) {
      return entry.id !== id || entry.media_type !== type;
    });
    recentItems.unshift({
      id: id,
      media_type: type,
      title: String(item.title || item.name || "Untitled"),
      release_date: item.release_date || item.first_air_date || "",
      poster_path: item.poster_path,
      backdrop_path: item.backdrop_path,
      vote_average: item.vote_average,
      ...(resume ? { resume: resume } : {}),
    });
    recentItems = recentItems.slice(0, 20);
    Aetheris.storage.setItem("moviesRecent", JSON.stringify(recentItems));
  }

  function renderRecent() {
    var rail = document.getElementById("recent-rail");
    rail.replaceChildren();
    var visible = recentItems.filter(function (item) {
      return currentType === "all" || item.media_type === currentType;
    });
    document.getElementById("recent-section").hidden =
      !!search.value.trim() || !visible.length;
    visible.forEach(function (item) {
      var card = document.createElement("button");
      card.type = "button";
      card.className = "card recent-card";
      card.dataset.recentKey = item.media_type + ":" + item.id;
      var resume = item.media_type === "tv" && savedEpisode(item.id);
      var action = resume ? "Resume S" + resume.season + " E" + resume.episode : "Watch again";
      card.setAttribute("aria-label", resume ? item.title + ": " + action : "Watch " + item.title + " again");
      var image = document.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      var path = item.backdrop_path || item.poster_path;
      image.src = Aetheris.imageUrl(
        typeof path === "string" && path.startsWith("/")
          ? "https://image.tmdb.org/t/p/w780" + path
          : Aetheris.placeholder,
      );
      image.onerror = function () {
        image.onerror = null;
        image.src = Aetheris.placeholder;
      };
      var info = document.createElement("div");
      info.className = "info";
      var title = document.createElement("div");
      title.className = "card-title";
      title.textContent = item.title;
      var meta = document.createElement("div");
      meta.className = "card-meta";
      meta.textContent =
        (item.media_type === "tv" ? "TV series" : "Movie") + " · " + action;
      info.append(title, meta);
      card.append(image, info);
      card.addEventListener("click", function () {
        playItem(item);
      });
      rail.appendChild(card);
    });
  }

  function playItem(item) {
    openPlayer(
      item.id,
      item.media_type || (item.title ? "movie" : "tv"),
      String(item.title || item.name || "Untitled"),
      String(item.release_date || item.first_air_date || "").slice(0, 4),
      Number.isFinite(item.vote_average) && item.vote_average > 0
        ? item.vote_average.toFixed(1)
        : "N/A",
    );
  }

  function renderFeatured() {
    var selection = items
      .filter(function (item) {
        return item.backdrop_path && item.backdrop_path.startsWith("/");
      })
      .slice(0, 5);
    featured.hidden = !!search.value.trim() || !selection.length;
    if (featured.hidden) return;
    featuredIndex = Math.min(featuredIndex, selection.length - 1);
    var item = selection[featuredIndex];
    var art = document.getElementById("featured-art");
    art.hidden = false;
    art.onerror = function () {
      art.hidden = true;
    };
    art.src = Aetheris.imageUrl(
      "https://image.tmdb.org/t/p/w1280" + item.backdrop_path,
    );
    document.getElementById("featured-title").textContent =
      item.title || item.name;
    document.getElementById("featured-meta").textContent =
      (item.vote_average > 0
        ? "★ " + Number(item.vote_average).toFixed(1) + "   ·   "
        : "") +
      String(item.release_date || item.first_air_date || "").slice(0, 4) +
      "   ·   " +
      ((item.media_type || (item.title ? "movie" : "tv")) === "tv"
        ? "TV series"
        : "Movie");
    document.getElementById("featured-overview").textContent =
      item.overview || "Discover one of this week’s most popular titles.";
    document.getElementById("featured-play").onclick = function () {
      playItem(item);
    };
    var pagination = document.getElementById("featured-pagination");
    pagination.replaceChildren();
    selection.forEach(function (entry, index) {
      var button = document.createElement("button");
      button.type = "button";
      button.setAttribute(
        "aria-label",
        "Feature " + (entry.title || entry.name),
      );
      button.setAttribute("aria-pressed", String(index === featuredIndex));
      button.textContent = String(index + 1).padStart(2, "0");
      button.onclick = function () {
        featuredIndex = index;
        renderFeatured();
        pagination.children[index].focus();
      };
      pagination.appendChild(button);
    });
  }

  // Console logging, plus /movie-ping beacons for key moments. Beacons only
  // carry TMDB ids, the source index and hostnames.
  function dbg() {
    try {
      console.log.apply(console, ["[movies]"].concat([].slice.call(arguments)));
    } catch (e) {}
  }

  function uiBeacon(params) {
    try {
      var q = "?ui=1";
      for (var k in params) {
        if (Object.prototype.hasOwnProperty.call(params, k))
          q += "&" + k + "=" + encodeURIComponent(params[k]);
      }
      new Image().src = "/movie-ping" + q;
    } catch (e) {}
  }

  function urlHost(url) {
    try {
      return new URL(url, location.href).host;
    } catch (e) {
      return "?";
    }
  }

  // Capture-phase: resource load failures (broken posters, dead provider
  // assets — Safari renders those as "?") never reach window.onerror.
  window.addEventListener(
    "error",
    function (e) {
      var t = e.target;
      if (t && t !== window && (t.src || t.href))
        dbg("resource failed:", t.tagName, (t.src || t.href).slice(0, 160));
    },
    true,
  );

  async function json(url, controller) {
    var timer = setTimeout(function () {
      controller.abort();
    }, 15000);
    try {
      var response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        var error = new Error("HTTP " + response.status);
        // 502/503 carry a readable reason (e.g. search not configured).
        if (response.status === 502 || response.status === 503) {
          try {
            var body = await response.json();
            if (body && typeof body.error === "string" && body.error)
              error.serverMessage = body.error;
          } catch (_) {}
        }
        throw error;
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function render() {
    renderFeatured();
    renderRecent();
    var browsing = !search.value.trim();
    var rail = document.getElementById("trending-rail");
    rail.replaceChildren();
    document.getElementById("trending-section").hidden =
      !browsing || !items.length;
    document.getElementById("catalogue-title").textContent = browsing
      ? "Explore the collection"
      : "Search results";
    document.getElementById("catalogue-count").textContent =
      items.length + " titles" + (hasMore ? " · More to discover" : "");
    var fragment = document.createDocumentFragment();
    items.forEach(function (item, index) {
      var title = String(item.title || item.name || "Untitled");
      var year = String(item.release_date || item.first_air_date || "").slice(
        0,
        4,
      );
      var type = item.media_type || (item.title ? "movie" : "tv");
      var rating =
        Number.isFinite(item.vote_average) && item.vote_average > 0
          ? item.vote_average.toFixed(1)
          : "N/A";
      var card = document.createElement("button");
      card.type = "button";
      card.className = "card";
      card.setAttribute(
        "aria-label",
        title +
          (year ? " (" + year + ")" : "") +
          (type === "tv" ? ", TV show" : ", movie"),
      );
      var image = document.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.src = Aetheris.imageUrl(
        typeof item.poster_path === "string" && item.poster_path.startsWith("/")
          ? TMDB_IMG + item.poster_path
          : Aetheris.placeholder,
      );
      image.onerror = function () {
        image.onerror = null;
        image.src = Aetheris.placeholder;
      };
      var info = document.createElement("div");
      info.className = "info";
      var name = document.createElement("div");
      name.className = "card-title";
      name.textContent = title;
      var meta = document.createElement("div");
      meta.className = "card-meta";
      meta.textContent =
        (year || "—") +
        " · " +
        (rating === "N/A" ? "Not rated" : rating + "/10");
      info.append(name, meta);
      card.append(image, info);
      if (type === "tv") {
        var badge = document.createElement("span");
        badge.className = "card-badge";
        badge.textContent = "TV";
        card.appendChild(badge);
      }
      card.addEventListener("click", function () {
        openPlayer(item.id, type, title, year, rating);
      });
      if (browsing && index < 10) {
        var ranked = card.cloneNode(true);
        ranked.className = "card ranked-card";
        var landscape = ranked.querySelector("img");
        if (
          typeof item.backdrop_path === "string" &&
          item.backdrop_path.startsWith("/")
        ) {
          landscape.src = Aetheris.imageUrl(
            "https://image.tmdb.org/t/p/w780" + item.backdrop_path,
          );
        }
        landscape.onerror = function () {
          landscape.onerror = null;
          landscape.src = Aetheris.placeholder;
        };
        var rank = document.createElement("span");
        rank.className = "rank-number";
        rank.textContent = String(index + 1).padStart(2, "0");
        ranked.appendChild(rank);
        ranked.addEventListener("click", function () {
          playItem(item);
        });
        rail.appendChild(ranked);
      }
      fragment.appendChild(card);
    });
    grid.replaceChildren(fragment);
    more.hidden = !hasMore;
  }

  function invalidateListing() {
    listingVersion++;
    if (listingController) listingController.abort();
    isLoading = false;
    more.disabled = true;
  }

  async function loadListing(append) {
    if (append && (isLoading || !hasMore)) return;
    if (!append) {
      invalidateListing();
      items = [];
      nextPage = 1;
      hasMore = true;
      grid.replaceChildren();
      featured.hidden = true;
      featuredIndex = 0;
      document.getElementById("trending-section").hidden = true;
      document.getElementById("catalogue-count").textContent = "";
    }
    var version = listingVersion;
    var query = search.value.trim();
    var page = nextPage;
    var endpoint = query
      ? "/search/" + (currentType === "all" ? "multi" : currentType)
      : "/trending/" + currentType + "/week";
    var url =
      TMDB_API +
      endpoint +
      "?page=" +
      page +
      (query ? "&query=" + encodeURIComponent(query) : "");
    var controller = new AbortController();
    listingController = controller;
    isLoading = true;
    more.disabled = true;
    more.textContent = "Loading…";
    retry.hidden = true;
    status.textContent = query ? "Searching…" : "Loading…";
    dbg(
      "listing:",
      currentType,
      query ? "q=" + query : "trending",
      "page=" + page,
    );
    try {
      var data = await json(url, controller);
      if (version !== listingVersion) return;
      if (!data || !Array.isArray(data.results)) throw new Error("Invalid movie listing.");
      var rows = data.results;
      dbg("listing ok:", rows.length, "raw,", data.total_pages + " pages");
      rows = rows.filter(function (item) {
        return item && item.id && item.media_type !== "person";
      });
      var seen = new Set(
        items.map(function (item) {
          return (item.media_type || currentType) + ":" + item.id;
        }),
      );
      rows.forEach(function (item) {
        var key = (item.media_type || currentType) + ":" + item.id;
        if (!seen.has(key)) {
          items.push(item);
          seen.add(key);
        }
      });
      hasMore = page < Math.min(Number(data.total_pages) || 1, 500);
      nextPage = page + 1;
      render();
      status.textContent = items.length
        ? ""
        : "No results found. Try a different search.";
    } catch (err) {
      if (version !== listingVersion) return;
      dbg("listing FAILED:", currentType, query || "(trending)");
      status.textContent =
        (err && err.serverMessage) ||
        "Could not load " +
          (query ? "search results" : "titles") +
          ". Check your connection and try again.";
      retry.hidden = false;
      more.hidden = !append;
    } finally {
      if (version === listingVersion) {
        isLoading = false;
        more.disabled = false;
        more.textContent = "Load more";
      }
    }
  }

  function stopPlayer() {
    clearTimeout(playerTimer);
    attempt = null;
    player.onload = null;
    player.src = "about:blank";
    playerStatus.classList.add("hidden");
  }

  function showEpisodeError(message, retryAction) {
    episodes.replaceChildren();
    var text = document.createElement("span");
    text.textContent = message;
    var button = document.createElement("button");
    button.type = "button";
    button.className = "ep-btn";
    button.textContent = "Retry";
    button.addEventListener("click", retryAction);
    episodes.append(text, button);
  }

  async function loadTvDetails() {
    var item = currentItem;
    var version = playerVersion;
    if (!item) return;
    if (detailsController) detailsController.abort();
    var controller = (detailsController = new AbortController());
    season.replaceChildren();
    season.disabled = true;
    source.disabled = true;
    episodes.textContent = "Loading seasons…";
    try {
      var data = await json(TMDB_API + "/tv/" + item.id, controller);
      if (version !== playerVersion || currentItem !== item) return;
      var seasons = Array.isArray(data.seasons)
        ? data.seasons.filter(function (s) {
            return (
              Number.isInteger(s.season_number) &&
              s.season_number >= 0 &&
              s.episode_count !== 0
            );
          })
        : [];
      if (!seasons.length && Number.isInteger(data.number_of_seasons)) {
        for (var n = 1; n <= Math.min(data.number_of_seasons, 100); n++)
          seasons.push({ season_number: n });
      }
      if (!seasons.length) throw new Error("No seasons available.");
      seasons.forEach(function (s) {
        var option = document.createElement("option");
        option.value = s.season_number;
        option.textContent =
          s.season_number === 0 ? "Specials" : "Season " + s.season_number;
        season.appendChild(option);
      });
      var resume = savedEpisode(item.id);
      season.value = resume && seasons.some(s => s.season_number === resume.season)
        ? String(resume.season) : seasons.some(function (s) {
        return s.season_number === 1;
      })
        ? "1"
        : String(seasons[0].season_number);
      season.disabled = false;
      loadSeason();
    } catch (_) {
      if (version === playerVersion && currentItem === item) {
        dbg("seasons FAILED for tmdb=" + item.id);
        showEpisodeError("Could not load seasons.", loadTvDetails);
      }
    }
  }

  async function loadSeason() {
    var item = currentItem;
    if (!item || item.type !== "tv") return;
    var selectedSeason = Number(season.value);
    if (!Number.isInteger(selectedSeason) || selectedSeason < 0) return;
    var version = ++seasonVersion;
    if (seasonController) seasonController.abort();
    var controller = (seasonController = new AbortController());
    currentEpisode = null;
    source.disabled = true;
    stopPlayer();
    episodes.textContent = "Loading episodes…";
    try {
      var data = await json(
        TMDB_API + "/tv/" + item.id + "/season/" + selectedSeason,
        controller,
      );
      if (version !== seasonVersion || currentItem !== item) return;
      var list = Array.isArray(data.episodes)
        ? data.episodes.filter(function (ep) {
            return Number.isInteger(ep.episode_number) && ep.episode_number > 0;
          })
        : [];
      episodes.replaceChildren();
      list.forEach(function (episode) {
        var button = document.createElement("button");
        button.type = "button";
        button.className = "ep-btn";
        button.textContent = episode.episode_number;
        button.title = episode.name || "Episode " + episode.episode_number;
        button.setAttribute(
          "aria-label",
          "Episode " + episode.episode_number + ": " + button.title,
        );
        button.addEventListener("click", function () {
          currentEpisode = {
            season: selectedSeason,
            episode: episode.episode_number,
          };
          episodes.querySelectorAll("button").forEach(function (b) {
            b.classList.toggle("active", b === button);
            b.setAttribute("aria-pressed", String(b === button));
          });
          source.disabled = false;
          setIframe();
        });
        episodes.appendChild(button);
      });
      if (list.length) {
        var resume = savedEpisode(item.id);
        var index = resume && resume.season === selectedSeason
          ? list.findIndex(ep => ep.episode_number === resume.episode) : -1;
        episodes.children[Math.max(0, index)].click();
      }
      else {
        dbg("no episodes for tmdb=" + item.id, "season=" + selectedSeason);
        episodes.textContent = "No episodes are available for this season.";
      }
    } catch (_) {
      if (version === seasonVersion && currentItem === item) {
        dbg("episodes FAILED for tmdb=" + item.id, "season=" + selectedSeason);
        showEpisodeError("Could not load episodes.", loadSeason);
      }
    }
  }

  // Auto-fallback. movie-proxy-client.js reports when a feature-length video
  // is ready or playing; a source that hasn't done so within WATCHDOG_MS is
  // swapped for the next untried one for this title/episode. The iframe load
  // event can't be used for this: it fires for error pages too. The relay's
  // own error pages (tagged with this attempt's aid) report immediately, so a
  // legal block or dead watch page doesn't cost a 45-second wait.
  var WATCHDOG_MS = 45000;
  // The user clicked into the player (e.g. a play overlay): give it longer.
  var INTERACTION_MS = 60000;
  // A video with a source is waiting for a tap; let the user get to it.
  var ARMED_MS = 90000;
  var attempt = null;
  var triedSources = {};
  var triedKey = "";
  var roundPlayed = false;
  var attemptSequence = 0;
  var sessionId =
    Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  function playKey() {
    return (
      currentItem.type +
      ":" +
      currentItem.id +
      (currentEpisode
        ? ":" + currentEpisode.season + "x" + currentEpisode.episode
        : "")
    );
  }

  function nextUntriedSource() {
    var next = -1;
    MOVIES_SOURCES.forEach(function (provider, i) {
      if (
        !triedSources[i] &&
        (next < 0 || provider.fallbackRank < MOVIES_SOURCES[next].fallbackRank)
      )
        next = i;
    });
    return next;
  }

  function attemptBeacon(ev, current, extra) {
    var params = {
      ev: ev,
      src: String(current.index),
      kind: current.kind,
      id: String(current.id),
      aid: current.aid,
      season: current.season,
      episode: current.episode,
    };
    // name keeps the server-side report right even if the source order changes
    var provider = MOVIES_SOURCES[current.index];
    if (provider && provider.name) params.name = provider.name;
    if (provider && provider.id) params.provider = provider.id;
    if (extra) params.host = extra;
    uiBeacon(params);
  }

  // The relay answers a top-level provider navigation that failed with a
  // small tagged page; this is the only message that can end an attempt
  // before the watchdog fires. Nested frames and asset failures are ignored.
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (
      !data ||
      data.type !== "aetheris-movie-page-error" ||
      !attempt ||
      attempt.failed ||
      data.aid !== attempt.aid ||
      !fromPlayer(event.source)
    )
      return;
    var status = Number(data.status);
    playerStatus.textContent = "Loading fallback source…";
    sourceFailed(
      attempt,
      status === 451 ? "legal" : status === 404 || status === 410
        ? "missing"
        : "page-error",
    );
  });

  function armWatchdog(ms, reason) {
    clearTimeout(playerTimer);
    var current = attempt;
    playerTimer = setTimeout(function () {
      if (attempt !== current || current.failed) return;
      if (document.hidden) {
        armWatchdog(ms, reason);
        return;
      }
      sourceFailed(current, reason || "timeout");
    }, ms);
  }

  function sourceFailed(failed, reason) {
    if (!failed || failed.failed || attempt !== failed) return;
    failed.failed = true;
    clearTimeout(playerTimer);
    var provider = MOVIES_SOURCES[failed.index] || { name: "This source" };
    dbg("source FAILED (" + reason + "):", provider.name);
    attemptBeacon(reason, failed);
    var problem =
      reason === "legal"
        ? " is unavailable in your region (legal restriction)"
        : reason === "missing"
          ? " has no copy of this title"
          : "";
    var next = nextUntriedSource();
    if (next < 0) {
      playerStatus.classList.add("hidden");
      hint.textContent =
        (problem ? provider.name + problem + ". " : "") +
        (roundPlayed
          ? "Playback couldn't recover. Pick a source to retry, or try again later."
          : "No source could play this right now. Try again later, or pick a source to retry it.");
      if (!roundPlayed) attemptBeacon("exhausted", failed);
      return;
    }
    source.value = String(next);
    setIframe(true);
    hint.textContent =
      provider.name +
      (problem ||
        (failed.playing ? " stopped playing, trying " : " didn't start, trying ")) +
      (problem ? ", trying " : "") +
      MOVIES_SOURCES[next].name +
      "…";
  }

  // True when win is the player frame or one of its descendants.
  function fromPlayer(win) {
    var w = win;
    for (var i = 0; i < 10 && w; i++) {
      if (w === player.contentWindow) return true;
      var parent = null;
      try {
        parent = w.parent;
      } catch (e) {
        return false;
      }
      if (!parent || parent === w) return false;
      w = parent;
    }
    return false;
  }

  window.addEventListener("message", function (event) {
    var data = event.data;
    if (
      !data ||
      data.type !== "aetheris-movie-playback" ||
      !attempt ||
      !fromPlayer(event.source)
    )
      return;
    var current = attempt;
    if (current.failed) return;
    if (data.state === "starting" && !current.playing) {
      current.interacted = true;
      armWatchdog(INTERACTION_MS, "startup-stall");
      return;
    }
    if (data.state === "progress") {
      if (current.playing) {
        if (current.buffering && Number.isFinite(current.stallPosition) &&
            !(data.position > current.stallPosition)) return;
        current.buffering = false;
        clearTimeout(playerTimer);
        hint.textContent = "";
      }
      return;
    }
    if (data.state === "paused" || data.state === "ended") {
      current.buffering = false;
      clearTimeout(playerTimer);
      return;
    }
    if (data.state === "buffering" && current.playing && !current.buffering) {
      current.buffering = true;
      current.stallPosition = data.position;
      hint.textContent =
        "Buffering… If this source stays stuck, we'll try another.";
      armWatchdog(45000, "stall");
      return;
    }
    if (data.state === "ready" || data.state === "playing") {
      if (!current.ready) {
        current.ready = true;
        clearTimeout(playerTimer);
        if (
          (current.interacted || data.paused === false) &&
          data.state !== "playing"
        )
          armWatchdog(INTERACTION_MS, "startup-stall");
        playerStatus.classList.add("hidden");
        hint.textContent =
          data.state === "ready"
            ? "If it doesn't start on its own, press play."
            : "";
        dbg("player ready:", data.host, "duration=" + data.duration);
        attemptBeacon("ready", current, data.host);
      }
      if (data.state === "playing" && !current.playing) {
        current.playing = true;
        roundPlayed = true;
        current.buffering = false;
        clearTimeout(playerTimer);
        hint.textContent = "";
        attemptBeacon("playing", current, data.host);
        if (current.kind === "tv") rememberItem(current.id, "tv", { season: current.season, episode: current.episode });
        // Remember the source that actually worked.
        Aetheris.storage.setItem("movieSourceIdx", String(current.index));
        Aetheris.storage.setItem(
          "movieSourceId",
          MOVIES_SOURCES[current.index].id,
        );
      }
    } else if (data.state === "armed" && !current.ready && !current.armed) {
      current.armed = true;
      playerStatus.classList.add("hidden");
      hint.textContent =
        "Press play to start. Nothing happening? Try another source.";
      dbg("player waiting for play:", data.host);
      armWatchdog(ARMED_MS);
    } else if (data.state === "error") {
      // Only feature-length media errors reach here, not failed ad videos.
      // Allow the provider to recover internally before switching sources.
      dbg("player media error:", data.host, data.detail);
      if (!current.buffering) {
        current.buffering = true;
        armWatchdog(15000, "media-error");
      }
    }
  });

  // Focus moving into the iframe means the user clicked the player.
  window.addEventListener("blur", function () {
    var current = attempt;
    if (!current) return;
    setTimeout(function () {
      if (
        attempt === current &&
        !current.failed &&
        document.activeElement === player &&
        !current.playing &&
        !current.interacted
      ) {
        current.interacted = true;
        armWatchdog(INTERACTION_MS, "startup-stall");
      }
    }, 0);
  });

  function setIframe(auto) {
    if (!currentItem || (currentItem.type === "tv" && !currentEpisode)) return;
    var index = Number(source.value);
    var provider = MOVIES_SOURCES[index];
    if (!provider) return;
    var selection = currentEpisode || { season: 1, episode: 1 };
    var url = provider.url(
      currentItem.type,
      currentItem.id,
      selection.season,
      selection.episode,
    );
    var key = playKey();
    // A manual pick (or a new title/episode) starts a fresh fallback round.
    if (auto !== true || key !== triedKey) {
      triedSources = {};
      triedKey = key;
      roundPlayed = false;
    }
    triedSources[index] = true;
    var current = {
      index: index,
      kind: currentItem.type,
      id: currentItem.id,
      aid: sessionId + "-" + ++attemptSequence,
      season: currentItem.type === "tv" ? selection.season : "",
      episode: currentItem.type === "tv" ? selection.episode : "",
      failed: false,
      buffering: false,
      ready: false,
      playing: false,
      armed: false,
      interacted: false,
    };
    playerStatus.textContent = "Loading " + provider.name + "…";
    playerStatus.classList.remove("hidden");
    if (auto !== true) hint.textContent = "";
    dbg(
      "play:",
      provider.name,
      currentItem.type,
      "tmdb=" + currentItem.id,
      currentItem.type === "tv"
        ? "s=" + selection.season + "e=" + selection.episode
        : "",
      "via=" + urlHost(url),
      auto === true ? "(auto)" : "",
    );
    attemptBeacon(auto === true ? "autoplay" : "play", current, urlHost(url));
    // Navigating in place reuses contentWindow, so queued playback messages
    // from the old page would look like they came from this attempt.
    var frame = player.cloneNode(false);
    frame.onload = function () {
      if (attempt !== current || current.failed) return;
      playerStatus.classList.add("hidden");
      dbg("player frame loaded:", urlHost(frame.src));
      attemptBeacon("loaded", current);
    };
    // Tag only the outer watch-page navigation so the relay can turn a blocked
    // or missing page into an immediate, attempt-scoped error message.
    frame.src =
      url +
      (url.indexOf("?") >= 0 ? "&" : "?") +
      "attempt=" +
      encodeURIComponent(current.aid);
    // Restoring focus can fire blur. Start tracking clicks after the transfer.
    var restoreFocus = document.activeElement === player;
    attempt = null;
    player.replaceWith(frame);
    player = frame;
    if (restoreFocus) player.focus();
    attempt = current;
    armWatchdog(WATCHDOG_MS);
  }

  function openPlayer(id, type, title, year, rating) {
    rememberItem(id, type);
    playerVersion++;
    seasonVersion++;
    if (detailsController) detailsController.abort();
    if (seasonController) seasonController.abort();
    stopPlayer();
    currentItem = { id: id, type: type };
    currentEpisode = null;
    focusBeforeModal = document.activeElement;
    overflowBeforeModal = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    modal.classList.add("open");
    var titleEl = document.getElementById("modalTitle");
    titleEl.textContent = title;
    var subtitle = document.createElement("small");
    subtitle.textContent =
      year + (rating !== "N/A" ? " · " + rating + "/10" : "");
    titleEl.appendChild(subtitle);
    source.replaceChildren();
    MOVIES_SOURCES.forEach(function (provider, i) {
      var option = document.createElement("option");
      option.value = i;
      option.textContent = provider.name;
      source.appendChild(option);
    });
    // Bumping sourceDefaultVersion resets everyone's saved source to the
    // default once.
    var defaultIndex = MOVIES_SOURCES.findIndex(function (provider) {
      return provider.default === true;
    });
    if (defaultIndex < 0) defaultIndex = 0;
    var sourceDefaultVersion = "vidrock-default-20261124b";
    var savedVersion = Aetheris.storage.getItem("movieSourceVersion");
    var savedId = Aetheris.storage.getItem("movieSourceId");
    var saved = MOVIES_SOURCES.findIndex(function (provider) {
      return provider.id === savedId;
    });
    if (saved < 0) saved = Number(Aetheris.storage.getItem("movieSourceIdx"));
    source.value =
      savedVersion === sourceDefaultVersion &&
      Aetheris.storage.getItem("movieSourceIdx") !== null &&
      Number.isInteger(saved) &&
      MOVIES_SOURCES[saved]
        ? String(saved)
        : String(defaultIndex);
    Aetheris.storage.setItem("movieSourceId", MOVIES_SOURCES[Number(source.value)].id);
    Aetheris.storage.setItem("movieSourceIdx", source.value);
    Aetheris.storage.setItem("movieSourceVersion", sourceDefaultVersion);
    source.disabled = type === "tv";
    document.getElementById("epBar").classList.toggle("visible", type === "tv");
    hint.textContent = "";
    dbg(
      "open:",
      type,
      "tmdb=" + id,
      JSON.stringify(title),
      "defaultSrc=" + source.value,
    );
    uiBeacon({ ev: "open", kind: type, id: String(id) });
    document.getElementById("modalClose").focus();
    if (type === "tv") loadTvDetails();
    else setIframe();
  }

  function closeModal() {
    playerVersion++;
    seasonVersion++;
    if (detailsController) detailsController.abort();
    if (seasonController) seasonController.abort();
    Aetheris.exitExpanded();
    stopPlayer();
    modal.classList.remove("open");
    document.body.style.overflow = overflowBeforeModal;
    currentItem = null;
    currentEpisode = null;
    var recentKey =
      focusBeforeModal && focusBeforeModal.classList.contains("recent-card")
        ? focusBeforeModal.dataset.recentKey
        : null;
    renderRecent();
    if (recentKey) {
      var recentButton = Array.from(
        document.getElementById("recent-rail").children,
      ).find(function (button) {
        return button.dataset.recentKey === recentKey;
      });
      if (recentButton) recentButton.focus();
    } else if (focusBeforeModal && focusBeforeModal.isConnected) {
      focusBeforeModal.focus();
    }
  }

  document.querySelectorAll(".mode-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      currentType = button.dataset.type;
      document.querySelectorAll(".mode-btn").forEach(function (b) {
        b.classList.toggle("active", b === button);
        b.setAttribute("aria-pressed", String(b === button));
      });
      clearTimeout(searchTimer);
      renderRecent();
      loadListing(false);
    });
  });
  search.addEventListener("input", function () {
    clearTimeout(searchTimer);
    invalidateListing();
    renderRecent();
    status.textContent = "Searching…";
    searchTimer = setTimeout(function () {
      loadListing(false);
    }, 300);
  });
  more.addEventListener("click", function () {
    loadListing(true);
  });
  retry.addEventListener("click", function () {
    loadListing(items.length > 0);
  });
  source.addEventListener("change", function () {
    Aetheris.storage.setItem("movieSourceIdx", source.value);
    Aetheris.storage.setItem(
      "movieSourceId",
      MOVIES_SOURCES[Number(source.value)].id,
    );
    dbg(
      "source switched to:",
      source.value,
      (MOVIES_SOURCES[Number(source.value)] || {}).name,
    );
    setIframe();
  });
  season.addEventListener("change", loadSeason);
  document.getElementById("modalClose").addEventListener("click", closeModal);
  document.getElementById("modalFs").addEventListener("click", function () {
    Aetheris.fullscreen(document.querySelector(".player-wrap"));
  });
  modal.addEventListener("click", function (event) {
    if (event.target === modal) closeModal();
  });
  document.addEventListener("keydown", function (event) {
    if (!modal.classList.contains("open")) return;
    if (event.key === "Escape") closeModal();
    if (event.key !== "Tab") return;
    var controls = Array.from(
      modal.querySelectorAll(
        "button:not(:disabled), select:not(:disabled), iframe",
      ),
    ).filter(function (el) {
      return el.offsetParent !== null;
    });
    var first = controls[0],
      last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  var resumeListing = null;
  window.addEventListener("pagehide", function () {
    resumeListing = isLoading ? nextPage > 1 : more.disabled ? false : null;
    clearTimeout(searchTimer);
    invalidateListing();
    playerVersion++;
    seasonVersion++;
    if (detailsController) detailsController.abort();
    if (seasonController) seasonController.abort();
    stopPlayer();
  });
  window.addEventListener("pageshow", function (event) {
    if (!event.persisted) return;
    if (resumeListing !== null) loadListing(resumeListing);
    else more.disabled = false;
    if (!currentItem) return;
    if (currentItem.type !== "tv" || currentEpisode) setIframe();
    else if (season.value) loadSeason();
    else loadTvDetails();
  });
  document
    .getElementById("recent-clear")
    .addEventListener("click", function () {
      recentItems = [];
      Aetheris.storage.removeItem("moviesRecent");
      renderRecent();
      search.focus();
    });
  renderRecent();
  loadListing(false);
})();
