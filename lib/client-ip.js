import { isIP } from "node:net";
import { bunnyDelivery } from "./site-hosts.js";

// Bunny supplies X-Real-IP. Only use it when Caddy saw a published edge IP
// as the direct peer. Refresh on demand; requests never wait for this lookup.
export function createBunnyForwarder(fetcher = fetch, now = Date.now) {
  let edges = new Set();
  let refreshAt = 0, expires = 0;
  async function refresh() {
    const lists = await Promise.all(["", "/ipv6"].map(async suffix => {
      const res = await fetcher("https://api.bunny.net/system/edgeserverlist" + suffix, {
        redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }
      const ips = await res.json();
      if (!Array.isArray(ips) || !ips.length || ips.length > 10000 || !ips.every(ip => isIP(ip)))
        throw new Error("Invalid edge address list");
      return ips;
    }));
    edges = new Set(lists.flat());
    refreshAt = now() + 12 * 3600_000;
    expires = now() + 24 * 3600_000;
  }
  return request => {
    if (!bunnyDelivery(request)) return;
    const headers = request.headers;
    delete headers["cf-connecting-ip"];
    const visitor = String(headers["x-real-ip"] || "").trim().replace(/^::ffff:/, "");
    const peer = String(headers["x-forwarded-for"] || "").split(",").at(-1).trim().replace(/^::ffff:/, "");
    if (!isIP(visitor) || !isIP(peer)) return;
    const time = now();
    if (time >= refreshAt) {
      refreshAt = time + 60_000;
      refresh().catch(e => console.warn("[bunny] edge IP refresh failed:", e.message));
    }
    if (time < expires && edges.has(peer)) headers["x-forwarded-for"] = visitor;
  };
}

// Raw handlers do not get Fastify's trustProxy processing. Only trust forwarded
// headers when our direct peer is the loopback Caddy proxy. Caddy strips
// Cf-Connecting-Ip from non-Cloudflare peers, so it is safe to prefer here.
export function rawClientIp(request) {
  const peer = request.socket?.remoteAddress || "unknown";
  const address = peer.replace(/^::ffff:/, "");
  const loopback =
    address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
  if (loopback) {
    const cf = String(request.headers["cf-connecting-ip"] || "").trim();
    if (isIP(cf)) return cf.replace(/^::ffff:/, "");
    const forwarded = request.headers["x-forwarded-for"];
    const last = String(forwarded || "")
      .split(",")
      .at(-1)
      .trim();
    if (isIP(last)) return last.replace(/^::ffff:/, "");
  }
  return address;
}
