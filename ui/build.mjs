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
assert.ok(!/<form\b/i.test(template), "Forbidden <form> tag found in template.html");
assert.ok(!/<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(template), "External CDN asset forbidden");

const safeJs = jsCode.replace(/<\/script/gi, "<\\/script");
// Callback replacer avoids $& / $$ corruption inside minified JS.
const finalHtml = template.replace(PLACEHOLDER, () => `<script type="module">\n${safeJs}\n</script>`);

const doctypes = finalHtml.match(/<!doctype html>/gi) || [];
assert.equal(doctypes.length, 1, `Expected 1 <!doctype html>, found ${doctypes.length}`);
assert.ok(!finalHtml.includes(PLACEHOLDER), "Unresolved placeholder left in output HTML");
assert.ok(!/<form\b/i.test(finalHtml), "Forbidden <form> tag found in output HTML");

const scriptMatch = finalHtml.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
assert.ok(scriptMatch?.[1], "Failed to extract embedded module script");
await esbuild.transform(scriptMatch[1], { loader: "js", format: "esm", target: "es2022" });

const bytes = Buffer.byteLength(finalHtml, "utf8");
assert.ok(bytes < 10 * 1024 * 1024, `Output HTML exceeds 10 MiB limit (${bytes} bytes)`);
const outPath = path.join(distDir, "dashboard.html");
fs.writeFileSync(outPath, finalHtml, "utf8");
console.log(`Built & verified ${outPath} (${(bytes / 1024).toFixed(1)} KB, 1 doctype, 0 <form>, valid ESM)`);
