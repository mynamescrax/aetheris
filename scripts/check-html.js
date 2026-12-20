import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { parse } from "acorn";
import { SAXParser } from "parse5-sax-parser";

// Parse like the browser: comments, templates and JSON script tags aren't JS.
// Never execute game code as part of the checks.
export function checkHtml(file) {
  const html = readFileSync(file, "utf8");
  if (!html.trim() || /^\s*(?:Couldn't find the requested file|404: Not Found|Failed to fetch)/i.test(html))
    throw new Error("Expected a page, found an empty file or a saved download error.");
  const parser = new SAXParser({ sourceCodeLocationInfo: true });
  const sources = [], inline = [];
  let script;
  parser.on("startTag", tag => {
    if (tag.tagName === "script") script = tag;
  });
  parser.on("endTag", ({ tagName, sourceCodeLocation }) => {
    if (tagName !== "script" || !script) return;
    const { attrs, sourceCodeLocation: start } = script;
    script = null;
    const src = attrs.find(attr => attr.name === "src");
    if (src) return sources.push(src.value);
    const type = attrs.find(attr => attr.name === "type")?.value.trim().toLowerCase();
    if (type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type)) return;
    const code = html.slice(start.endOffset, sourceCodeLocation.startOffset);
    if (!code.trim()) return;
    try {
      if (type === "module") parse(code, { ecmaVersion: "latest", sourceType: "module" });
      else new Script(code, { filename: String(file), lineOffset: start.endLine - 1 });
      if (/\bplayer\.load\s*\(\s*["'`]\$1["'`]/.test(code)) throw new Error("Missing game URL");
    } catch (error) {
      throw new Error(`script at line ${start.startLine}: ${error.message}`, { cause: error });
    }
    inline.push(code);
  });
  parser.end(html);
  if (script) throw new Error(`Unclosed script at line ${script.sourceCodeLocation.startLine}`);
  return { html, sources, inline };
}
