// The regional servers see the relay's network. Keep the last good region
// while refreshing, and never hold up Unity if discovery is unavailable.
(async () => {
    for (const server of ["fra-1", "usa-1", "asia-1"]) {
        try {
            const response = await fetch("/proxy/veck-" + server + "/api/init", {
                signal: AbortSignal.timeout(2500),
                cache: "no-store"
            });
            if (!response.ok) continue;
            const { region } = await response.json();
            if (typeof region !== "string" || !region) continue;
            localStorage.setItem("bestServer", region === "EU" ? "EUROPE" : region);
            return;
        } catch {
            // Another regional endpoint may still be reachable.
        }
    }
})();
