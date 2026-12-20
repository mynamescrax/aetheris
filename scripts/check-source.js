import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkHtml } from "./check-html.js";

let checked = 0;
const failures = [];
const gamePages = new Set();

function walk(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) {
      if (
        !["node_modules", "database", "games", "images", ".git"].includes(
          entry.name,
        )
      )
        walk(file);
      continue;
    }
    try {
      if (file.endsWith(".js")) {
        const result = spawnSync(process.execPath, ["--check", file], {
          encoding: "utf8",
        });
        if (result.status !== 0) throw new Error(result.stderr.trim());
        checked++;
      } else if (file.endsWith(".html")) {
        checked += checkHtml(file).inline.length;
      } else if (
        file.endsWith(".json") &&
        // join() emits backslashes on Windows; compare separators agnostically.
        file.replaceAll("\\", "/").includes("assets/data")
      ) {
        const data = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(data) && !Array.isArray(data.games))
          throw new Error("Unexpected catalog format.");
        // Check the public launch pages without crawling vendored game builds.
        for (const item of Array.isArray(data) ? data : data.games) {
          const target = item.url || item.html || item.iframe || item.href;
          if (!/^\/?assets\/games\//.test(target)) continue;
          const { pathname } = new URL(target, "https://localhost/");
          if (pathname.startsWith("/assets/games/") && pathname.endsWith(".html"))
            gamePages.add(join("public", decodeURIComponent(pathname)));
        }
        checked++;
      }
    } catch (error) {
      failures.push(file + ": " + error.message);
    }
  }
}
walk("public");
walk("views");
for (const file of gamePages) {
  try {
    checked += checkHtml(file).inline.length;
  } catch (error) {
    failures.push(file + ": " + error.message);
  }
}
for (const file of [
  "index.js",
  "monitor.js",
  "movie-relay.js",
  "lc-relay.js",
]) {
  const result = spawnSync(process.execPath, ["--check", file], {
    encoding: "utf8",
  });
  if (result.status !== 0) failures.push(file + ": " + result.stderr.trim());
  checked++;
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else
  console.log(
    `Checked ${checked} scripts, inline blocks, and catalogs including ${gamePages.size} game/app pages; no syntax/JSON errors.`,
  );
