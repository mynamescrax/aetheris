(function () {
  "use strict";

  var $ = function (id) {
    return document.getElementById(id);
  };
  function apiHeaders() {
    var headers = { "Content-Type": "application/json" };
    var token = Aetheris.getToken();
    if (token) headers.Authorization = "Bearer " + token;
    return headers;
  }

  var convos = [];
  var attachments = [];
  var chatModels = [];
  var defaultModel = "";
  var modelRequest = null;
  var modelRetryTimer = null;
  var modelRetryAt = 0;
  var resumeModels = false;
  var pageHidden = false;
  var chatRetryAt = 0;
  var busying = false;
  var maxAttachments = 3;
  var maxFileBytes = 4 * 1024 * 1024;
  // Bumped on clear so a pending FileReader can't re-add old attachments.
  var attachmentEpoch = 0;

  var app = $("ai-app");
  var msgsEl = $("ai-msgs");
  var chatInp = $("ai-inp");
  var chatSend = $("ai-send");
  var modelEl = $("ai-model");
  var modelTrigger = $("ai-model-trigger");
  var modelMenu = $("ai-model-menu");
  var modelSearch = $("ai-model-search");
  var modelList = $("ai-model-list");
  var attachButton = $("ai-attach");
  var fileInput = $("ai-file-input");
  var attachmentsEl = $("ai-attachments");
  var errEl = $("ai-err");

  var providers = [
    {
      name: "OpenAI",
      mark: "O",
      pattern: /^(gpt|chatgpt|o[134](?:-|$)|dall-e|text-)/i,
    },
    { name: "Anthropic", mark: "A", pattern: /claude|fable(?:-|\s*)5/i },
    { name: "Google", mark: "G", pattern: /gemini|gemma/i },
    { name: "Qwen", mark: "Q", pattern: /qwen/i },
    { name: "Meta", mark: "M", pattern: /llama|meta-/i },
    { name: "DeepSeek", mark: "D", pattern: /deepseek/i },
    { name: "Mistral", mark: "M", pattern: /mistral|mixtral|codestral/i },
    { name: "xAI", mark: "X", pattern: /grok/i },
    { name: "Moonshot", mark: "K", pattern: /kimi|moonshot/i },
    { name: "Cohere", mark: "C", pattern: /cohere|command-r/i },
    { name: "Microsoft", mark: "μ", pattern: /phi-|copilot/i },
    { name: "Amazon", mark: "a", pattern: /nova|titan/i },
    { name: "Black Forest", mark: "B", pattern: /flux/i },
    { name: "Stability AI", mark: "S", pattern: /stable|sdxl|sd3(?:-|$)/i },
    { name: "Ideogram", mark: "I", pattern: /ideogram/i },
    { name: "Recraft", mark: "R", pattern: /recraft/i },
    { name: "Krea", mark: "K", pattern: /krea/i },
  ];

  function providerFor(id, ownedBy) {
    var source = String(id || "") + " " + String(ownedBy || "");
    for (var i = 0; i < providers.length; i++) {
      if (providers[i].pattern.test(source)) return providers[i];
    }
    return { name: "Other", mark: "✦" };
  }

  function normalizeModels(list) {
    return list
      .map(function (item) {
        var id = typeof item === "string" ? item : item && item.id;
        var provider = providerFor(
          id,
          item && (item.owned_by || item.provider),
        );
        return { id: id, provider: provider.name, mark: provider.mark };
      })
      .filter(function (item) {
        return typeof item.id === "string" && item.id.trim();
      })
      .sort(function (a, b) {
        var providerOrderA = providers.findIndex(function (p) {
          return p.name === a.provider;
        });
        var providerOrderB = providers.findIndex(function (p) {
          return p.name === b.provider;
        });
        if (providerOrderA < 0) providerOrderA = providers.length;
        if (providerOrderB < 0) providerOrderB = providers.length;
        if (providerOrderA !== providerOrderB)
          return providerOrderA - providerOrderB;
        return a.id.localeCompare(b.id, undefined, {
          numeric: true,
          sensitivity: "base",
        });
      });
  }

  function makeProviderIcon(model) {
    var icon = document.createElement("span");
    icon.className = "ai-provider-icon";
    icon.setAttribute("data-provider", model.provider);
    icon.textContent = model.mark;
    return icon;
  }

  function makeModelCopy(model) {
    var copy = document.createElement("span");
    copy.className = "ai-model-option-copy";
    var name = document.createElement("strong");
    name.textContent = model.id;
    var brand = document.createElement("small");
    brand.textContent = model.provider;
    copy.appendChild(name);
    copy.appendChild(brand);
    return copy;
  }

  function findModel(models, id) {
    return (
      models.find(function (model) {
        return model.id === id;
      }) || models[0]
    );
  }

  function updateTrigger(trigger, model) {
    trigger.setAttribute("aria-haspopup", model ? "dialog" : "false");
    if (!model) {
      trigger.querySelector("strong").textContent = "Retry models";
      trigger.querySelector("small").textContent = "";
      trigger.title = "Retry loading AI models";
      return;
    }
    var oldIcon = trigger.querySelector(".ai-provider-icon");
    oldIcon.textContent = model.mark;
    oldIcon.setAttribute("data-provider", model.provider);
    trigger.querySelector("strong").textContent = model.id;
    trigger.querySelector("small").textContent = model.provider;
    trigger.title = model.id + " · " + model.provider;
  }

  function buildNativeSelect(select, models, selected) {
    select.innerHTML = "";
    var groups = {};
    models.forEach(function (model) {
      if (!groups[model.provider]) groups[model.provider] = [];
      groups[model.provider].push(model);
    });
    Object.keys(groups).forEach(function (provider) {
      var group = document.createElement("optgroup");
      group.label = provider;
      groups[provider].forEach(function (model) {
        var option = document.createElement("option");
        option.value = model.id;
        option.textContent = model.id;
        option.selected = model.id === selected;
        group.appendChild(option);
      });
      select.appendChild(group);
    });
  }

  function renderModelList(query) {
    var selected = modelEl.value;
    var search = String(query || "")
      .trim()
      .toLowerCase();
    var filtered = chatModels.filter(function (model) {
      return (
        !search ||
        model.id.toLowerCase().indexOf(search) >= 0 ||
        model.provider.toLowerCase().indexOf(search) >= 0
      );
    });
    modelList.innerHTML = "";

    if (!filtered.length) {
      var empty = document.createElement("div");
      empty.className = "ai-model-empty";
      empty.textContent = "No models match that";
      modelList.appendChild(empty);
      return;
    }

    var currentProvider = "";
    filtered.forEach(function (model) {
      if (model.provider !== currentProvider) {
        currentProvider = model.provider;
        var heading = document.createElement("div");
        heading.className = "ai-model-group-title";
        heading.textContent = currentProvider;
        modelList.appendChild(heading);
      }
      var option = document.createElement("button");
      option.type = "button";
      option.className =
        "ai-model-option" + (model.id === selected ? " selected" : "");
      option.setAttribute("data-model-value", model.id);
      option.setAttribute("aria-pressed", String(model.id === selected));
      option.appendChild(makeProviderIcon(model));
      option.appendChild(makeModelCopy(model));
      var check = document.createElement("span");
      check.className = "ai-model-check";
      check.textContent = model.id === selected ? "✓" : "";
      option.appendChild(check);
      modelList.appendChild(option);
    });
  }

  function closeModelMenus() {
    modelMenu.hidden = true;
    modelTrigger.setAttribute("aria-expanded", "false");
  }

  function openModelMenu() {
    if (!chatModels.length) return loadModels();
    var wasOpen = !modelMenu.hidden;
    closeModelMenus();
    if (wasOpen) return;
    renderModelList(modelSearch.value);
    modelMenu.hidden = false;
    modelTrigger.setAttribute("aria-expanded", "true");
    modelSearch.focus();
  }

  function selectModel(id) {
    var model = findModel(chatModels, id);
    if (!model) return;
    modelEl.value = model.id;
    updateTrigger(modelTrigger, model);
    closeModelMenus();
  }

  function applyModels(list) {
    // The server has already filtered the catalog to configured chat IDs.
    // Multimodal chat models can legitimately include "image" in their name.
    chatModels = normalizeModels(list);
    // A configured default only fills in when the provider list is missing one.
    if (!chatModels.length && defaultModel)
      chatModels = normalizeModels([{ id: defaultModel }]);
    if (!chatModels.length) throw new Error("No AI models are available right now.");

    var selectedChat = defaultModel
      ? findModel(chatModels, defaultModel)
      : chatModels[0];
    buildNativeSelect(modelEl, chatModels, selectedChat && selectedChat.id);
    updateTrigger(modelTrigger, selectedChat);
    renderModelList("");
  }

  function retryDeadline(response) {
    var value = response.headers.get("Retry-After");
    if (!value) return 0;
    var deadline = /^\d+$/.test(value)
      ? Date.now() + Number(value) * 1000
      : Date.parse(value);
    return Number.isFinite(deadline) ? deadline : 0;
  }

  function retryMessage(deadline) {
    var seconds = Math.ceil((deadline - Date.now()) / 1000);
    return seconds > 0 ? "AI is busy. Try again in " + seconds + "s." : "";
  }

  async function loadModels(retried) {
    if (modelRequest || chatModels.length) return;
    var wait = retryMessage(modelRetryAt);
    if (wait) return setErr(wait);
    clearTimeout(modelRetryTimer);
    modelRetryTimer = null;
    var controller = new AbortController();
    modelRequest = controller;
    var timeout = setTimeout(function () { controller.abort(); }, 20000);
    modelTrigger.disabled = true;
    modelTrigger.querySelector("strong").textContent = "Loading models…";
    setErr("");
    syncActionButtons();
    try {
      var response = await fetch("/api/ai/models", {
        headers: apiHeaders(),
        signal: controller.signal,
      });
      if (!response.ok) modelRetryAt = retryDeadline(response);
      var data = await response.json().catch(function () { return null; });
      if (response.status === 401) throw new Error("Sign in to Chat to use AI.");
      if (!response.ok || !data || !data.ok)
        throw new Error((data && data.error) || "Could not load AI models.");
      defaultModel = typeof data.default_model === "string" ? data.default_model.trim() : "";
      applyModels(Array.isArray(data.data) ? data.data : []);
    } catch (error) {
      updateTrigger(modelTrigger, null);
      var message = response ? error.message : "Could not load AI models. Check your connection.";
      if (controller.signal.aborted) message = "Loading AI models timed out.";
      setErr(retryMessage(modelRetryAt) || message);
      // Only the catalog GET can retry automatically, once per attempt.
      var transient = !response || response.status === 429 || response.status >= 500;
      if (!retried && !controller.signal.aborted && transient) {
        var delay = Math.max(0, modelRetryAt - Date.now()) || 2000;
        if (delay <= 2147483647)
          modelRetryTimer = setTimeout(function () { loadModels(true); }, delay);
      }
    } finally {
      clearTimeout(timeout);
      modelRequest = null;
      modelTrigger.disabled = false;
      syncActionButtons();
      if (!pageHidden) resumeModelLookup();
    }
  }

  function addMsg(role, text, images) {
    var empty = msgsEl.querySelector(".ai-empty");
    if (empty) empty.remove();
    var wrap = document.createElement("div");
    wrap.className = "ai-msg " + (role === "user" ? "user" : "assistant");
    var head = document.createElement("div");
    head.className = "ai-msg-head";
    head.textContent = role === "user" ? "you" : "aetheris ai";
    var bubble = document.createElement("div");
    bubble.className = "ai-bubble";
    bubble.textContent = text || "";
    if (images && images.length) {
      var media = document.createElement("div");
      media.className = "ai-message-images";
      images.forEach(function (image) {
        var img = document.createElement("img");
        img.src = image.dataUrl;
        img.alt = image.name;
        media.appendChild(img);
      });
      bubble.appendChild(media);
    }
    wrap.appendChild(head);
    wrap.appendChild(bubble);
    msgsEl.appendChild(wrap);
    scrollBottom();
    return bubble;
  }

  function addTyping() {
    var wrap = document.createElement("div");
    wrap.className = "ai-msg assistant";
    wrap.id = "ai-typing";
    wrap.innerHTML =
      '<div class="ai-msg-head">aetheris ai</div><div class="ai-typing"><span></span><span></span><span></span></div>';
    msgsEl.appendChild(wrap);
    scrollBottom();
    return wrap;
  }

  function scrollBottom() {
    msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  function setErr(msg) {
    errEl.textContent = msg || "";
  }

  function syncActionButtons() {
    var chatReady = !modelRequest && Boolean(chatInp.value.trim() || attachments.length);
    chatSend.disabled = busying || !chatReady;
    chatSend.classList.toggle("is-ready", chatReady && !busying);
  }

  function setBusy(busy) {
    busying = busy;
    chatInp.disabled = busy;
    modelEl.disabled = busy;
    modelTrigger.disabled = busy;
    attachButton.disabled = busy;
    $("ai-clear").disabled = busy;
    $("ai-clear-mobile").disabled = busy;
    syncActionButtons();
    if (busy) closeModelMenus();
  }

  function renderAttachments() {
    attachmentsEl.innerHTML = "";
    attachmentsEl.classList.toggle("has-items", attachments.length > 0);
    attachments.forEach(function (attachment, index) {
      var item = document.createElement("div");
      item.className = "ai-attachment";
      var img = document.createElement("img");
      img.src = attachment.dataUrl;
      img.alt = "";
      var copy = document.createElement("span");
      copy.className = "ai-attachment-copy";
      var name = document.createElement("strong");
      name.textContent = attachment.name;
      var size = document.createElement("small");
      size.textContent = (attachment.size / 1024 / 1024).toFixed(1) + " MB";
      copy.appendChild(name);
      copy.appendChild(size);
      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "ai-attachment-remove";
      remove.setAttribute("data-remove-attachment", String(index));
      remove.setAttribute("aria-label", "Remove " + attachment.name);
      remove.textContent = "×";
      item.appendChild(img);
      item.appendChild(copy);
      item.appendChild(remove);
      attachmentsEl.appendChild(item);
    });
    syncActionButtons();
  }

  function readFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve({
          name: file.name,
          size: file.size,
          type: file.type,
          dataUrl: reader.result,
        });
      };
      reader.onerror = function () {
        reject(new Error("Could not read " + file.name + "."));
      };
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(files) {
    var incoming = Array.prototype.slice.call(files || []);
    var room = maxAttachments - attachments.length;
    if (!room) {
      setErr("You can attach up to three images per message.");
      return;
    }
    incoming = incoming.slice(0, room);
    for (var i = 0; i < incoming.length; i++) {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(incoming[i].type)) {
        setErr("Use a PNG, JPG, WebP or GIF image.");
        fileInput.value = "";
        return;
      }
      if (incoming[i].size > maxFileBytes) {
        setErr(incoming[i].name + " is larger than 4 MB.");
        fileInput.value = "";
        return;
      }
    }
    try {
      var epoch = attachmentEpoch;
      var loaded = await Promise.all(incoming.map(readFile));
      if (busying || epoch !== attachmentEpoch) return;
      attachments = attachments.concat(loaded).slice(0, maxAttachments);
      setErr("");
      renderAttachments();
    } catch (error) {
      setErr(error.message || "Could not attach that image.");
    } finally {
      fileInput.value = "";
    }
  }

  // Build a request from the current prompt and the most recent complete
  // exchanges. Keep the visible transcript and the retry draft intact.
  function chatWindow(history) {
    var textLeft = 200000;
    var imageLeft = 17 * 1024 * 1024; // leaves room in the route's 20 MiB body
    function fit(message, current) {
      var content = message.content;
      if (Array.isArray(content)) {
        var images = content.reduce(function (sum, part) {
          return sum + (part.type === "image_url" ? part.image_url.url.length : 0);
        }, 0);
        if (images > imageLeft) {
          if (current) throw new Error("These images are too large. Remove an attachment and retry.");
          content = content.filter(function (part) { return part.type !== "image_url"; });
          if (!content.length) content = "[Earlier image omitted]";
        } else imageLeft -= images;
      }
      textLeft -= typeof content === "string" ? content.length : content.reduce(function (sum, part) {
        return sum + (part.text || "").length;
      }, 0);
      return { role: message.role, content: content };
    }
    var result = [fit(history[history.length - 1], true)];
    if (textLeft < 0) throw new Error("Your message exceeds 200,000 characters. Shorten it and retry.");
    for (var i = history.length - 2; i >= 1 && result.length + 2 <= 200; i -= 2) {
      var answer = fit(history[i], false);
      var prompt = fit(history[i - 1], false);
      if (textLeft < 0) break;
      result.push(answer, prompt);
    }
    return result.reverse();
  }

  async function sendChat() {
    var text = chatInp.value.trim();
    if ((!text && !attachments.length) || busying) return;
    var model = modelEl.value || defaultModel;
    if (!model) return loadModels();
    var wait = retryMessage(chatRetryAt);
    if (wait) return setErr(wait);
    var pendingAttachments = attachments.slice();
    var messageContent = text;
    if (pendingAttachments.length) {
      messageContent = [];
      if (text) messageContent.push({ type: "text", text: text });
      pendingAttachments.forEach(function (attachment) {
        messageContent.push({
          type: "image_url",
          image_url: { url: attachment.dataUrl },
        });
      });
    }

    chatInp.value = "";
    attachments = [];
    resizeInput(chatInp);
    renderAttachments();
    setErr("");

    convos.push({ role: "user", content: messageContent });
    var userBubble = addMsg(
      "user",
      text ||
        (pendingAttachments.length === 1
          ? "Attached an image"
          : "Attached " + pendingAttachments.length + " images"),
      pendingAttachments,
    );
    setBusy(true);
    var typing = addTyping();
    var controller = new AbortController();
    var timeout = setTimeout(function () {
      controller.abort();
    }, 310000);
    var bubble = null;

    try {
      var messages = chatWindow(convos);
      var response = await fetch("/api/ai/chat", {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({ model: model, messages: messages, stream: true }),
        signal: controller.signal,
      });
      if (!response.ok) {
        chatRetryAt = retryDeadline(response);
        var errorData = await response.json().catch(function () {
          return {};
        });
        throw new Error(
          retryMessage(chatRetryAt) || (errorData && errorData.error) ||
            "Request failed (" + response.status + ").",
        );
      }

      var answer = "";
      function receiveLine(line) {
        line = line.trim();
        if (line.indexOf("data:") !== 0) return;
        var data = line.slice(5).trim();
        if (data === "[DONE]") return;
        var json;
        try {
          json = JSON.parse(data);
        } catch (_) {
          return;
        }
        if (json.error)
          throw new Error(json.error.message || String(json.error));
        var delta =
          (json.choices &&
            json.choices[0] &&
            json.choices[0].delta &&
            json.choices[0].delta.content) ||
          "";
        if (typeof delta !== "string" || !delta) return;
        if (!bubble) {
          typing.remove();
          bubble = addMsg("assistant", "");
        }
        var atBottom =
          msgsEl.scrollHeight - msgsEl.scrollTop <= msgsEl.clientHeight + 100;
        answer += delta;
        bubble.textContent = answer;
        if (atBottom) scrollBottom();
      }
      if (
        (response.headers.get("content-type") || "").includes(
          "application/json",
        )
      ) {
        var full = await response.json();
        if (full.error)
          throw new Error(full.error.message || String(full.error));
        answer =
          (full.choices &&
            full.choices[0] &&
            full.choices[0].message &&
            full.choices[0].message.content) ||
          "";
        if (typeof answer !== "string")
          throw new Error("The AI returned an unsupported response.");
      } else {
        if (!response.body)
          throw new Error("This browser could not read the AI stream.");
        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var buffer = "";
        for (;;) {
          var result = await reader.read();
          if (result.done) {
            buffer += decoder.decode();
            if (buffer.trim()) receiveLine(buffer);
            break;
          }
          buffer += decoder.decode(result.value, { stream: true });
          var lines = buffer.split("\n");
          buffer = lines.pop();
          for (var i = 0; i < lines.length; i++) {
            receiveLine(lines[i]);
          }
        }
      }
      if (!answer)
        throw new Error("No response returned. Your draft has been restored.");
      if (!bubble) {
        if (typing.parentNode) typing.parentNode.removeChild(typing);
        bubble = addMsg("assistant", answer);
      }
      convos.push({ role: "assistant", content: answer });
    } catch (error) {
      // Cancel the stream so it doesn't keep downloading after an error.
      controller.abort();
      if (typing.parentNode) typing.parentNode.removeChild(typing);
      convos.pop();
      if (userBubble.parentNode) userBubble.parentNode.remove();
      if (bubble && bubble.parentNode) bubble.parentNode.remove();
      chatInp.value = text;
      resizeInput(chatInp);
      attachments = pendingAttachments;
      renderAttachments();
      setErr(
        error && error.message
          ? error.message
          : "Something went wrong. Try again.",
      );
    } finally {
      clearTimeout(timeout);
      setBusy(false);
    }
  }

  function clearChat() {
    if (busying) return;
    attachmentEpoch++;
    convos = [];
    attachments = [];
    renderAttachments();
    msgsEl.innerHTML =
      '<div class="ai-empty">' +
      "<h1>ask anything</h1>" +
      "<p>questions, homework, code, or drop in a screenshot.</p>" +
      '<div class="ai-prompt-grid">' +
      '<button type="button" data-chat-prompt="Explain this like I\'m 12: ">explain something simply</button>' +
      '<button type="button" data-chat-prompt="Check my answer and tell me where I went wrong: ">check my work</button>' +
      '<button type="button" data-chat-prompt="What\'s in this image?">what\'s in this image?</button>' +
      "</div></div>";
    setErr("");
    chatInp.value = "";
    resizeInput(chatInp);
    syncActionButtons();
  }

  function resizeInput(element) {
    element.style.height = "auto";
    element.style.height = Math.min(element.scrollHeight, 140) + "px";
  }

  modelTrigger.addEventListener("click", openModelMenu);
  function resumeModelLookup() {
    if (!resumeModels || modelRequest) return;
    resumeModels = false;
    modelRetryTimer = setTimeout(function () { loadModels(true); }, Math.max(0, modelRetryAt - Date.now()));
  }
  window.addEventListener("pagehide", function () {
    pageHidden = true;
    resumeModels = !!(modelRequest || modelRetryTimer);
    clearTimeout(modelRetryTimer);
    if (modelRequest) modelRequest.abort();
  });
  window.addEventListener("pageshow", function (event) {
    pageHidden = false;
    if (event.persisted) resumeModelLookup();
  });
  modelSearch.addEventListener("input", function () {
    renderModelList(modelSearch.value);
  });
  modelList.addEventListener("click", function (event) {
    var option = event.target.closest("[data-model-value]");
    if (option) selectModel(option.getAttribute("data-model-value"));
  });
  document.addEventListener("click", function (event) {
    if (!event.target.closest(".ai-model-picker")) closeModelMenus();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closeModelMenus();
  });

  attachButton.addEventListener("click", function () {
    fileInput.click();
  });
  fileInput.addEventListener("change", function () {
    addFiles(fileInput.files);
  });
  attachmentsEl.addEventListener("click", function (event) {
    if (busying) return;
    var remove = event.target.closest("[data-remove-attachment]");
    if (!remove) return;
    attachments.splice(
      Number(remove.getAttribute("data-remove-attachment")),
      1,
    );
    renderAttachments();
  });

  chatSend.addEventListener("click", sendChat);
  chatInp.addEventListener("input", function () {
    resizeInput(chatInp);
    syncActionButtons();
  });
  chatInp.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendChat();
    }
  });
  $("ai-clear").addEventListener("click", clearChat);
  $("ai-clear-mobile").addEventListener("click", clearChat);
  msgsEl.addEventListener("click", function (event) {
    var starter = event.target.closest("[data-chat-prompt]");
    if (!starter) return;
    chatInp.value = starter.getAttribute("data-chat-prompt");
    resizeInput(chatInp);
    syncActionButtons();
    chatInp.focus();
  });

  document.addEventListener("keydown", function (event) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "n") {
      event.preventDefault();
      clearChat();
      chatInp.focus();
    }
  });

  app.classList.add("mode-chat");
  clearChat();
  syncActionButtons();
  loadModels();
})();
