// Builds the pages Netlify serves: the screens from static/, plus the Google sign-in helper bundled for the browser.
import { build } from "esbuild";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
cpSync("static", "dist", { recursive: true });
await build({ entryPoints: ["web/auth.js"], bundle: true, minify: true, format: "iife", outfile: "dist/auth.js" });
const page = readFileSync("dist/index.html", "utf8");
const hosted = page
  .replace('<script src="/app.js">', '<script src="/auth.js"></script>\n<script src="/app.js">')
  .replace('<span class="badge">Test build</span>', "")
  .replace("Amplify Time (test)", "Amplify Time");
if (!hosted.includes("/auth.js")) throw new Error("index.html no longer has the app.js script tag to hook sign-in onto");
writeFileSync("dist/index.html", hosted);
console.log("Built dist/");
