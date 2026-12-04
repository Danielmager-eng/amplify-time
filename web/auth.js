// Sign-in through Netlify Identity: Google, or a work email and password. app.js uses window.auth when it exists (on Netlify);
// the local builds have no auth.js and show a test picker instead.
import { getUser, handleAuthCallback, login, logout, oauthLogin, refreshSession, requestPasswordRecovery, signup, updateUser } from "@netlify/identity";

window.auth = {
  // Finishes a sign-in that has just come back from Google. Returns what went wrong, if anything, in plain words.
  async ready() {
    const back = new URLSearchParams(location.hash.slice(1));
    const refused = back.get("error_description") || back.get("error");
    try {
      const done = await handleAuthCallback();
      // Arrived from a "forgot password" email: signed in, and app.js asks for the new password next.
      if (done?.type === "recovery") window.auth.newPassword = true;
    } catch (e) { return `the sign-in could not be finished (${e?.message ?? e})`; }
    if (refused) return refused;
    try { return (await getUser()) ? "" : "this browser has no sign-in"; } catch (e) { return String(e?.message ?? e); }
  },
  login: () => oauthLogin("google"),
  // Email and password, as a second way in. Each throws with Netlify's own message when it is refused.
  password: (email, word) => login(email, word),
  // Makes the account and sends a confirmation email; true when the account can be used straight away.
  create: async (email, word) => !!(await signup(email, word)).confirmedAt,
  forgot: email => requestPasswordRecovery(email),
  setPassword: word => updateUser({ password: word }),
  logout: () => logout().catch(() => {}),
  // True when a fresh sign-in token was fetched, so the request that failed is worth one more try.
  refresh: async () => { try { return !!(await refreshSession()); } catch { return false; } },
};
