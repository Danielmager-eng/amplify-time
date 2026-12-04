// Every /api request on Netlify comes through here. Who is calling comes from Netlify Identity (Google sign-in);
// what they may do is decided in src/core.mts against the people on the Team screen.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import { getUser } from "@netlify/identity";
import pg from "pg";
import { handleRequest } from "../../src/core.mts";

let pool: pg.Pool | undefined;

export default async (req: Request) => {
  // Kept small: several function instances may run at once, each with its own connections.
  pool ??= new pg.Pool({ connectionString: getConnectionString(), max: 3, idleTimeoutMillis: 20_000 });
  let email: string | null = null;
  try {
    const user = await getUser();
    // Only a Google sign-in counts, so nobody can claim a teammate's address with a made-up password account.
    if (user?.provider === "google" && user.email) email = user.email;
  } catch {
    email = null;
  }
  return handleRequest(pool, req, email);
};

export const config: Config = { path: "/api/*" };
