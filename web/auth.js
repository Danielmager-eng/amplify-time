// Google sign-in through Netlify Identity. app.js uses window.auth when it exists (on Netlify);
// the local builds have no auth.js and show a test picker instead.
import { getUser, handleAuthCallback, logout, oauthLogin, refreshSession } from "@netlify/identity";

window.auth = {
  // Finishes a sign-in that has just come back from Google. Returns what went wrong, if anything, in plain words.
  async ready() {
    const back = new URLSearchParams(location.hash.slice(1));
    const refused = back.get("error_description") || back.get("error");
    try { await handleAuthCallback(); } catch (e) { return `the sign-in could not be finished (${e?.message ?? e})`; }
    if (refused) return refused;
    try { return (await getUser()) ? "" : "this browser has no sign-in"; } catch (e) { return String(e?.message ?? e); }
  },
  login: () => oauthLogin("google"),
  logout: () => logout().catch(() => {}),
  // True when a fresh sign-in token was fetched, so the request that failed is worth one more try.
  refresh: async () => { try { return !!(await refreshSession()); } catch { return false; } },
};
