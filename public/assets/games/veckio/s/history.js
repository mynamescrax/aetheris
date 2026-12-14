// Keep Unity menu navigation inside the embedded game on reload.
function sendPopState() {
    window.unityInstance?.SendMessage("BrowserHistoryManager", "PopState", history.state?.veckPath || "/");
}
window.addEventListener("popstate", sendPopState);

function goToWindow(name) {
    const path = "/" + name;
    if (path !== (history.state?.veckPath || "/")) {
        history.pushState({ veckPath: path }, "", location.href);
    }
}

function setURLHash(value) {
    const url = new URL(location.href);
    url.hash = value ? encodeURIComponent(value) : "";
    history.replaceState(history.state, "", url);
}

function getURLHash() {
    return location.hash ? decodeURIComponent(location.hash.slice(1)) : null;
}

async function setClipboard(value) {
    try {
        await navigator.clipboard.writeText(value);
    } catch (error) {
        console.warn("Veck could not copy the invite link.", error);
    }
}
