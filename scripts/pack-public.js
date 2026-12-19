import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tokenizer } from "acorn";
import { minify as minifyHtml } from "html-minifier-terser";
import { SAXParser } from "parse5-sax-parser";
import { minify as minifyJs } from "terser";

const publicDir = process.argv[2];
if (!publicDir) throw new Error("Pass the public directory of a staged release.");

// Inline event handlers and separately loaded scripts share global names.
const jsOptions = { compress: false, mangle: { toplevel: false } };

function replaceRanges(source, edits) {
  const chunks = [];
  let offset = 0;
  for (const { start, end, value } of edits) {
    chunks.push(source.slice(offset, start), value);
    offset = end;
  }
  chunks.push(source.slice(offset));
  return chunks.join("");
}

async function packJs(source, inline = false) {
  const { code } = await minifyJs(source, {
    ...jsOptions,
    parse: { bare_returns: inline },
  });
  const edits = [];
  for (const { type, value, start, end } of tokenizer(code, { ecmaVersion: "latest" })) {
    // Keep directives literal and cap expansion of large embedded strings.
    if (type.label !== "string" || value.startsWith("use ") || !/^[\x20-\x7e]{4,160}$/.test(value))
      continue;
    const body = Array.from(value, (character) =>
      /[a-z0-9]/i.test(character)
        ? "\\x" + character.charCodeAt(0).toString(16)
        : JSON.stringify(character).slice(1, -1),
    ).join("");
    edits.push({ start, end, value: '"' + body + '"' });
  }
  return replaceRanges(code, edits);
}

async function packHtml(source) {
  // Entry pages marked data-plain stay clean HTML: hex-escaped scripts and
  // entity-encoded ids look like an obfuscated cloaker to static classifiers.
  if (/<html\b[^>]*\bdata-plain\b/i.test(source)) {
    return minifyHtml(source.replace(/\s+data-plain\b/i, ""), {
      collapseWhitespace: true,
      conservativeCollapse: true,
      removeComments: true,
      minifyJS: async (code, inline) =>
        (await minifyJs(code, { ...jsOptions, parse: { bare_returns: inline } })).code,
    });
  }
  const html = await minifyHtml(source, {
    collapseWhitespace: true,
    conservativeCollapse: true,
    removeComments: true,
    minifyJS: packJs,
  });
  const edits = [];
  const parser = new SAXParser({ sourceCodeLocationInfo: true });
  parser.on("startTag", ({ tagName, attrs, sourceCodeLocation }) => {
    for (const { name, value } of attrs) {
      const location = sourceCodeLocation.attrs?.[name];
      if (!location) continue;
      let replacement;
      if (value && (name === "class" || name === "id")) {
        replacement = Array.from(value, (character) =>
          "&#x" + character.codePointAt(0).toString(16) + ";",
        ).join("");
      } else if (tagName === "script" && name === "src" &&
                 /^(?:\.\/|\/)?(?:js\/[^/]+\.js|sw\.js|register-sw\.js)\?v=[\d.]+$/.test(value)) {
        // Existing stamped URLs may still be cached with the previous packing.
        replacement = value + "&amp;packed=2";
      } else {
        continue;
      }
      edits.push({
        start: location.startOffset,
        end: location.endOffset,
        value: name + '="' + replacement + '"',
      });
    }
  });
  parser.resume();
  parser.end(html);
  return replaceRanges(html, edits);
}

for (const dir of [publicDir, join(publicDir, "js"), ...process.argv.slice(3)]) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(html|js)$/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    const source = await readFile(path, "utf8");
    const packed = entry.name.endsWith(".html")
      ? await packHtml(source)
      : await packJs(source);
    await writeFile(path, packed);
  }
}
