// A cloud session lost in the background: the SDK reports it on `sessionExpired`, never on `error`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { LoginStatus } from "@mega-yfue/eufy-sdk";
import { createAuth } from "../src/auth.mjs";
import { createState } from "../src/state.mjs";

function setup() {
  const eufy = new EventEmitter();
  const calls = [];
  eufy.disconnect = async () => void calls.push("disconnect");
  eufy.login = async () => {
    calls.push("login");
    return { status: LoginStatus.Ok };
  };
  eufy.forgetDevices = () => {};
  eufy.setPollInterval = () => {};
  const state = createState();
  state.flags.ready = true;
  const broadcasts = [];
  const ctx = { eufy, state, broadcast: (m) => void broadcasts.push(m), completeBoot: async () => {} };
  Object.assign(ctx, createAuth(ctx));
  ctx.listenForSessionExpiry();
  return { eufy, state, calls, broadcasts };
}

const settled = (state) =>
  new Promise((resolve) => {
    const tick = () => (state.flags.recovering ? setTimeout(tick, 5) : resolve());
    setTimeout(tick, 5);
  });

test("a background sessionExpired re-logs in and clears the reauth state", async () => {
  const { eufy, state, calls, broadcasts } = setup();
  eufy.emit("sessionExpired", Object.assign(new Error("kicked"), { name: "SessionExpiredError", retryAfterMs: 0 }));
  assert.equal(state.flags.sessionLost, true, "reauth is surfaced at once");
  assert.equal(broadcasts[0].state, "reauth");
  await settled(state);
  assert.deepEqual(calls, ["disconnect", "login"]);
  assert.equal(state.flags.sessionLost, false);
  assert.equal(broadcasts.at(-1).state, "ok");
});

test("the re-login waits out the SDK's retryAfterMs", async () => {
  const { eufy, state, calls } = setup();
  const started = Date.now();
  eufy.emit("sessionExpired", Object.assign(new Error("kicked"), { retryAfterMs: 60 }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, [], "no login inside the hold-off");
  await settled(state);
  assert.deepEqual(calls, ["disconnect", "login"]);
  assert.ok(Date.now() - started >= 60);
});

test("a second expiry during recovery starts no second login", async () => {
  const { eufy, state, calls } = setup();
  eufy.emit("sessionExpired", Object.assign(new Error("kicked"), { retryAfterMs: 30 }));
  eufy.emit("sessionExpired", Object.assign(new Error("kicked"), { retryAfterMs: 30 }));
  await settled(state);
  assert.deepEqual(calls, ["disconnect", "login"]);
});
