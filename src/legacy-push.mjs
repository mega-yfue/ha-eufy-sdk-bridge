// Opt-in (EUFY_LEGACY_PUSH=1), for accounts where push connects but nothing arrives: sign in to eufy's older
// "security" service as well and register the bridge's push token there, as eufy-security-client does. The SDK
// signs in to the newer service only, as the eufy app does, so this lives in the bridge.
//
// One sign-in attempt per start at most, and a 2FA code is used once: eufy locks an account after repeated ones.
import { createCipheriv, createECDH, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";

const DOMAIN_URL = "https://extend.eufylife.com/domain/";
/** The key eufy's older service publishes for encrypting the password. */
const SERVER_KEY =
  "04c5c00c4f8d1197cc7c3167c52bf7acb054d722f0ef08dcd7e0883236e0d72a3868d9750cb47fa4619248f3d83f0f662671dadc6e2d31c2f41db0161651c7c076";
const NEEDS_CODE = 26052;
const NEEDS_CAPTCHA = [100032, 100033];
const EMAIL_CODE = 2;
const TIMEOUT_MS = 20_000;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** The password as the older service takes it: AES-256-CBC under the ECDH secret with its key. */
function encryptPassword(password, ecdh) {
  const key = ecdh.computeSecret(Buffer.from(SERVER_KEY, "hex"));
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  return cipher.update(password, "utf8", "base64") + cipher.final("base64");
}

export function createLegacyPush({ cfg, fetch = globalThis.fetch, now = Date.now, log = console.log }) {
  const say = (message) => log(`[legacy push] ${message}`);
  const account = createHash("sha256").update(`${cfg.email}:${cfg.country}`).digest("hex");
  let started = false;
  let state;

  const save = () => fs.writeFileSync(cfg.legacyPushSession, JSON.stringify(state), { mode: 0o600 });

  /** POST to the older service; answers `{code, msg, data}`, or a negative code for an HTTP error. */
  async function post(path, body) {
    const res = await fetch(`https://${state.domain}/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        app_version: "v4.6.0_1630",
        os_type: "android",
        os_version: "31",
        phone_model: "ONEPLUS A3003",
        model_type: "PHONE",
        country: cfg.country.toUpperCase(),
        language: "en",
        openudid: state.openudid,
        sn: state.serial,
        net_type: "wifi",
        timezone: "GMT+00:00",
        "cache-control": "no-cache",
        ...(state.token && { "x-auth-token": state.token }),
        ...(state.userId && { gtoken: createHash("md5").update(state.userId).digest("hex") }),
      },
      body: JSON.stringify({ ...body, transaction: String(now()) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) return { code: -res.status, msg: `HTTP ${res.status}` };
    return res.json();
  }

  /** Sign in, with the 2FA code when one is set. Answers whether there is a usable session. */
  async function signIn() {
    const code = cfg.legacyPushCode && cfg.legacyPushCode !== state.usedCode ? cfg.legacyPushCode : undefined;
    if (state.awaitingCode && !code) {
      say("still needs the 2FA code from eufy's email: set it as the legacy push code and restart");
      return false;
    }
    // The code belongs to the request that asked for it, whose token `post` still sends.
    if (code) state.usedCode = code;
    save();
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const {
      code: result,
      msg,
      data,
    } = await post("v2/passport/login_sec", {
      ab: cfg.country.toUpperCase(),
      client_secret_info: { public_key: ecdh.getPublicKey("hex") },
      enc: 0,
      email: cfg.email,
      password: encryptPassword(cfg.password, ecdh),
      time_zone: 0,
      ...(code && { verify_code: code }),
    });
    if (result === 0 && data?.auth_token) {
      Object.assign(state, {
        token: data.auth_token,
        userId: data.user_id,
        expiresAt: data.token_expires_at * 1000,
        awaitingCode: false,
      });
      save();
      say("signed in to eufy's older service");
      if (code) {
        const trusted = await post("v1/app/trust_device/add", { verify_code: code });
        if (trusted.code !== 0) say(`device not marked as trusted (${trusted.code}): ${trusted.msg}`);
      }
      return true;
    }
    if (result === NEEDS_CODE && data?.auth_token) {
      Object.assign(state, { token: data.auth_token, userId: undefined, expiresAt: undefined, awaitingCode: true });
      save();
      const sent = await post("v1/sms/send/verify_code", { message_type: EMAIL_CODE });
      if (sent.code === 0) say("eufy emailed a 2FA code: set it as the legacy push code and restart");
      else say(`eufy asks for a 2FA code but did not send one (${sent.code}): ${sent.msg}`);
      return false;
    }
    Object.assign(state, { token: undefined, awaitingCode: false });
    save();
    say(
      NEEDS_CAPTCHA.includes(result)
        ? "eufy asks for a captcha, which the bridge can't answer here: try again tomorrow"
        : `sign-in refused (${result}): ${msg}`,
    );
    return false;
  }

  async function run() {
    const token = readJson(cfg.pushSession)?.creds?.fcmToken;
    if (!token) return say("no push token stored yet, nothing to register");
    state = readJson(cfg.legacyPushSession);
    if (state?.account !== account)
      state = { account, openudid: randomBytes(8).toString("hex"), serial: randomBytes(6).toString("hex") };
    if (!state.domain) {
      const res = await fetch(DOMAIN_URL + cfg.country.toUpperCase(), { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const { code, data } = await res.json();
      if (code !== 0 || !data?.domain) return say(`eufy names no older service for ${cfg.country} (${code})`);
      state.domain = data.domain;
    }
    if (!(state.expiresAt > now()) && !(await signIn())) return;
    const { code, msg } = await post("v1/apppush/register_push_token", { is_notification_enable: true, token });
    if (code === 0) return say("push token registered with eufy's older service");
    // A session eufy no longer takes is dropped, so the next start signs in again.
    Object.assign(state, { token: undefined, expiresAt: undefined });
    save();
    say(`registration refused (${code}): ${msg}`);
  }

  /** Run once per process, on the first push connection: a reconnect keeps the same token. */
  async function registerLegacyPush() {
    if (!cfg.legacyPush || started) return;
    started = true;
    try {
      await run();
    } catch (e) {
      say(`failed: ${e?.message ?? e}`);
    }
  }

  return { registerLegacyPush };
}
