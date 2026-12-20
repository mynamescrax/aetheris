"use strict";

// scramjet bootstrap shared by index.html, cheats.html, search.html and load.js.
// controller.api.js reads $scramjet.defaultConfig as soon as it runs, so it
// has to load after scramjet.js.

(function () {
  // Bump when the serve-time scramjet patches in index.js change. The bundle
  // URL is otherwise the same across deploys, so a browser or a Cloudflare
  // edge node that cached the old copy keeps the old same-origin guard (which
  // aborts every local game) until its cache expires. The server marks a
  // versioned URL immutable and an unversioned one no-cache.
  var PROXY_ENGINE_VERSION = "20261220.1";
  var SCRAMJET_CORE_SRC = "/v/c/core.js?v=" + PROXY_ENGINE_VERSION;
  var SCRAMJET_CONTROLLER_SRC =
    "/v/r/api.js?v=" + PROXY_ENGINE_VERSION;
  // Keep this in sync with settings.js's transport default. Apple devices
  // get epoxy because libcurl's WASM build does not start there.
  var APPLE_UA_CHECK =
    /iP(hone|ad|od)/.test(navigator.userAgent) ||
    /Macintosh/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  function loadscript(src) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var script = document.querySelector('script[src="' + src + '"]');
        if (script) script.remove();
        reject(
          new Error(
            "Timed out loading " + src + ". Check your connection and retry.",
          ),
        );
      }, 15000);
      function loaded() {
        clearTimeout(timer);
        resolve();
      }
      function failed() {
        clearTimeout(timer);
        var script = document.querySelector('script[src="' + src + '"]');
        if (script) script.remove();
        reject(new Error("Failed to load " + src));
      }
      var existing = document.querySelector('script[src="' + src + '"]');
      if (existing) {
        if (existing.getAttribute("data-loaded") === "1") {
          loaded();
          return;
        }
        // A parser-inserted script that already executed (or failed) will
        // never fire load/error again. Once the document is fully parsed,
        // waiting for those events means sitting on the 15s timeout for
        // nothing.
        if (document.readyState === "complete") {
          failed();
          return;
        }
        existing.addEventListener("load", loaded, { once: true });
        existing.addEventListener("error", failed, { once: true });
        return;
      }
      var s = document.createElement("script");
      s.src = src;
      s.onload = function () {
        s.setAttribute("data-loaded", "1");
        loaded();
      };
      s.onerror = failed;
      document.head.appendChild(s);
    });
  }

  var loadedpromise = null;
  function ensureloaded() {
    if (loadedpromise) return loadedpromise;

    loadedpromise = (async function () {
      // order matters, see the note at the top
      if (typeof $scramjet === "undefined") await loadscript(SCRAMJET_CORE_SRC);
      if (typeof $scramjet === "undefined") {
        throw new Error(
          "scramjet core failed to load ($scramjet missing after script load)",
        );
      }

      if (
        typeof $scramjetController === "undefined" ||
        typeof $scramjetController.Controller !== "function"
      ) {
        await loadscript(SCRAMJET_CONTROLLER_SRC);
      }
      if (
        typeof $scramjetController === "undefined" ||
        typeof $scramjetController.Controller !== "function"
      ) {
        throw new Error(
          "scramjet controller failed to load ($scramjetController.Controller missing after script load)",
        );
      }
    })().catch(function (err) {
      loadedpromise = null;
      throw err;
    });

    return loadedpromise;
  }

  // libcurl's init() never rejects if its WASM can't start, so time it out
  // instead of sitting on "Loading..." forever.
  var TRANSPORT_INIT_TIMEOUT = 15000;
  // The player gives a blank iframe 15s, including worker startup and the page fetch.
  var AUXILIARY_START_TIMEOUT = 4000;

  function withtimeout(promise, ms, message) {
    var timer;
    return Promise.race([
      promise,
      new Promise(function (_, reject) {
        timer = setTimeout(function () {
          reject(new Error(message));
        }, ms);
      }),
    ]).finally(function () {
      clearTimeout(timer);
    });
  }

  // A stalled module fetch must not prevent the alternate transport starting.
  function loadtransport(name, timeout) {
    var path = name === "epoxy" ? "/v/t1/index.js" : "/v/t2/index.js";
    return withtimeout(
      import(path + "?v=" + PROXY_ENGINE_VERSION),
      timeout || TRANSPORT_INIT_TIMEOUT,
      name + " transport download timed out",
    );
  }

  var activetransport = null;
  var auxiliarytransport = null;

  function closequietly(transport) {
    try {
      if (transport && typeof transport.close === "function") transport.close();
    } catch (_) {
      /* best effort */
    }
  }

  // try the preferred transport first, then fall back to the other one.
  // apple only works with epoxy; libcurl is faster elsewhere but its CA list
  // rejects some certs epoxy accepts.
  async function createtransport(wispurl, avoidname) {
    var requested = Aetheris.storage.getItem("proxyTransport");
    var preferred = requested || (APPLE_UA_CHECK ? "epoxy" : "libcurl");
    var order =
      preferred === "epoxy" ? ["epoxy", "libcurl"] : ["libcurl", "epoxy"];
    if (avoidname) {
      order = order.filter(function (name) {
        return name !== avoidname;
      });
    }

    var lasterror = null;
    for (var i = 0; i < order.length; i++) {
      var name = order[i];
      var transport = null;
      try {
        var mod = await loadtransport(name);
        transport = new mod.default({ wisp: wispurl });
        await withtimeout(
          transport.init(),
          TRANSPORT_INIT_TIMEOUT,
          name + " transport did not finish starting",
        );
        return { transport: transport, name: name };
      } catch (err) {
        lasterror = err;
        closequietly(transport);
        console.warn(
          "[init] " +
            name +
            " transport unavailable" +
            (i + 1 < order.length ? ", trying " + order[i + 1] : ""),
          err,
        );
      }
    }
    throw lasterror || new Error("No proxy transport could be started.");
  }

  // libcurl error codes that mean "the TLS handshake was rejected": 35 (SSL
  // connect), 51 (peer cert), 58 (local cert), 60 (cert verify), 77 (CA cert
  // read), 80 (SSL shutdown), 90 (pinned key), 91 (SSL invalid cert status).
  var TLSERROR = /(SSL|TLS|certificate|error code (35|51|58|60|77|80|90|91))/i;

  // Hosts that already forced one transport swap. A host neither transport
  // accepts (a dead ad beacon, a reset handshake) failed on both sides and
  // would bounce the session between transports on every retry: the old
  // wrapper was reinstalled with a clean `switched` flag after each swap, so
  // it alternated forever and flooded the console.
  var tlsswappedhosts = Object.create(null);

  // YouTube's HTML pages send a response header block larger than the 16 KB
  // SETTINGS_MAX_HEADER_LIST_SIZE hyper advertises for HTTP/2. h2 then treats
  // the response as a protocol error, resets the stream and the frame renders
  // "Internal Service Worker Error: ... Http2 ... Reset(StreamId(1),
  // PROTOCOL_ERROR, Library)". libcurl has no such header-list limit, so when
  // epoxy is the active transport these page origins go through a second,
  // lazily-started libcurl transport. Media and API hosts (googlevideo,
  // ytimg, youtubei) stay on the active transport: their headers fit.
  var OVERSIZEDHEADERHOSTS =
    /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;

  function hostnameof(url) {
    try {
      return String(url && url.hostname ? url.hostname : new URL(url).hostname);
    } catch (_) {
      return "";
    }
  }

  function routeoversizedheaders(transport, wispurl, name) {
    if (name === "libcurl" || typeof transport.request !== "function") return;
    if (transport.oversizedheadersrouted) return;
    transport.oversizedheadersrouted = true;

    var native = transport.request.bind(transport);
    var starting = null;
    var unavailable = false;
    var token = starttoken;

    function getauxiliary() {
      if (auxiliarytransport) return Promise.resolve(auxiliarytransport);
      if (unavailable) {
        return Promise.reject(new Error("libcurl transport unavailable"));
      }
      if (!starting) {
        starting = (async function () {
          var deadline = Date.now() + AUXILIARY_START_TIMEOUT;
          var mod = await loadtransport("libcurl", AUXILIARY_START_TIMEOUT);
          if (token !== starttoken) throw new Error("Proxy startup was reset. Try again.");
          var extra = new mod.default({ wisp: wispurl });
          try {
            await withtimeout(
              extra.init(),
              Math.max(0, deadline - Date.now()),
              "libcurl transport did not finish starting",
            );
          } catch (err) {
            closequietly(extra);
            throw err;
          }
          if (token !== starttoken) {
            closequietly(extra);
            throw new Error("Proxy startup was reset. Try again.");
          }
          auxiliarytransport = extra;
          return extra;
        })()
          .catch(function (err) {
            // Don't repeat a failed startup on every YouTube request.
            unavailable = true;
            throw err;
          })
          .finally(function () {
            starting = null;
          });
      }
      return starting;
    }

    transport.request = function (url, method, body, headers, signal) {
      function sendactive() {
        if (token !== starttoken) return Promise.reject(new Error("Proxy startup was reset. Try again."));
        return native(url, method, body, headers, signal);
      }
      if (token !== starttoken || !OVERSIZEDHEADERHOSTS.test(hostnameof(url))) return sendactive();
      // Keep the original request if libcurl can't start (Apple devices where
      // the WASM build is unavailable): the caller still sees the real error.
      return getauxiliary().then(
        function (extra) {
          return extra
            .request(url, method, body, headers, signal)
            .catch(function (err) {
              // A certificate libcurl's bundle doesn't know still works on the
              // active transport; a consumed request stream can't be replayed.
              if (
                typeof ReadableStream === "function" &&
                body instanceof ReadableStream
              )
                throw err;
              return sendactive();
            });
        },
        function () {
          return sendactive();
        },
      );
    };
  }

  // Wrap a transport so a TLS failure quietly moves the session to the other
  // transport and replays the one failed request. Without this, sites whose
  // certificate chain is missing from libcurl's bundled CA list stay broken
  // (one 500 per request) even though epoxy handles them fine.
  function installtransportfailover(controller, transport, wispurl, name) {
    if (typeof controller.setTransport !== "function") return;
    var native = transport.request.bind(transport);
    var switching = null;
    var token = starttoken;

    transport.request = function (url, method, body, headers, signal) {
      return native(url, method, body, headers, signal).catch(function (err) {
        var message = String((err && err.message) || err);
        if (token !== starttoken || !TLSERROR.test(message)) throw err;
        if (
          typeof ReadableStream === "function" &&
          body instanceof ReadableStream
        )
          throw err; // a consumed request stream cannot be replayed
        // Downloads failing together must wait for the same replacement.
        if (switching) {
          return switching.then(function (replacement) {
            return replacement.request(url, method, body, headers, signal);
          });
        }
        // One swap per host: the replacement transport gets a fresh wrapper,
        // so without this the same bad host could swap back and forth forever.
        var host = hostnameof(url);
        if (host && tlsswappedhosts[host]) throw err;
        if (host) {
          var seen = Object.keys(tlsswappedhosts).length;
          if (seen > 500) tlsswappedhosts = Object.create(null);
          tlsswappedhosts[host] = true;
        }
        console.warn(
          "[init] " +
            name +
            " transport was rejected by TLS, switching to the other transport:",
          message,
        );
        switching = createtransport(wispurl, name)
          .then(function (picked) {
            if (token !== starttoken || activetransport !== transport) {
              closequietly(picked.transport);
              throw err;
            }
            activetransport = picked.transport;
            routeoversizedheaders(picked.transport, wispurl, picked.name);
            installtransportfailover(
              controller,
              picked.transport,
              wispurl,
              picked.name,
            );
            controller.setTransport(picked.transport);
            closequietly(transport);
            return picked.transport;
          })
          .catch(function (error) {
            switching = null;
            if (host && token === starttoken) delete tlsswappedhosts[host];
            throw error;
          });
        return switching.then(function (replacement) {
          return replacement.request(url, method, body, headers, signal);
        });
      });
    };
  }

  async function waitforserviceworker() {
    if (!window.isSecureContext || !("serviceWorker" in navigator)) {
      throw new Error(
        "The proxy needs HTTPS (or localhost) and service-worker support.",
      );
    }

    var timeout;
    try {
      return await Promise.race([
        (async function () {
          if (typeof registersw === "function") {
            var registered = await registersw();
            if (!registered)
              throw new Error(
                "Service-worker registration failed. Try the recovery page.",
              );
          } else {
            await navigator.serviceWorker.register("/v/w.js", {
              scope: "/",
              updateViaCache: "none",
            });
          }
          var reg = await navigator.serviceWorker.ready;
          var sw = navigator.serviceWorker.controller;
          if (!sw && reg.active) {
            // clients.claim() normally sets the controller while the worker
            // activates. A page that is not controlled sends the game's
            // /~/sj/ subresources straight to the origin, which 404s and
            // leaves the frame blank (seen on iPad Safari), so give the claim
            // a moment before falling back to the active worker.
            sw = await new Promise(function (resolve) {
              var timer = setTimeout(function () {
                try {
                  navigator.serviceWorker.removeEventListener(
                    "controllerchange",
                    onchange,
                  );
                } catch (_) {}
                resolve(navigator.serviceWorker.controller || null);
              }, 3000);
              function onchange() {
                clearTimeout(timer);
                resolve(navigator.serviceWorker.controller || null);
              }
              try {
                navigator.serviceWorker.addEventListener(
                  "controllerchange",
                  onchange,
                  { once: true },
                );
              } catch (_) {
                clearTimeout(timer);
                resolve(navigator.serviceWorker.controller || null);
              }
            });
          }
          if (!sw)
            throw new Error(
              "The service worker is not controlling this page. Reload or use /recover.html.",
            );
          return sw;
        })(),
        new Promise(function (_, reject) {
          timeout = setTimeout(function () {
            reject(
              new Error(
                "Proxy startup timed out. Reload or use /recover.html.",
              ),
            );
          }, 15000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  // This virtual origin is served from our own files by servelocally(), never DNS.
  var GAME_EMBED_ORIGIN = "https://aetheris-games.invalid";

  // every call site navigates through here so there's one place to hook later
  function safego(frame, url) {
    try {
      // An aetheris-served game (same origin) is what enables the CDN relay
      // path below; provider pages keep talking to their own CDNs.
      frame.aetherisLocal =
        new URL(url, location.href).origin === location.origin;
      var target = new URL(url, location.href);
      // The supplied AZ Games HTML needs a cross-origin parent like an HTML
      // editor preview. Keep the original document and build files unchanged.
      if (frame.aetherisLocal && target.pathname === "/assets/games/erc2.html") {
        url = location.origin + "/assets/game-embed.html?game=" +
          encodeURIComponent(target.pathname + target.search);
      }
    } catch (_) {
      frame.aetherisLocal = false;
    }
    return frame.go(url);
  }

  // Static CDN hosts the service worker relays through /s/ (the MIRROR_HOSTS
  // map in sw.js, plus GitHub's own raw links). A local game page hardcodes
  // these, and jsDelivr refuses some of the split files a game asks for, so
  // the relay mirrors them from the GitHub/AWS source instead. Keep in sync
  // with MIRROR_HOSTS in sw.js.
  var RELAYED_HOSTS = {
    "cdn.jsdelivr.net": true,
    "fastly.jsdelivr.net": true,
    "gcore.jsdelivr.net": true,
    "cdn.statically.io": true,
    "raw.githubusercontent.com": true,
    "raw.githack.com": true,
    "rawcdn.githack.com": true,
    "cdn.githack.com": true,
    "bbcdn.githack.com": true,
    "raw.github.com": true,
    "cdnjs.cloudflare.com": true,
    "github.com": true,
    "www.github.com": true,
    "gist.github.com": true,
  };

  function relayedhost(host) {
    host = String(host || "").toLowerCase();
    return !!RELAYED_HOSTS[host] || /\.githubusercontent\.com$/.test(host);
  }

  // A Response from the page's own fetch has already been decoded (gzip/br)
  // but still carries the upstream Content-Encoding, and its Content-Length
  // then describes the compressed bytes. Scramjet would hand both headers to
  // the frame; Firefox is stricter about them than Chrome. Keep the length
  // when the body was not encoded (Unity's .unityweb progress bar needs it).
  function decodedresponse(response) {
    try {
      if (!response || !response.headers) return response;
      var headers = new Headers(response.headers);
      var encoded = headers.has("content-encoding");
      if (!encoded) return response;
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: headers,
      });
    } catch (_) {
      return response;
    }
  }

  // Same-origin requests (the aetheris game page, its relative assets and the
  // /game-assets relay) are served by the page itself, not by the transport:
  // wisp cannot reach loopback, so a local dev server would be unreachable,
  // and in production it would have to fetch our own public host back through
  // Cloudflare. The service worker's game-page cache and shims also only run
  // on the page's own fetch. The response still goes through the rest of
  // scramjet's fetch path, so the document is rewritten and everything the
  // game itself asks other servers for is proxied.
  var FORWARDED_LOCAL_HEADERS = { range: true };

  // Only the site's static files are served this way. Anything else on our
  // origin (/api/, /auth/, …) stays on the transport, so a proxied page can
  // never use the player page's cookies to read an authenticated answer.
  var LOCAL_PATHS = [
    "/assets/",
    "/game-assets/",
    "/s/",
    "/js/",
    "/css/",
    // The engine the controller injects into every proxied frame. Serving it
    // from the page's own cache keeps ~1MB per frame off wisp.
    "/v/",
  ];

  function localpath(url) {
    var path = url.pathname;
    if (path === "/favicon.ico" || path === "/img") return true;
    for (var i = 0; i < LOCAL_PATHS.length; i++)
      if (path.indexOf(LOCAL_PATHS[i]) === 0) return true;
    return false;
  }

  function servelocally(frame) {
    if (!frame || !frame.hooks || !frame.hooks.fetch || !$scramjet.Tap) return;
    $scramjet.Tap.tap(frame.hooks.fetch.request, function (context, props) {
      var request = context && context.request;
      var url = context && context.parsed && context.parsed.url;
      if (!request || !url) return;
      if (request.method !== "GET" && request.method !== "HEAD") return;
      var gameembed = frame.aetherisLocal && url.origin === GAME_EMBED_ORIGIN;
      var sameorigin = frame.aetherisLocal &&
        (url.origin === location.origin || gameembed) && localpath(url);
      // CDN assets and documents are fetched from the page too: the service
      // worker answers them through the /s/ relay, which is what
      // makes split files and jsDelivr's refusals work. The response still
      // goes back through scramjet, so scripts are rewritten as usual.
      var relayed = url.origin !== location.origin && relayedhost(url.hostname);
      // CORS-enabled game assets may accept the visitor but block VPS IPs.
      // Keep documents on the proxy; successful asset bodies are still rewritten.
      var direct =
        frame.aetherisLocal &&
        url.origin !== location.origin &&
        /^https?:$/.test(url.protocol) &&
        context.parsed.destination !== "document" &&
        context.parsed.destination !== "iframe" &&
        !gameembed &&
        !/\/(?:api|ajax)(?:\/|$)|\.(?:php|aspx?)(?:$|\/)/i.test(url.pathname) &&
        /\.(?:js|mjs|css|json|wasm|unityweb|data|bin|zip|gz|br|babylon|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|mp[34]|ogg|wav|webm)$/i.test(url.pathname);
      if (!sameorigin && !relayed && !direct) return;

      var init = { method: request.method };
      init.credentials = "omit";
      if (sameorigin || direct || relayed) {
        try {
          request.initialHeaders.toRawHeaders().forEach(function (pair) {
            if (!FORWARDED_LOCAL_HEADERS[String(pair[0]).toLowerCase()]) return;
            if (!init.headers) init.headers = {};
            init.headers[pair[0]] = pair[1];
          });
        } catch (_) {
          /* headers are optional, a missing Range still returns the whole file */
        }
      }

      // Without an active service worker the relay redirect never happens, so
      // a cross-origin fetch would just fail; let the transport handle it.
      if (relayed && !navigator.serviceWorker.controller) return;

      var timer;
      if (direct && !relayed) {
        init.credentials = "omit";
        var abort = new AbortController();
        init.signal = abort.signal;
        timer = setTimeout(function () {
          abort.abort();
        }, 5000);
      }
      var fetchurl = gameembed
        ? location.origin + url.pathname + url.search
        : url.href;
      return fetch(fetchurl, init)
        .then(function (response) {
          if (direct && !relayed && !response.ok) return;
          props.earlyResponse = decodedresponse(response);
        })
        .catch(function (error) {
          // the transport may still reach it; don't fail the whole request here
          console.warn(
            "[init] local fetch failed, letting the proxy try:",
            url.href,
            error,
          );
        })
        .finally(function () {
          clearTimeout(timer);
        });
    });
  }

  // The service worker's game-clock shim (sw.js) shifts Date inside aetheris
  // game pages, but it reads localStorage, which scramjet virtualizes per
  // proxied origin: inside the frame the setting is invisible. This callback
  // runs in the player page's realm, so it can read the real value and hand
  // it to the shim through a window global. The shim re-reads it about once a
  // second, so a change made in Settings still reaches an open game.
  var GAMECLOCK_KEY = "gameClockOffsetMs";
  var GAMECLOCK_MAX = 3650 * 24 * 60 * 60 * 1000;

  function clockoffset() {
    try {
      var value = Number(Aetheris.storage.getItem(GAMECLOCK_KEY));
      return isFinite(value) && value > 0 ? Math.min(value, GAMECLOCK_MAX) : 0;
    } catch (_) {
      return 0;
    }
  }

  function installclock(frame) {
    if (!frame || !frame.hooks || !frame.hooks.init || !$scramjet.Tap) return;
    $scramjet.Tap.tap(frame.hooks.init.pre, function (context) {
      if (!frame.aetherisLocal || !context || !context.window) return;
      var win = context.window;
      win.__aetherisGameClockOffset = clockoffset();
      var timer = setInterval(function () {
        try {
          // removing the iframe does not reliably fire pagehide in every
          // browser, so stop polling once the frame is gone
          if (!frame.element || !frame.element.isConnected) {
            clearInterval(timer);
            return;
          }
          win.__aetherisGameClockOffset = clockoffset();
        } catch (_) {
          clearInterval(timer);
        }
      }, 1000);
      try {
        win.addEventListener("pagehide", function () {
          clearInterval(timer);
        });
      } catch (_) {
        clearInterval(timer);
      }
    });
  }

  // Local games used these stores before they were proxied. Keep both copies:
  // old saves win conflicts; saves created only after proxying are added.
  function openexistingsave(name, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) throw new Error("Game save check cancelled.");
      var request = window.indexedDB.open(name);
      var missing = false;
      var blocked = false;
      request.onblocked = function () {
        blocked = true;
        reject(new Error("Game saves are in use. Close other game tabs and retry."));
      };
      request.onupgradeneeded = function () {
        missing = true;
        request.transaction.abort();
      };
      request.onsuccess = function () {
        var db = request.result;
        // IndexedDB.open cannot be cancelled. Release late connections too.
        if (blocked || (signal && signal.aborted)) {
          db.close();
          reject(new Error("Game save check cancelled."));
          return;
        }
        db.onversionchange = function () { db.close(); };
        resolve(db);
      };
      request.onerror = function () {
        if (missing) resolve(null);
        else reject(request.error);
      };
    });
  }

  function saveRequest(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  // Compare sorted keys in bounded pages. The destination keys themselves
  // record what was copied; new/restored saves are still found on later runs.
  async function* saveKeys(db, name) {
    var range;
    for (;;) {
      var store = db.transaction(name).objectStore(name);
      var keys = await saveRequest(store.getAllKeys(range, 256));
      for (var key of keys) yield key;
      if (keys.length < 256) return;
      range = IDBKeyRange.lowerBound(keys[keys.length - 1], true);
    }
  }

  async function copySaveBatch(from, to, name, keys) {
    var source = from.transaction(name).objectStore(name);
    var rows = await Promise.all(keys.map(function (key) {
      return saveRequest(source.openCursor(key)).then(function (cursor) {
        return cursor && { key: key, value: cursor.value };
      });
    }));
    await new Promise(function (resolve, reject) {
      var tx = to.transaction(name, "readwrite");
      var dest = tx.objectStore(name);
      rows.forEach(function (row) {
        if (!row) return;
        // Recheck inside the write transaction: another tab may have saved
        // this key since our initial scan. Existing progress always wins.
        var check = dest.getKey(row.key);
        check.onsuccess = function () {
          if (check.result !== undefined) return;
          if (dest.keyPath === null) dest.add(row.value, row.key);
          else dest.add(row.value);
        };
      });
      tx.oncomplete = resolve;
      tx.onabort = function () { reject(tx.error || new Error("Could not preserve a game save.")); };
    });
  }

  async function mergemissingsaves(legacyName, proxyName, signal) {
    var legacy = null;
    var proxied = null;
    function close() {
      if (legacy) legacy.close();
      if (proxied) proxied.close();
    }
    if (signal) signal.addEventListener("abort", close);
    try {
      legacy = await openexistingsave(legacyName, signal);
      proxied = await openexistingsave(proxyName, signal);
      if (!legacy || !proxied) return;
      for (var storeName of Array.from(proxied.objectStoreNames)) {
        if (!legacy.objectStoreNames.contains(storeName)) continue;
        var oldStore = legacy.transaction(storeName).objectStore(storeName);
        var newStore = proxied.transaction(storeName).objectStore(storeName);
        if (
          JSON.stringify(oldStore.keyPath) !== JSON.stringify(newStore.keyPath)
        )
          continue;
        var destination = saveKeys(legacy, storeName);
        var next = await destination.next();
        var missing = [];
        for await (var key of saveKeys(proxied, storeName)) {
          while (!next.done && indexedDB.cmp(next.value, key) < 0) next = await destination.next();
          if (next.done || indexedDB.cmp(next.value, key) !== 0) missing.push(key);
          if (missing.length === 8) {
            await copySaveBatch(proxied, legacy, storeName, missing);
            missing = [];
          }
        }
        if (missing.length) await copySaveBatch(proxied, legacy, storeName, missing);
      }
    } finally {
      if (signal) signal.removeEventListener("abort", close);
      close();
    }
  }

  async function preparelocalsaves(signal) {
    var names = [];
    var prefix = location.origin + "@";
    if (window.indexedDB) {
      if (typeof window.indexedDB.databases === "function") {
        try {
          names = (await window.indexedDB.databases()).map(function (db) {
            return db.name;
          });
        } catch (_) {}
      }
      // Older Safari cannot enumerate databases. Abort missing probes instead
      // of creating empty stores that could hide the surviving save copy.
      var probes = ["/idbfs", "/userfs", "localforage"];
      if (typeof Aetheris.readList === "function") {
        for (var hint of Aetheris.readList("idbNames")) {
          if (typeof hint !== "string" || !hint) continue;
          if (hint.indexOf(prefix) === 0) hint = hint.slice(prefix.length);
          else if (hint.indexOf("@") !== -1) continue;
          if (probes.indexOf(hint) === -1) probes.push(hint);
        }
      }
      for (var name of probes) {
        for (var candidate of [name, prefix + name]) {
          if (names.indexOf(candidate) !== -1) continue;
          var db = await openexistingsave(candidate, signal);
          if (db) {
            names.push(candidate);
            db.close();
          }
        }
      }
      for (var proxyName of names) {
        if (proxyName.indexOf(prefix) !== 0) continue;
        var legacyName = proxyName.slice(prefix.length);
        if (/cache/i.test(legacyName) || legacyName === "gameFilesDB") continue;
        if (names.indexOf(legacyName) !== -1)
          await mergemissingsaves(legacyName, proxyName, signal);
      }
    }
    return { names: names, prefix: prefix };
  }

  // Only the explicit test link enables reports. Never forward page strings.
  function chessDiagnostics(frame) {
    if (!frame || !frame.hooks || !location.search ||
        new URLSearchParams(location.search).get("chessdebug") !== "1") return;
    var until = Date.now() + 30 * 60 * 1000;
    var seen = new Set();
    function report(code) {
      if (Date.now() > until || seen.has(code) || seen.size >= 48) return;
      seen.add(code);
      fetch("/api/chess-diagnostic", {
        method: "POST", credentials: "omit", referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code }),
      }).catch(function () {});
    }
    function chess(host) {
      return /(^|\.)chess\.com$/i.test(host);
    }
    if (frame.hooks.fetch && frame.hooks.fetch.response) {
      $scramjet.Tap.tap(frame.hooks.fetch.response, function (ctx, props) {
        var parsed = ctx.parsed;
        var url = parsed.url;
        if (!chess(url.hostname) && !/(^|\.)chesscomfiles\.com$/i.test(url.hostname)) return;
        var kind = /pieces?[/.-]/i.test(url.pathname) ? "piece" :
          /boards?[/.-]/i.test(url.pathname) ? "board" :
          /^(image|script|style|font|worker|document|iframe)$/.test(parsed.destination)
            ? parsed.destination : "other";
        var group = url.hostname === "assets-themes.chess.com" ? "themes" :
          url.hostname.startsWith("images.") ? "images" :
          url.hostname.startsWith("assets-") ? "assets" : "site";
        var status = props.response.status;
        if (status >= 400 || kind !== "other" || group === "themes")
          report("http:" + group + ":" + kind + ":" + status);
      });
    }
    if (!frame.hooks.init) return;
    $scramjet.Tap.tap(frame.hooks.init.pre, function (ctx) {
      if (!ctx.client || !chess(ctx.client.url.hostname)) return;
      var win = ctx.window;
      var doc = win.document;
      report("started");
      function failure(error) {
        var name = error && error.name;
        var message = error && error.message;
        if (typeof message === "string") {
          if (/invalid url/i.test(message)) report("js:invalid-url");
          if (/reading ['"]source['"]/.test(message)) report("js:missing-source");
          if (/failed to fetch|load failed/i.test(message)) report("js:fetch-failed");
        }
        report(/^(TypeError|ReferenceError|SyntaxError|RangeError|SecurityError|NetworkError|InvalidStateError)$/.test(name)
          ? "js:" + name : "js:other");
      }
      win.addEventListener("error", function (event) {
        var tag = event.target && event.target.tagName;
        if (/^(IMG|LINK|SCRIPT|SOURCE)$/.test(tag)) report("resource:" + tag);
        else if (event.target === win) failure(event.error);
      }, true);
      win.addEventListener("unhandledrejection", function (event) { failure(event.reason); });
      win.addEventListener("securitypolicyviolation", function () { report("csp"); });
      function inspectBoard() {
        try {
          if (/just a moment|checking your browser/i.test(doc.title)) report("challenge");
          var board = doc.querySelector("wc-chess-board, chess-board, #board-play-computer, .chessboard, .board");
          if (!board) return report("board:absent");
          var root = board.shadowRoot || board;
          var piece = root.querySelector(".piece");
          report(board.getBoundingClientRect().width ? "board:visible" : "board:zero");
          report(win.getComputedStyle(board).backgroundImage === "none" ? "board:plain" : "board:styled");
          if (!piece) return report("piece:absent");
          report(piece.getBoundingClientRect().width ? "piece:visible" : "piece:zero");
          report(win.getComputedStyle(piece).backgroundImage === "none" ? "piece:plain" : "piece:styled");
        } catch (_) { report("inspection-error"); }
      }
      var timer = win.setInterval(function () {
        if (Date.now() > until) win.clearInterval(timer);
        else inspectBoard();
      }, 5000);
    });
  }

  function localgame(frame, url) {
    return frame.aetherisLocal && url &&
      (url.origin === location.origin || url.origin === GAME_EMBED_ORIGIN) &&
      url.pathname.indexOf("/assets/games/") === 0;
  }

  // The request hook can wait alongside the document download. Frame.go() and
  // the injected client's storage hooks are synchronous, so neither can wait.
  function preparegamesaves(frame) {
    if (!frame || !frame.hooks || !frame.hooks.fetch || !frame.hooks.init || !$scramjet.Tap) return;
    var ready;
    $scramjet.Tap.tap(frame.hooks.fetch.request, function (context) {
      var parsed = context.parsed;
      if (context.request.method !== "GET" || !localgame(frame, parsed.url) ||
          (parsed.destination !== "iframe" && parsed.destination !== "document")) return;
      if (!ready) {
        var abort = new AbortController();
        ready = withtimeout(preparelocalsaves(abort.signal), 5000, "Game save check timed out.")
          .then(function (saves) { installlocalsaves(frame, saves); })
          .catch(function (error) {
            // An unknown database name could start a new save over existing progress.
            abort.abort();
            ready = null;
            throw error;
          });
      }
      return ready;
    });
  }

  function installlocalsaves(frame, saves) {
    if (!frame || !frame.aetherisLocal || !frame.hooks || !frame.hooks.init || !$scramjet.Tap) return;
    // Copy missing aliases before the game runs so a quota error can be retried
    // without launching against a partially migrated store. Keep both copies.
    var storagePrefix = location.host + "@";
    for (var storageName of ["localStorage", "sessionStorage"]) {
      var storage = window[storageName];
      if (!storage) continue;
      for (var key of Object.keys(storage)) {
        if (key.indexOf(storagePrefix) !== 0) continue;
        var oldKey = key.slice(storagePrefix.length);
        var value = storage.getItem(key);
        if (value !== null && storage.getItem(oldKey) === null)
          storage.setItem(oldKey, value);
      }
    }
    var nativeStorage = new WeakMap();
    $scramjet.Tap.tap(frame.hooks.init.pre, function (context) {
      if (!localgame(frame, context.client && context.client.url)) return;
      var storage = {};
      for (var name of ["localStorage", "sessionStorage"]) {
        try {
          storage[name] = context.window[name];
        } catch (_) {}
      }
      nativeStorage.set(context.window, storage);
    });
    $scramjet.Tap.tap(frame.hooks.init.post, function (context) {
      if (!localgame(frame, context.client && context.client.url)) return;
      var win = context.window;
      var client = context.client;
      var captured = nativeStorage.get(win) || {};
      // A database that exists only under the newer name keeps that name.
      function savename(name) {
        name = String(name);
        return saves.names.indexOf(name) === -1 &&
          saves.names.indexOf(saves.prefix + name) !== -1
          ? saves.prefix + name
          : name;
      }
      if (window.indexedDB && win.indexedDB) {
        // WebKit can return different wrappers for the same IDBFactory.
        // Hook the prototype and call this frame's original native function.
        for (var method of ["open", "deleteDatabase"]) {
          (function (name) {
            client.Proxy("IDBFactory.prototype." + name, {
              apply: function (request) {
                request.args[0] = savename(request.args[0]);
                request.return(
                  client.natives.call(
                    "IDBFactory.prototype." + name,
                    request.this,
                    ...request.args,
                  ),
                );
              },
            });
          })(method);
        }
      }
      for (var storageName of ["localStorage", "sessionStorage"]) {
        var storage = captured[storageName];
        if (!storage) continue;
        Object.defineProperty(win, storageName, {
          value: storage,
          configurable: true,
          writable: true,
        });
      }
    });
  }

  var controllerpromise = null;
  var activecontroller = null;
  // bumped by reset() so a startup that was already in flight can close its
  // own transport instead of publishing it as the active one after reset.
  var starttoken = 0;

  function rebindworker() {
    if (activecontroller &&
        activecontroller.serviceWorkerController !== navigator.serviceWorker.controller)
      activecontroller.setupMessagePort();
  }

  // Controller 0.0.14 keeps its original worker and a permanent revive listener.
  // Reuse its port setup so the tab ID, frames, and transport survive an update.
  function followworker(controller) {
    if (typeof controller.setupMessagePort !== "function") return;
    activecontroller = controller;
    var setup = controller.setupMessagePort.bind(controller);
    controller.setupMessagePort = function () {
      var worker = navigator.serviceWorker.controller;
      if (controller !== activecontroller || !worker) return;
      var previous = controller.serviceWorkerController;
      if (previous !== worker) {
        controller.serviceWorkerController = worker;
        // Bind immediately, even during the initial guard. The new ready ack
        // clears the guard after the worker's duplicate startup revive message.
        controller.guardServiceWorkerRevive = true;
      }
      try {
        setup();
      } catch (error) {
        controller.serviceWorkerController = previous;
        controller.guardServiceWorkerRevive = false;
        console.warn("[init] Could not reconnect the proxy worker:", error);
      }
    };
    navigator.serviceWorker.addEventListener("controllerchange", rebindworker);
  }

  function getcontroller() {
    if (controllerpromise) {
      rebindworker();
      return controllerpromise;
    }
    var token = starttoken;

    controllerpromise = (async function () {
      var wispurl =
        (location.protocol === "https:" ? "wss" : "ws") +
        "://" +
        location.host +
        "/rt/";

      // Let all three settle so a failed launch can close its transport.
      var legs = await Promise.allSettled([
        ensureloaded(),
        waitforserviceworker(),
        createtransport(wispurl),
      ]);
      var picked = legs[2].value;
      var failedleg = legs.find(function (leg) {
        return leg.status === "rejected";
      });
      if (failedleg || !picked) {
        if (picked) closequietly(picked.transport);
        throw (
          (failedleg && failedleg.reason) ||
          new Error("No proxy transport could be started.")
        );
      }
      // A new worker may have taken control while the bundles were downloading.
      var sw = navigator.serviceWorker.controller;
      var transport = picked.transport;

      if (!sw || token !== starttoken) {
        closequietly(transport);
        throw new Error("Proxy startup was reset. Try again.");
      }
      activetransport = transport;
      routeoversizedheaders(transport, wispurl, picked.name);
      try {
        var controller = new $scramjetController.Controller({
          serviceworker: sw,
          transport: transport,
          // The injected client loads the engine from inside each proxied
          // frame; the same version keeps it on the same cached copy.
          config: {
            scramjetPath: SCRAMJET_CORE_SRC,
            injectPath:
              "/v/r/inject.js?v=" + PROXY_ENGINE_VERSION,
            wasmPath: "/v/c/core.wasm?v=" + PROXY_ENGINE_VERSION,
          },
          // allowInvalidJs: scripts the rewriter can't parse are passed
          // through instead of failing, so more sites keep working.
          scramjetConfig: {
            flags: {
              allowFailedIntercepts: true,
              allowInvalidJs: true,
              // Libraries derive asset folders from Error.stack, which must
              // name the original script rather than its encoded proxy URL.
              debugSourceURL: true,
              // A second, synchronous import of the worker body deadlocks
              // Firefox through the controller. Append it after bootstrap.
              encapsulateWorkers: false,
            },
          },
        });
        followworker(controller);
        await withtimeout(
          controller.wait(),
          15000,
          "Proxy controller did not become ready. Reload or use /recover.html.",
        );
        if (token !== starttoken) {
          throw new Error("Proxy startup was reset. Try again.");
        }
        installtransportfailover(controller, transport, wispurl, picked.name);
        // Track frames so the resume handler below can tell whether anything
        // is actually running in this page (Frame#element is the iframe the
        // call sites mounted).
        var nativecreate = controller.createFrame.bind(controller);
        controller.createFrame = function (element, frameoptions) {
          // The pinned controller retains removed iframe elements forever.
          // Drop those references when switching games or opening a new tab.
          if (Array.isArray(controller.frames)) {
            controller.frames = controller.frames.filter(function (old) {
              return !old.element || old.element.isConnected;
            });
          }
          var frame = nativecreate(element, frameoptions);
          rememberframe(frame);
          servelocally(frame);
          chessDiagnostics(frame);
          installclock(frame);
          preparegamesaves(frame);
          return frame;
        };
        return controller;
      } catch (error) {
        // Don't leak the transport when controller startup fails: a retry
        // would otherwise build another one on top of it.
        if (activetransport === transport) {
          closequietly(transport);
          activetransport = null;
        }
        if (token === starttoken) {
          activecontroller = null;
          closequietly(auxiliarytransport);
          auxiliarytransport = null;
        }
        throw error;
      }
    })().catch(function (err) {
      if (token === starttoken) controllerpromise = null;
      throw err;
    });

    return controllerpromise;
  }

  // Drop the cached controller and transport so the next getController()
  // builds a fresh one. Pages cache the controller in a local variable, so
  // call this from explicit retry paths only: after a proxy failure (iOS
  // Safari silently kills the transport WebSocket when a tab is suspended)
  // or when the user hits "Try again".
  function resetcontroller() {
    starttoken++;
    activecontroller = null;
    tlsswappedhosts = Object.create(null);
    closequietly(activetransport);
    activetransport = null;
    closequietly(auxiliarytransport);
    auxiliarytransport = null;
    controllerpromise = null;
    // Frames created through the dropped controller are no longer part of a
    // live session; the new controller's frames re-register themselves.
    trackedframes = [];
  }

  // Keep only the frames that are still attached to the document, so the
  // list stays small through long search sessions with many frames.
  var trackedframes = [];

  function rememberframe(frame) {
    trackedframes = trackedframes.filter(function (f) {
      try {
        return f.element && f.element.isConnected;
      } catch (_) {
        return false;
      }
    });
    trackedframes.push(frame);
  }

  function hasliveframe() {
    for (var i = 0; i < trackedframes.length; i++) {
      try {
        if (trackedframes[i].element && trackedframes[i].element.isConnected)
          return true;
      } catch (_) {
        /* an unreadable frame must not break the check */
      }
    }
    return false;
  }

  // Probe the transport end to end: a tiny same-origin request through the
  // real wisp path. A socket the OS killed silently neither errors nor
  // resolves, so bound the probe with a timeout. On old Safari without
  // AbortSignal.timeout, keep trusting a connected frame instead of risking a
  // reset of a working session.
  function probetransport() {
    if (
      !activetransport ||
      typeof activetransport.request !== "function" ||
      typeof AbortSignal === "undefined" ||
      typeof AbortSignal.timeout !== "function"
    ) {
      return Promise.resolve(true);
    }
    var transport = activetransport;
    return Promise.resolve()
      .then(function () {
        // Transports read `remote.href` and iterate `headers`, so the probe
        // must use the same shapes the controller sends: a URL object and an
        // iterable of pairs. A plain string and `{}` threw inside epoxy/libcurl
        // ("Invalid URL input: undefined") and made a healthy session look dead.
        return withtimeout(transport.request(
          new URL(location.origin + "/online-count?proxy-probe=" + Date.now()),
          "GET",
          null,
          [],
          AbortSignal.timeout(8000),
        ), 8000, "Proxy connection probe timed out");
      })
      .then(
        function (r) {
          try {
            if (r && r.body && typeof r.body.cancel === "function") {
              var closing = r.body.cancel();
              if (closing && typeof closing.catch === "function")
                closing.catch(function () {});
            }
          } catch (_) {
            /* releasing the probe stream is best effort */
          }
          return true;
        },
        function () {
          // a failover swap means the failed probe tested a transport that is
          // no longer in use; don't judge the replacement by it
          return transport !== activetransport;
        },
      );
  }

  // iOS/Safari suspends background tabs and silently kills the transport
  // WebSocket. If the tab comes back after a long break with nothing framed,
  // drop the cached controller so the next launch builds a live transport
  // instead of reusing a socket the OS already closed. A connected frame is
  // kept: resetting would kill a game that may still be running, so probe the
  // transport first and only pull the rug after two failures (one failed
  // probe also happens while the network is still waking up).
  var RESUME_RESET_AFTER = 60000;
  var hiddensince = 0;
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      hiddensince = Date.now();
      return;
    }
    if (!hiddensince || Date.now() - hiddensince < RESUME_RESET_AFTER) return;
    hiddensince = 0;
    if (!hasliveframe()) {
      resetcontroller();
      return;
    }
    probetransport().then(function (alive) {
      if (alive) return;
      probetransport().then(function (aliveagain) {
        if (!aliveagain) resetcontroller();
      });
    });
  });

  window.aetherisProxy = {
    getController: getcontroller,
    ensureLoaded: ensureloaded,
    go: safego,
    reset: resetcontroller,
  };
})();
