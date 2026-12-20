import http from "node:http";

// Relay fixtures pin their synthetic names to loopback via lookup(). A global
// HTTP proxy would resolve those names itself and receive the fixture traffic.
if (http.globalAgent.options.proxyEnv) {
  http.globalAgent = new http.Agent({ keepAlive: true, timeout: 5000 });
}
