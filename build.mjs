// Builds the pages Netlify serves: the screens from static/, plus the Google sign-in helper bundled for the browser.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

// A typo in the screens would break every page, so stop the build (and the deploy) instead.
execFileSync(process.execPath, ["--check", "static/app.js"], { stdio: "inherit" });
rmSync("dist", { recursive: true, force: true });
cpSync("static", "dist", { recursive: true });
await build({ entryPoints: ["web/auth.js"], bundle: true, minify: true, format: "iife", outfile: "dist/auth.js" });
const page = readFileSync("dist/index.html", "utf8");
// A version on each file name, so a browser never keeps showing an old screen after a deploy.
const v = file => createHash("sha256").update(readFileSync(`dist/${file}`)).digest("hex").slice(0, 10);
const hosted = page
  .replace('href="/style.css"', `href="/style.css?v=${v("style.css")}"`)
  .replace('<script src="/app.js">', `<script src="/auth.js?v=${v("auth.js")}"></script>\n<script src="/app.js?v=${v("app.js")}">`)
  .replace('<span class="badge">Test build</span>', "")
  .replace("Amplify Time (test)", "Amplify Time");
if (!hosted.includes("/auth.js")) throw new Error("index.html no longer has the app.js script tag to hook sign-in onto");
writeFileSync("dist/index.html", hosted);
console.log("Built dist/");
