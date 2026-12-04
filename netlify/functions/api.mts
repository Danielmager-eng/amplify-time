// Every /api request on Netlify comes through here. Who is calling comes from Netlify Identity (Google sign-in);
// what they may do is decided in src/core.mts against the people on the Team screen.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import pg from "pg";
import { handleRequest } from "../../src/core.mts";

let pool: pg.Pool | undefined;

// Asks Netlify Identity who the sign-in cookie belongs to. Identity checks the token itself, so a forged one fails.
// Returns the email, or a short reason (shown on the sign-in screen) when the caller is not signed in with Google.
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
    // Only a Google sign-in counts, so nobody can claim a teammate's address with a made-up password account.
    if (user?.app_metadata?.provider !== "google") return { email: null, why: "not a Google sign-in" };
    if (!user.email) return { email: null, why: "the Google account has no email" };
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
