"use strict";

var SW_PATH = "/v/w.js";
var UPDATE_POLL = 30 * 60 * 1000;
var registrationPromise = null;

function registersw() {
  if (!navigator.serviceWorker || !window.isSecureContext)
    return Promise.resolve(null);
  if (registrationPromise) return registrationPromise;
  registrationPromise = installServiceWorker().catch(function (err) {
    console.error("sw registration failed:", err);
    // A cancelled script load (the shell navigating over the first paint,
    // Safari's stricter worker startup) is transient. Retry once instead of
    // leaving the page uncontrolled for the rest of the session.
    return new Promise(function (resolve) {
      setTimeout(resolve, 500);
    })
      .then(installServiceWorker)
      .catch(function (retryerr) {
        registrationPromise = null;
        console.error("sw registration retry failed:", retryerr);
        return null;
      });
  });
  return registrationPromise;
}

async function installServiceWorker() {
  var reg = await navigator.serviceWorker.register(SW_PATH, {
    scope: "/",
    updateViaCache: "none",
  });

  reg.addEventListener("updatefound", function () {
    var worker = reg.installing;
    if (!worker) return;
    worker.addEventListener("statechange", function () {
      if (worker.state === "installed" && navigator.serviceWorker.controller) {
        worker.postMessage({ type: "SKIP_WAITING" });
      }
    });
  });

  function check() {
    reg.update().catch(function () {});
  }
  setInterval(check, UPDATE_POLL);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") check();
  });

  return reg;
}

// Registration runs inside the shell's content frame. Window events don't bubble
// to its parent, and a reload here would interrupt the user's game or draft.
if (window.isSecureContext && navigator.serviceWorker) {
  var lastWorker = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", function () {
    var worker = navigator.serviceWorker.controller;
    if (!worker || worker === lastWorker) return;
    var update = !!lastWorker;
    lastWorker = worker;
    if (!update) return;
    window.dispatchEvent(new Event("aetheris-update-ready"));
    try {
      if (window.parent !== window)
        window.parent.dispatchEvent(new Event("aetheris-update-ready"));
    } catch (_) { /* a cross-origin embed has no site shell */ }
  });
}

registersw();
