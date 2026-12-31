import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLegacyPush } from "../src/legacy-push.mjs";

const LOGIN = "v2/passport/login_sec";
const REGISTER = "v1/apppush/register_push_token";
const NOW = 1_767_000_000_000;
const session = { code: 0, data: { auth_token: "t1", user_id: "u1", token_expires_at: NOW / 1000 + 3600 } };

/** A bridge data dir, and a fake eufy answering each path from `answers`. */
function setup(answers, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-push-"));
  const cfg = {
    email: "a@example.com",
    password: "secret-pw",
    country: "nl",
    legacyPush: true,
    pushSession: path.join(dir, "fcm.json"),
    legacyPushSession: path.join(dir, "legacy.json"),
    ...over,
  };
  fs.writeFileSync(cfg.pushSession, JSON.stringify({ creds: { fcmToken: "fcm-1" }, persistentIds: [] }));
  const calls = [];
  const lines = [];
  const fetch = async (url, init = {}) => {
    const at = url.replace(/^https:\/\/[^/]+\//, "");
    calls.push({ url, path: at, headers: init.headers, body: init.body && JSON.parse(init.body) });
    const answer = at.startsWith("domain/") ? { code: 0, data: { domain: "legacy.example.com" } } : answers[at];
    return { status: 200, json: async () => (typeof answer === "function" ? answer() : (answer ?? { code: 0 })) };
  };
  const start = (more = {}) =>
    createLegacyPush({ cfg: { ...cfg, ...more }, fetch, now: () => NOW, log: (l) => lines.push(l) });
  return { cfg, calls, lines, start, paths: () => calls.map((c) => c.path) };
}

test("does nothing unless it is switched on", async () => {
  const { calls, start } = setup({}, { legacyPush: false });
  await start().registerLegacyPush();
  assert.equal(calls.length, 0);
});

test("signs in, registers the bridge's own push token, and does so once per process", async () => {
  const { calls, lines, start, paths } = setup({ [LOGIN]: session });
  const legacy = start();
  await legacy.registerLegacyPush();
  await legacy.registerLegacyPush();
  assert.deepEqual(paths(), ["domain/NL", LOGIN, REGISTER]);
  assert.equal(calls[1].headers["x-auth-token"], undefined);
  assert.equal(calls[2].url, `https://legacy.example.com/${REGISTER}`);
  assert.equal(calls[2].body.token, "fcm-1");
  assert.equal(calls[2].headers["x-auth-token"], "t1");
  assert.match(lines.at(-1), /push token registered/);
});

test("a restart reuses the stored session", async () => {
  const { start, paths } = setup({ [LOGIN]: session });
  await start().registerLegacyPush();
  await start().registerLegacyPush();
  assert.deepEqual(paths(), ["domain/NL", LOGIN, REGISTER, REGISTER]);
});

test("asks for the 2FA code once, then signs in with it on the next start", async () => {
  let needsCode = true;
  const { calls, lines, start, paths } = setup({
    [LOGIN]: () => (needsCode ? { code: 26052, data: { auth_token: "pending" } } : session),
  });
  await start().registerLegacyPush();
  assert.match(lines.at(-1), /emailed a 2FA code/);
  await start().registerLegacyPush(); // no code set: no second sign-in
  assert.deepEqual(paths(), ["domain/NL", LOGIN, "v1/sms/send/verify_code"]);
  needsCode = false;
  await start({ legacyPushCode: "123456" }).registerLegacyPush();
  assert.deepEqual(paths().slice(3), [LOGIN, "v1/app/trust_device/add", REGISTER]);
  assert.equal(calls[3].body.verify_code, "123456");
  assert.equal(calls[3].headers["x-auth-token"], "pending");
});

test("a refused sign-in is reported once and never sends the same code twice", async () => {
  const { calls, lines, start } = setup({ [LOGIN]: { code: 26050, msg: "wrong code" } }, { legacyPushCode: "000000" });
  await start().registerLegacyPush();
  assert.match(lines.at(-1), /sign-in refused \(26050\): wrong code/);
  await start().registerLegacyPush();
  assert.deepEqual(
    calls.filter((c) => c.path === LOGIN).map((c) => c.body.verify_code),
    ["000000", undefined],
  );
});

test("logs and stores neither the password nor the email, and a failed request doesn't throw", async () => {
  const { cfg, lines, start } = setup({
    [LOGIN]: session,
    [REGISTER]: () => {
      throw new Error("offline");
    },
  });
  await start().registerLegacyPush();
  assert.match(lines.at(-1), /failed: offline/);
  assert.doesNotMatch(lines.join("\n") + fs.readFileSync(cfg.legacyPushSession, "utf8"), /secret-pw|example\.com:|a@/);
  assert.equal(fs.statSync(cfg.legacyPushSession).mode & 0o777, 0o600);
});
