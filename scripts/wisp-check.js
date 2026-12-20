// Post-deploy proxy check, run by deploy.sh after the restart:
//   node scripts/wisp-check.js [port]
// 1. asks the app which Wisp engine is live (/wisp-status, loopback only)
// 2. opens a real Wisp stream through /rt/ to example.com:80 and expects
//    an HTTP response back.
// Exit 0 = configured engine ready, 2 = working but degraded or unverified,
// 1 = proxy is broken. deploy.sh treats 2 as a warning.
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";

const TARGET_HOST = process.env.WISP_CHECK_HOST || "example.com";
const TARGET_PORT = Number(process.env.WISP_CHECK_PORT) || 80;
const STATUS_BYTES = "HTTP/1.1 200".length;

function packet(type, streamid, payload) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32LE(streamid, 1);
  return Buffer.concat([head, payload]);
}

// The HTTP version and status can arrive in separate Wisp DATA packets.
export function wispprobe(base, { host = TARGET_HOST, port = TARGET_PORT, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Invalid Wisp check target port");
    const url = base.replace(/^http/, "ws").replace(/\/$/, "") + "/rt/";
    const ws = new WebSocket(url, { headers: { Origin: base.replace(/\/$/, "") } });
    ws.binaryType = "nodebuffer";
    let reply = "";
    let settled = false;
    const timer = setTimeout(() => {
      done(reject, new Error(`no reply from ${host}:${port} within ${timeoutMs}ms`));
    }, timeoutMs);
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      fn(v);
    };
    ws.on("open", () => {
      const connect = Buffer.alloc(3);
      connect[0] = 1; // TCP
      connect.writeUInt16LE(port, 1);
      ws.send(packet(1, 1, Buffer.concat([connect, Buffer.from(host)])));
      ws.send(
        packet(
          2,
          1,
          Buffer.from(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
        ),
      );
    });
    ws.on("message", (data) => {
      if (data.length < 5) return done(reject, new Error("truncated Wisp packet"));
      if (data.readUInt32LE(1) !== 1) return;
      if (data[0] === 2) {
        reply += data.subarray(5).toString("latin1", 0, STATUS_BYTES - reply.length);
        if (reply.length === STATUS_BYTES) done(resolve, reply);
      } else if (data[0] === 4) {
        done(reject, new Error(`stream closed by relay (reason 0x${data[5]?.toString(16)})`));
      }
    });
    ws.on("unexpected-response", (_req, res) =>
      done(reject, new Error(`upgrade refused: HTTP ${res.statusCode}`)),
    );
    ws.on("close", () => done(reject, new Error("WebSocket closed before HTTP reply")));
    ws.on("error", (err) => done(reject, err));
  });
}

export async function checkWisp(base, { startupMs = 10_000, log = console, ...target } = {}) {
  // Workers start independently. Bound the entire wait, including every JSON body.
  const deadline = AbortSignal.timeout(startupMs);
  let status = null;
  do {
    try {
      const res = await fetch(`${base}/wisp-status`, {
        signal: AbortSignal.any([deadline, AbortSignal.timeout(3000)]),
        redirect: "error",
      });
      if (res.ok) {
        const next = await res.json();
        if (next?.wanted && next.engine && Array.isArray(next.workers)) {
          const up = next.workers.filter(w => w?.up === true).length;
          const total = next.workers.length;
          const degraded = next.wanted === "wispurr" &&
            (next.engine !== "wispurr" || !up || up !== total);
          status = { engine: next.engine, up, total, degraded };
          if (!degraded) break;
        }
      } else res.body?.cancel().catch(() => {});
    } catch {
      /* retain the last valid answer */
    }
    await delay(500, null, { signal: deadline }).catch(() => {});
  } while (!deadline.aborted);

  try {
    const reply = await wispprobe(base, target);
    if (!/^HTTP\/1\.[01] \d{3}/.test(reply)) throw new Error(`unexpected reply: ${reply}`);
  } catch (err) {
    log.error(`!! Proxy check FAILED: ${err.message}`);
    return 1;
  }

  if (!status) {
    log.error("!! Proxy works but /wisp-status is unavailable; engine unverified.");
    return 2;
  }
  const { up, total } = status;
  if (status.degraded) {
    log.error(`!! Proxy works but ${up}/${total} wispurr workers are up` +
      (up ? "." : "; using the wisp-js FALLBACK."));
    return 2;
  }
  log.log(`-> Proxy check OK (${status.engine}${total ? `, ${up}/${total} workers up` : ""})`);
  return 0;
}

if (process.argv[1]?.endsWith("wisp-check.js")) {
  const port = Number(process.argv[2] || process.env.PORT) || 8080;
  checkWisp(`http://127.0.0.1:${port}`).then(
    (code) => process.exit(code),
    (err) => {
      console.error("!! Proxy check crashed:", err);
      process.exit(1);
    },
  );
}
