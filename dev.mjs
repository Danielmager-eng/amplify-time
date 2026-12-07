// Local test server for the Netlify build: node dev.mjs, then open http://localhost:8766
// Uses a throwaway local database and a TEST sign-in picker with no password, so it only listens on this computer.
// None of this file is deployed.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { NetlifyDB } from "@netlify/database-dev";
import pg from "pg";
import { handleRequest } from "./src/core.mts";

process.chdir(import.meta.dirname);
const database = new NetlifyDB({ directory: ".devdata", logger: () => {} });
const pool = new pg.Pool({ connectionString: await database.start(), max: 3 });
await database.applyMigrations("netlify/database/migrations");
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css" };

createServer(async (req, res) => {
  const send = (status, body, headers = {}) => { res.writeHead(status, headers); res.end(body); };
  try {
    const url = new URL(req.url, "http://localhost:8766");
    if (!["localhost", "127.0.0.1"].includes((req.headers.host || "").split(":")[0])) return send(403, "Local access only.");
    if (req.method === "GET" && ["/", "/app.js", "/style.css"].includes(url.pathname)) {
      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      return send(200, readFileSync(`static/${name}`), { "Content-Type": `${TYPES[name.split(".").pop()]}; charset=utf-8`, "Cache-Control": "no-store" });
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const sent = req.method !== "GET" && req.headers["x-app"] === "1";
    if (url.pathname === "/api/test-users" && req.method === "GET") {
      const { rows } = await pool.query("select id,name,role from users where active=1 order by name");
      return send(200, JSON.stringify(rows), { "Content-Type": "application/json" });
    }
    if (url.pathname === "/api/login" && sent) {
      const id = Number(JSON.parse(raw.toString() || "{}").user_id) || 0;
      return send(200, "{}", { "Content-Type": "application/json", "Set-Cookie": `dev=${id}; HttpOnly; SameSite=Strict; Path=/` });
    }
    if (url.pathname === "/api/logout" && sent) {
      return send(200, "{}", { "Content-Type": "application/json", "Set-Cookie": "dev=; Max-Age=0; Path=/" });
    }
    const id = Number(/(?:^|;\s*)dev=(\d+)/.exec(req.headers.cookie || "")?.[1]) || 0;
    const email = (await pool.query("select email from users where id=$1", [id])).rows[0]?.email ?? null;
    const out = await handleRequest(pool, new Request(url, { method: req.method, headers: req.headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : raw }), email);
    send(out.status, Buffer.from(await out.arrayBuffer()), Object.fromEntries(out.headers));
  } catch (e) {
    console.error(e);
    send(500, "Server error");
  }
}).listen(8766, "127.0.0.1", () => console.log("Amplify Time (Netlify build, local test) on http://localhost:8766"));
