// Every /api request on Netlify comes through here. Who is calling comes from Netlify Identity (Google sign-in);
// what they may do is decided in src/core.mts against the people on the Team screen.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import pg from "pg";
import { handleRequest } from "../../src/core.mts";

let pool: pg.Pool | undefined;

// True when Netlify Identity makes people prove they own an email address before a password account works.
// Asked at most once every few minutes; any doubt counts as "no".
let proof = { ok: false, at: 0 };
async function emailsAreProven(req: Request): Promise<boolean> {
  if (Date.now() - proof.at < 300_000) return proof.ok;
  let ok = false;
  try {
    const res = await fetch(new URL("/.netlify/identity/settings", req.url), { signal: AbortSignal.timeout(8000) });
    ok = res.ok && (await res.json()).autoconfirm === false;
  } catch { /* stays false */ }
  proof = { ok, at: Date.now() };
  return ok;
}

// Asks Netlify Identity who the sign-in cookie belongs to. Identity checks the token itself, so a forged one fails.
// Returns the email, or a short reason (shown on the sign-in screen) when the sign-in does not count.
async function whoIs(req: Request): Promise<{ email: string | null; why: string }> {
  const found = /(?:^|;\s*)nf_jwt=([^;]+)/.exec(req.headers.get("cookie") ?? "");
  if (!found) return { email: null, why: "no sign-in cookie reached the server" };
  try {
    const res = await fetch(new URL("/.netlify/identity/user", req.url), {
      headers: { Authorization: `Bearer ${decodeURIComponent(found[1])}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { email: null, why: `Netlify Identity refused the sign-in (${res.status})` };
    const user = await res.json();
    if (!user?.email) return { email: null, why: "the account has no email" };
    // The point is that nobody can claim a teammate's address. Google proves the address; Identity labels some Google
    // sign-ins "email", so those count too, but only while Identity itself insists on a confirmed address.
    if (user.app_metadata?.provider === "google") return { email: user.email, why: "" };
    if (!user.confirmed_at) return { email: null, why: "this email address has not been confirmed" };
    if (!(await emailsAreProven(req))) return { email: null, why: "Netlify Identity is set to skip email confirmation, so only Google sign-ins count" };
    return { email: user.email, why: "" };
  } catch {
    return { email: null, why: "could not reach Netlify Identity" };
  }
}

export default async (req: Request) => {
  // Kept small: several function instances may run at once, each with its own connections.
  pool ??= new pg.Pool({ connectionString: getConnectionString(), max: 3, idleTimeoutMillis: 20_000 });
  const { email, why } = await whoIs(req);
  const res = await handleRequest(pool, req, email);
  if (res.status === 401 && why) res.headers.set("X-Sign-In", why);
  return res;
};

export const config: Config = { path: "/api/*" };
