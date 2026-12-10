// DM session/auth helpers. Used by the chat pages (with dm-ui.js, which
// defines showapp) and by home.html/load.html for getdeviceid.
var autologin = Aetheris.storage.getItem("dmAutoLogin") !== "false";
var authtoken = Aetheris.getToken();
var myusername = Aetheris.storage.getItem("dmUsername") || "";

function savetoken(t) {
  if (typeof t !== "string" || !t) return false;
  authtoken = t;
  try {
    sessionStorage.setItem("dmToken", t);
  } catch (_) {}
  if (autologin) Aetheris.storage.setItem("dmToken", t);
  else Aetheris.storage.removeItem("dmToken");
  return true;
}

function cleartoken() {
  authtoken = "";
  try {
    sessionStorage.removeItem("dmToken");
  } catch (_) {}
  Aetheris.storage.removeItem("dmToken");
}

function ini(n) {
  return String(n || "?")
    .slice(0, 2)
    .toUpperCase();
}

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function timeago(ts) {
  var d = Date.now() - ts;
  if (d < 60000) return "now";
  if (d < 3600000) return Math.floor(d / 60000) + "m";
  if (d < 86400000) return Math.floor(d / 3600000) + "h";
  return new Date(ts).toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
}

async function getdeviceid() {
  var stored = Aetheris.storage.getItem("dmDeviceId");
  if (stored && /^[a-f0-9]{64}$/.test(stored)) return stored;

  var hex;
  if (crypto.getRandomValues) {
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    hex = Array.from(bytes)
      .map(function (b) {
        return b.toString(16).padStart(2, "0");
      })
      .join("");
  } else if (crypto.subtle && crypto.subtle.digest) {
    // last resort for ancient browsers: hash a fingerprint. still 64 hex chars.
    var raw = [
      navigator.userAgent,
      navigator.language,
      Date.now(),
      Math.random(),
      screen.width,
      screen.height,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    ].join("|");
    var buf = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(raw),
    );
    hex = Array.from(new Uint8Array(buf))
      .map(function (b) {
        return b.toString(16).padStart(2, "0");
      })
      .join("");
  } else {
    var unavailable = new Error(
      "This browser can't create a secure device id. Enable cookies/localStorage and retry from a modern browser.",
    );
    unavailable.aetherisFriendly = true;
    throw unavailable;
  }

  Aetheris.storage.setItem("dmDeviceId", hex);
  return hex;
}

var currenttab = "login";
var REGISTER_MIN_PASSWORD = 6;
function switchtab(t) {
  if (authSubmitting) return;
  currenttab = t;
  document
    .getElementById("tab-login")
    .classList.toggle("active", t === "login");
  document
    .getElementById("tab-reg")
    .classList.toggle("active", t === "register");
  document
    .getElementById("tab-login")
    .setAttribute("aria-selected", String(t === "login"));
  document
    .getElementById("tab-reg")
    .setAttribute("aria-selected", String(t === "register"));
  document.getElementById("auth-submit").textContent =
    t === "login" ? "Log in" : "Create account";
  document.getElementById("auth-err").textContent = "";
  var confirmation = document.getElementById("confirm-password-wrap");
  if (confirmation) confirmation.hidden = t !== "register";
  var recoverySetup = document.getElementById("recovery-setup");
  if (recoverySetup) recoverySetup.hidden = t !== "register";
  var recoveryButton = document.getElementById("auth-recover");
  if (recoveryButton) recoveryButton.hidden = t !== "login";
  var confirmInput = document.getElementById("f-confirm");
  if (confirmInput) confirmInput.value = "";
  var heading = document.getElementById("auth-heading");
  if (heading)
    heading.textContent =
      t === "login" ? "Welcome back." : "Join the conversation.";
  var description = document.getElementById("auth-description");
  if (description)
    description.textContent =
      t === "login"
        ? "Sign in to pick up your conversations."
        : "Create your chat account. No email needed.";
  var help = document.getElementById("auth-help");
  if (help)
    help.textContent =
      t === "login"
        ? "Use the username you registered with."
        : "Username: 2–32 letters, numbers, dots, hyphens or underscores. Password: 6+ characters.";
  var pass = document.getElementById("f-pass");
  pass.autocomplete = t === "login" ? "current-password" : "new-password";
  // new accounts need 6+ chars; older accounts can still log in with 4+
  if (t === "register") {
    pass.minLength = REGISTER_MIN_PASSWORD;
    pass.placeholder = "Password (6+ characters)";
  } else {
    pass.removeAttribute("minlength");
    pass.placeholder = "Password";
  }
}

var authSubmitting = false;
function togglePassword(button) {
  var input = document.getElementById("f-pass");
  var reveal = input.type === "password";
  input.type = reveal ? "text" : "password";
  button.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
  button.setAttribute("aria-pressed", String(reveal));
}

async function submitauth() {
  if (authSubmitting) return;
  var u = document.getElementById("f-user").value.trim();
  var p = document.getElementById("f-pass").value;
  var e = document.getElementById("auth-err");
  e.textContent = "";
  if (!u || !p) {
    e.textContent = "Fill in both fields.";
    return;
  }
  if (currenttab === "register" && p.length < REGISTER_MIN_PASSWORD) {
    e.textContent =
      "Passwords need at least " + REGISTER_MIN_PASSWORD + " characters.";
    return;
  }
  if (
    !/^[a-zA-Z0-9_.-]{2,32}$/.test(u) ||
    ["__proto__", "prototype", "constructor"].includes(u.toLowerCase())
  ) {
    e.textContent =
      "Use a 2–32 character username with letters, numbers, dots, hyphens or underscores.";
    return;
  }
  var confirmation = document.getElementById("f-confirm");
  if (currenttab === "register" && confirmation && p !== confirmation.value) {
    e.textContent = "Passwords don’t match.";
    confirmation.focus();
    return;
  }
  var registering = currenttab === "register";
  var question = document.getElementById("f-recovery-question");
  var answer = document.getElementById("f-recovery-answer");
  if (registering && (!question?.value.trim() || !answer?.value.trim())) {
    e.textContent = "Enter a recovery question and answer.";
    return;
  }
  authSubmitting = true;
  var submit = document.getElementById("auth-submit");
  submit.disabled = true;
  submit.textContent =
    currenttab === "login" ? "Signing in…" : "Creating account…";
  var controller = new AbortController();
  var timer = setTimeout(function () {
    controller.abort();
  }, 15000);
  var ep =
    currenttab === "login" ? "/api/accounts/login" : "/api/accounts/register";
  try {
    var deviceId = currenttab === "register" ? await getdeviceid() : undefined;
    var r = await fetch(ep, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: u,
        password: p,
        deviceId: deviceId,
        recoveryQuestion: registering ? question.value : undefined,
        recoveryAnswer: registering ? answer.value : undefined,
      }),
      signal: controller.signal,
    });
    var d = await r.json();
    if (!r.ok || !d.ok) {
      e.textContent = d.error || "Something went wrong.";
      return;
    }
    // login and register both return a session token
    if (!savetoken(d.token)) {
      e.textContent = "The server did not return a session. Please try again.";
      return;
    }
    myusername = d.username;
    Aetheris.storage.setItem("dmUsername", myusername);
    document.getElementById("f-pass").value = "";
    if (confirmation) confirmation.value = "";
    if (registering) {
      question.value = answer.value = "";
      if (d.recoveryCode) await showrecoverycode(d.recoveryCode);
    }
    showapp();
  } catch (error) {
    e.textContent =
      error && error.aetherisFriendly
        ? error.message
        : "Could not sign in. Check your connection and try again.";
  } finally {
    clearTimeout(timer);
    authSubmitting = false;
    submit.disabled = false;
    submit.textContent = currenttab === "login" ? "Log in" : "Create account";
  }
}

function recoverydialog(title) {
  var dialog = document.createElement("dialog");
  dialog.setAttribute("aria-label", title);
  dialog.className = "dm-recovery-dialog";
  dialog.addEventListener("close", function () { dialog.remove(); }, { once: true });
  document.body.appendChild(dialog);
  return dialog;
}

function showrecoverycode(code) {
  var dialog = recoverydialog("Save your recovery code");
  dialog.innerHTML =
    '<form method="dialog"><h2>Save your recovery code</h2>' +
    '<p>Copy this code to a safe place. You can use it once, along with your recovery answer.</p>' +
    '<div class="fi"><input aria-label="One-time recovery code" readonly></div>' +
    '<button class="abtn">I saved my code</button></form>';
  var codeInput = dialog.querySelector("input");
  codeInput.value = code;
  return new Promise(function (resolve) {
    dialog.addEventListener("cancel", function (event) { event.preventDefault(); });
    dialog.addEventListener("close", resolve, { once: true });
    dialog.showModal();
    codeInput.select();
  });
}

function openrecovery() {
  if (authSubmitting) return;
  var dialog = recoverydialog("Reset password");
  dialog.innerHTML =
    '<form><h2>Reset password</h2>' +
    '<div class="fi"><input name="username" aria-label="Username" placeholder="Username" autocomplete="username" maxlength="32" required></div>' +
    '<div class="fi"><input name="recoveryCode" aria-label="Recovery code" placeholder="Recovery code" autocomplete="off" spellcheck="false" maxlength="64" required></div>' +
    '<fieldset hidden disabled><legend>Recovery question</legend><p id="recovery-question"></p>' +
    '<div class="fi"><input name="recoveryAnswer" type="password" aria-label="Recovery answer" placeholder="Recovery answer" autocomplete="off" maxlength="128" required></div>' +
    '<div class="fi"><input name="password" type="password" aria-label="New password" placeholder="New password" autocomplete="new-password" minlength="6" maxlength="128" required></div>' +
    '<div class="fi"><input name="confirm" type="password" aria-label="Confirm new password" placeholder="Confirm new password" autocomplete="new-password" maxlength="128" required></div></fieldset>' +
    '<p role="alert"></p><button class="abtn" type="submit">Show recovery question</button>' +
    '<button class="abtn" type="button">Cancel</button></form>';
  var form = dialog.querySelector("form");
  var fields = form.elements;
  var details = form.querySelector("fieldset");
  var error = form.querySelector('[role="alert"]');
  var submit = form.querySelector('[type="submit"]');
  var cancel = form.querySelector('[type="button"]');
  fields.username.value = document.getElementById("f-user").value.trim();
  cancel.onclick = function () { dialog.close(); };
  dialog.addEventListener("cancel", function (event) {
    if (submit.disabled) event.preventDefault();
  });
  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    if (submit.disabled) return;
    var resetting = !details.disabled;
    error.textContent = "";
    if (resetting && fields.password.value !== fields.confirm.value) {
      error.textContent = "Passwords don’t match.";
      return;
    }
    submit.disabled = cancel.disabled = true;
    try {
      var res = await fetch("/api/accounts/" + (resetting ? "reset-password" : "recovery-question"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: fields.username.value.trim(),
          recoveryCode: fields.recoveryCode.value,
          recoveryAnswer: resetting ? fields.recoveryAnswer.value : undefined,
          password: resetting ? fields.password.value : undefined,
        }),
        signal: AbortSignal.timeout(15000),
      });
      var result = await res.json();
      if (!res.ok) {
        error.textContent = result.error || "Could not reset your password.";
        return;
      }
      if (resetting) {
        document.getElementById("f-user").value = fields.username.value.trim();
        document.getElementById("f-pass").value = "";
        dialog.close();
        await showrecoverycode(result.recoveryCode);
        document.getElementById("auth-err").textContent = "Password reset. Log in with your new password.";
        return;
      }
      fields.username.readOnly = fields.recoveryCode.readOnly = true;
      details.querySelector("#recovery-question").textContent = result.question;
      details.hidden = details.disabled = false;
      submit.textContent = "Reset password";
      fields.recoveryAnswer.focus();
    } catch (_) {
      error.textContent = "Could not reach the server. Try again.";
    } finally {
      submit.disabled = cancel.disabled = false;
    }
  });
  dialog.showModal();
}

// the auth form only exists on the chat pages
if (document.getElementById("f-user") && document.getElementById("f-pass")) {
  document.getElementById("f-user").addEventListener("keydown", function (e) {
    if (e.key === "Enter") document.getElementById("f-pass").focus();
  });
  document.getElementById("f-pass").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.isComposing) {
      var confirmation = document.getElementById("f-confirm");
      if (currenttab === "register" && confirmation) confirmation.focus();
      else submitauth();
    }
  });
  var confirmation = document.getElementById("f-confirm");
  if (confirmation)
    confirmation.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.isComposing) submitauth();
    });
  ["tab-login", "tab-reg"].forEach(function (id) {
    document.getElementById(id).addEventListener("keydown", function (event) {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
        return;
      event.preventDefault();
      var next =
        event.key === "Home"
          ? "login"
          : event.key === "End"
            ? "register"
            : currenttab === "login"
              ? "register"
              : "login";
      switchtab(next);
      document
        .getElementById(next === "login" ? "tab-login" : "tab-reg")
        .focus();
    });
  });
}
