"""Exercise the real server, service worker and pinned proxy bundles on loopback."""
from contextlib import contextmanager
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]


@contextmanager
def local_app():
    with tempfile.TemporaryDirectory(prefix="aetheris-browser-") as runtime:
        env = dict(os.environ, PORT="0", HOST="127.0.0.1", WISP_ENGINE="wisp-js",
                   AETHERIS_RELEASE="browser-test", GAME_ASSET_DISK_CACHE_MB="0",
                   STATS_WEBHOOK_URL="", REPORT_WEBHOOK_URL="", MOVIE_WEBHOOK_URL="",
                   CRAX_GPT_KEY="", TMDB_API_KEY="", MOVIE_RELAY_HOST="")
        child = subprocess.Popen(["node", ROOT / "index.js"], cwd=runtime, env=env,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        deadline = threading.Timer(20, child.kill)
        deadline.start()
        try:
            for line in child.stdout:
                match = re.search(r"http://localhost:(\d+)", line)
                if match:
                    break
            else:
                raise RuntimeError("Test server did not start")
            deadline.cancel()
            port = int(match[1])
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            conn.request("GET", "/healthz")
            assert json.load(conn.getresponse())["release"] == "browser-test"
            conn.close()
            yield f"http://127.0.0.1:{port}"
        finally:
            deadline.cancel()
            child.terminate()
            child.wait(timeout=5)


def worker_replacement(browser, origin):
    context = browser.new_context()

    def serve(route):
        url = route.request.url
        if not url.startswith(origin + "/"):
            return route.abort()
        if urlsplit(url).path == "/online":
            return route.fulfill(status=204)
        return route.continue_()

    context.route("**/*", serve)
    context.add_init_script("delete AbortSignal.timeout; delete URL.canParse;")
    page = context.new_page()
    page.goto(origin + "/search.html", wait_until="networkidle")
    context.clear_cookies()  # Lose the visit between entry and first interaction.
    page.locator("#enter").click()
    expect(page.frame_locator("#mainframe").locator("#sj-address")).to_be_attached(timeout=12000)
    search = page.frame(url="**/search.html*")
    search.evaluate("""() => {
        const open = indexedDB.open.bind(indexedDB);
        indexedDB.open = (name, ...args) => name === '/idbfs' ? {} : open(name, ...args);
    }""")

    def navigate(sequence):
        # This local page renders a deterministic message without loading a game or provider.
        search.evaluate("n => { gourl(location.origin + '/assets/game-embed.html?test=' + n, true); }", sequence)
        expect(search.frame_locator("#search-results iframe").locator("body")).to_contain_text(
            "Invalid local game.", timeout=15000)
        assert search.evaluate("getframeurl()") == f"{origin}/assets/game-embed.html?test={sequence}"

    navigate(1)
    search.evaluate("""async () => {
        window.firstController = backend;
        window.firstWorker = navigator.serviceWorker.controller;
        await navigator.serviceWorker.register('/v/w.js?replacement=1', {scope: '/', updateViaCache: 'none'});
    }""")
    search.wait_for_function("navigator.serviceWorker.controller !== firstWorker", timeout=10000)
    navigate(2)
    assert search.evaluate("backend === firstController && backend.serviceWorkerController === navigator.serviceWorker.controller")
    search.evaluate("""() => {
        const frame = document.createElement('iframe');
        frame.id = 'lost';
        frame.src = '/~/sj/lost/frame/' + encodeURIComponent(location.origin + '/assets/game-embed.html');
        document.body.appendChild(frame);
    }""")
    expect(search.frame_locator("#lost").locator('meta[name="aetheris-error"]')).to_have_attribute(
        "content", "proxy", timeout=10000)
    assert search.evaluate("async () => (await navigator.serviceWorker.getRegistrations()).length") == 1
    context.close()


def transport_reset(browser, origin):
    page = browser.new_page(service_workers="block")
    page.goto(origin, wait_until="networkidle")
    # A silent socket stays open until the client explicitly disposes of it.
    page.evaluate("""async () => {
        window.sockets = [];
        window.sessions = [];
        window.WebSocket = class extends EventTarget {
            constructor() {
                super(); sockets.push(this);
                queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
                    data: Uint8Array.from([3,0,0,0,0,64,0,0,0]).buffer
                })));
            }
            send() { this.sent = true; }
            close() { this.closed = true; queueMicrotask(() => this.dispatchEvent(new CloseEvent('close'))); }
        };
        const Client = (await import('/v/t2/index.js')).default;
        window.openClient = async () => {
            window.client = new Client({wisp: 'ws://localhost/rt/'});
            await client.init();
            sessions.push(client.session);
            client.request(new URL('http://fixture.test/'), 'GET', null, [], AbortSignal.timeout(5000)).catch(() => {});
        };
    }""")
    for index in range(2):
        page.evaluate("openClient()")
        page.wait_for_function("i => sockets[i]?.sent", arg=index, timeout=5000)
        page.evaluate("client.close(); client.close()")
    page.wait_for_function("sessions.every(s => !s.session_ptr)", timeout=5000)
    assert page.evaluate("sockets.length === 2 && sockets.every(s => s.closed)")
    page.close()


with local_app() as origin, sync_playwright() as p:
    for engine in (p.chromium, p.webkit):
        browser = engine.launch(headless=True)
        try:
            worker_replacement(browser, origin)
            if engine.name == "chromium":
                transport_reset(browser, origin)
            print(engine.name, "proxy recovery passed")
        finally:
            browser.close()
