// Auth + session lifecycle, driven over the WS. If eufy demands 2FA/captcha the bridge does NOT exit —
// it surfaces the need and lets the frontend answer. A cloud token kicked/expired AFTER boot is treated
// as a first-class state (`reauth`) so HA stops trusting stale poll data, and re-login is attempted in
// place. Reads cross-module functions (broadcast, completeBoot) off `ctx` at call time.
import { setTimeout as sleep } from "node:timers/promises";
import { LoginStatus } from "@mega-yfue/eufy-sdk";

export function createAuth(ctx) {
  const { eufy } = ctx;
  const { flags } = ctx.state;

  /** The step the last login is waiting on the user for (captcha or 2FA), or `undefined` when none. */
  function loginStep() {
    const last = flags.lastLogin;
    if (last?.status === LoginStatus.Captcha) return { state: "require_captcha", image: last.image, retry: last.retry };
    if (last?.status === LoginStatus.TwoFactor) return { state: "require_2fa", method: last.method };
    return undefined;
  }

  /** The normalized auth state a frontend reads — one shape for auth.status, the `auth` event and /healthz. */
  function authStatus() {
    // A post-boot session loss outranks `ready`: surface the re-auth need so HA stops trusting stale state.
    if (flags.sessionLost) return loginStep() ?? { state: "reauth" }; // reauth: re-login in progress or just failed
    if (flags.ready) return { state: "ok" };
    return loginStep() ?? { state: "pending" };
  }

  /** True while a lost session waits for the user to answer a captcha or 2FA step. */
  const signInPending = () => flags.sessionLost && loginStep() !== undefined;

  /** Apply a LoginResult: complete the boot on success, and always tell every client the new auth state. */
  async function applyLogin(result) {
    flags.lastLogin = result;
    if (result.status === LoginStatus.Ok) {
      eufy.forgetDevices?.(); // a fresh session rebinds command sinks: rebuild devices on next use
      await ctx.completeBoot(); // no-op once `ready` (first boot only), so re-auth never re-wires listeners
      if (flags.sessionLost) {
        // Recovered from a post-boot expiry: clear the flag and re-arm the poll under the fresh epoch.
        flags.sessionLost = false;
        eufy.setPollInterval(eufy.pollIntervalMs);
        flags.pushSince = Date.now();
      }
    }
    ctx.broadcast({ event: "auth", ...authStatus() });
  }

  /**
   * Guarded entry: kick off a single re-auth after a post-boot session loss. `err` is the SDK's
   * SessionExpiredError, when there is one.
   */
  function maybeRecoverSession(err) {
    if (flags.ready && !flags.sessionLost && !flags.recovering) void onSessionExpired(err);
  }

  /**
   * A stream client found no usable session in the shared file, and its own login ended on a captcha or 2FA step
   * (`login`). The whole account is signed out then, not one camera, so treat it as a lost session: that surfaces the
   * step and has the control client, the one `auth.submit` answers, log in. The control client can still hold the
   * old session in memory, where `login()` would only restore it, so it forgets that first.
   */
  function onStreamSignInNeeded(login) {
    if (!flags.ready || flags.recovering || signInPending()) return;
    flags.lastLogin = login; // the state shown until the control client's own login answers
    eufy.clearSession();
    void onSessionExpired();
  }

  /**
   * Re-authenticate when the SDK reports the session expired in the background. The SDK emits that error on
   * `sessionExpired` only, never on `error`.
   */
  function listenForSessionExpiry() {
    eufy.on("sessionExpired", (err) => maybeRecoverSession(err));
  }

  /**
   * The cloud token was kicked/invalidated after boot. Surface the loss to HA at once (so it stops
   * trusting stale poll data), then try to re-login in place. A fresh login usually needs 2FA — that is
   * broadcast as `require_2fa`, so HA can drive the re-auth immediately.
   */
  async function onSessionExpired(err) {
    flags.sessionLost = true;
    flags.recovering = true; // also blocks push recovery from racing this
    ctx.broadcast({ event: "auth", ...authStatus() });
    // A login before the SDK's hold-off ends extends it, so wait it out first.
    const wait = Math.max(0, Number(err?.retryAfterMs) || 0);
    console.error(
      `[bridge] cloud session expired (kicked/invalid) — re-authenticating${wait ? ` in ${Math.ceil(wait / 1000)} s` : ""}`,
    );
    if (err?.contended)
      console.error(
        "[bridge] the session was replaced again soon after a re-login: is another client signed in on this account?",
      );
    try {
      if (wait) await sleep(wait);
      await eufy.disconnect().catch(() => {});
      await applyLogin(await eufy.login()); // Ok → clears sessionLost + re-arms; else → surfaces require_2fa
      if (flags.sessionLost)
        console.error(`[bridge] re-login needs user action (${flags.lastLogin?.status}) — drive auth.submit`);
      else console.log("[bridge] cloud session re-established after expiry");
    } catch (err) {
      ctx.broadcast({ event: "auth", ...authStatus() });
      console.error(`[bridge] session recovery failed: ${err?.message ?? err}`);
    } finally {
      flags.recovering = false;
    }
  }

  return {
    authStatus,
    signInPending,
    applyLogin,
    maybeRecoverSession,
    onStreamSignInNeeded,
    onSessionExpired,
    listenForSessionExpiry,
  };
}
