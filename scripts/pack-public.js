import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { minify as minifyHtml } from "html-minifier-terser";
import { minify as minifyJs } from "terser";

const publicDir = process.argv[2];
if (!publicDir) throw new Error("Pass the public directory of a staged release.");

// Inline event handlers and separately loaded scripts share global names.
const jsOptions = { compress: false, mangle: { toplevel: false } };

for (const dir of [publicDir, join(publicDir, "js")]) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(html|js)$/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    const source = await readFile(path, "utf8");
    const packed = entry.name.endsWith(".html")
      ? await minifyHtml(source, {
        collapseWhitespace: true,
        conservativeCollapse: true,
        removeComments: true,
        minifyJS: jsOptions,
      })
      : (await minifyJs(source, jsOptions)).code;
    await writeFile(path, packed);
  }
}
