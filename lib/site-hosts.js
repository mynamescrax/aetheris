// Bunny pull zones proxy http://144.91.64.65 with Host: 144.91.64.65 and pass
// the visitor-facing mirror hostname in CDN-Host.
export function bunnyDelivery(req) {
  if (req.headers.host !== "144.91.64.65" || req.headers["x-aetheris-delivery"] !== "bunny") return false;
  const peer = (req.raw || req).socket?.remoteAddress;
  return peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
}

export function publicHost(req) {
  if (!bunnyDelivery(req)) return req.headers.host || "aetheris.win";
  const host = String(req.headers["cdn-host"] || "").trim().toLowerCase();
  return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(host) ? host : "aetheris.win";
}
