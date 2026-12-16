// A failed captcha or 2FA step was only reported to the client, which could reduce it to "not accepted" or
// "unknown error", so the bridge log could not tell a wrong answer from an expired captcha or a cooldown (#267).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loggedAuthStep } from "../src/ws-server.mjs";

function recorder() {
  const lines = [];
  return { lines, log: { log: (l) => lines.push(l), error: (l) => lines.push(`ERR ${l}`) } };
}

test("a wrong captcha answer is logged as not accepted, without the answer", async () => {
  const { lines, log } = recorder();
  const r = await loggedAuthStep(
    "captcha answer",
    async () => ({ status: "captcha", image: "data:", retry: true }),
    log,
  );
  assert.equal(r.status, "captcha");
  assert.deepEqual(lines, [
    "[bridge] login: captcha answer not accepted by eufy, a new captcha was issued (wrong or expired answer)",
  ]);
});

test("an accepted captcha that leads to 2FA says so", async () => {
  const { lines, log } = recorder();
  await loggedAuthStep("captcha answer", async () => ({ status: "2fa", method: "email" }), log);
  assert.deepEqual(lines, ["[bridge] login: captcha answer accepted, eufy sent a verification code by email"]);
});

test("a refusal is logged with eufy's reason and wait, then rethrown to the client", async () => {
  const { lines, log } = recorder();
  const err = Object.assign(new Error("login too frequent"), { code: 100035, retryAfterMs: 1_800_000 });
  await assert.rejects(
    loggedAuthStep("captcha answer", async () => Promise.reject(err), log),
    (e) => e === err,
  );
  assert.deepEqual(lines, [
    "ERR [bridge] login: captcha answer refused by eufy (code 100035): login too frequent; eufy asks to wait 1800 s",
  ]);
});

test("a completed login is logged", async () => {
  const { lines, log } = recorder();
  await loggedAuthStep("verification code", async () => ({ status: "ok", session: {} }), log);
  assert.deepEqual(lines, ["[bridge] login: verification code accepted, logged in"]);
});
