import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "src");
const distDir = path.join(__dirname, "dist");
fs.mkdirSync(distDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(srcDir, "app.js")],
  bundle: true,
  minify: true,
  format: "esm",
  target: ["es2022"],
  write: false,
});

const jsCode = built.outputFiles[0].text;
const template = fs.readFileSync(path.join(srcDir, "template.html"), "utf8");
const PLACEHOLDER = "<!--__APP_SCRIPT__-->";
assert.ok(template.includes(PLACEHOLDER), "Template missing <!--__APP_SCRIPT__--> placeholder");

const safeJs = jsCode.replace(/<\/script/gi, "<\\/script");
// IMPORTANT: Must use callback replacer so $&, $`, $', $$ in minified JS are NOT interpreted!
const finalHtml = template.replace(PLACEHOLDER, () => `<script type="module">\n${safeJs}\n</script>`);

// Build-time integrity assertions
const doctypeMatches = finalHtml.match(/<!doctype html>/gi) || [];
assert.equal(doctypeMatches.length, 1, `Expected 1 <!doctype html>, found ${doctypeMatches.length}`);
assert.ok(!finalHtml.includes(PLACEHOLDER), "Unresolved placeholder left in output HTML");

const scriptMatch = finalHtml.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
assert.ok(scriptMatch && scriptMatch[1], "Failed to extract embedded module script");
// Validate exact embedded script syntax using esbuild parser
await esbuild.transform(scriptMatch[1], { loader: "js", format: "esm", target: "es2022" });

const outPath = path.join(distDir, "dashboard.html");
fs.writeFileSync(outPath, finalHtml, "utf8");
console.log(
  `Built & verified ${outPath} (${(Buffer.byteLength(finalHtml, "utf8") / 1024).toFixed(1)} KB, 1 doctype, valid ESM)`
);
