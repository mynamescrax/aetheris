import assert from "node:assert/strict";
import test from "node:test";
import { checkHtml } from "../scripts/check-html.js";

// Require the game's own entry point: a saved error page can have valid scripts too.
const entries = {
  "12minibattles": "/12.js",
  cuttherope: "/scripts/ctr.js",
  jellytruckgood: "/jellytruck/js/main.js",
  castlewarsmodern: "/modmain.js",
  footballlegends: "/legends.js",
  getontop: "/side/got/main.js",
  drawclimber: "egret.runEgret",
  "1on1soccer": "1on1soccer_24.swf",
  burritobison: "Burrito_Bison.swf",
  bbr: "Burrito_Bison_Revenge_FIX.swf",
  catmario: "catmario.swf",
  chaosfaction2: "535370_CF2_NG.swf",
  civiballs2: "510812_civiballs_2.swf",
  civiballs: "489640_civiballs.swf",
  papasburgeria: "YHiaMNblkItEvi.swf",
  impossiblequiz: "theimpossiblequiz.swf",
  escapingtheprison: "Henry%20Stickmin%20-%20Escaping%20the%20Prison.swf",
  stealingthediamond: "574241_DiamondNGSP.swf",
  bloxorz: "Bloxors.swf",
  curveball: "curve_ball.swf",
  bloonsTD2: "Bloons_Tower_Defense_2.swf",
  bloonsTD4: "Bloons-Tower-Defense-4.swf",
};

for (const [game, entry] of Object.entries(entries)) {
  test(`${game}.html has a game loader and valid inline scripts`, () => {
    const file = new URL(
      `../public/assets/games/${game}.html`,
      import.meta.url,
    );
    const { html, sources, inline } = checkHtml(file);
    const code = inline.join("\n");
    if (!entry.endsWith(".swf")) {
      assert.ok(
        sources.some((src) => src.endsWith(entry)) || code.includes(entry),
        `Missing ${entry}`,
      );
      return;
    }
    assert.doesNotMatch(html, /<(?:embed|object|param)\b/i);
    assert.equal(code.match(/\bcreatePlayer\s*\(/g)?.length, 1);
    assert.equal(code.match(/\bplayer\.load\s*\(/g)?.length, 1);
    const swf = code.match(
      /\bplayer\.load\(\s*["'](https:\/\/[^"']+\.swf)["']\s*\)/,
    )?.[1];
    assert.ok(swf?.endsWith(`/${entry}`), `Expected Ruffle to load ${entry}`);
  });
}
