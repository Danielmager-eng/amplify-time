// Google sign-in through Netlify Identity. app.js uses window.auth when it exists (on Netlify);
// the local builds have no auth.js and show a test picker instead.
import { getUser, handleAuthCallback, logout, oauthLogin, refreshSession } from "@netlify/identity";

window.auth = {
  // Finishes a sign-in that has just come back from Google, then says who is signed in (or null).
  async ready() {
    try { await handleAuthCallback(); } catch (e) { console.warn(e); }
    try { return await getUser(); } catch { return null; }
  },
  login: () => oauthLogin("google"),
  logout: () => logout().catch(() => {}),
  // True when a fresh sign-in token was fetched, so the request that failed is worth one more try.
  refresh: async () => { try { return !!(await refreshSession()); } catch { return false; } },
};
