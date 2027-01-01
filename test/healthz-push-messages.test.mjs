// /healthz counts the push data messages that reached the bridge, so a connected but silent push channel
// (`pushConnected: true`, `pushMessages: 0`) can be told from messages that arrive but decode to no event.
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createHttpHandler } from "../src/http-routes.mjs";
import { notePushMessage } from "../src/push-trace.mjs";

async function healthz(state) {
  const handler = createHttpHandler({
    ...loadConfig({ EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw" }),
    state,
    bridgeId: "id",
    authStatus: () => ({ state: "ok" }),
  });
  return new Promise((resolve) => {
    const res = { writeHead() {}, setHeader() {}, end: (b) => resolve(JSON.parse(b)) };
    handler({ url: "/healthz", headers: { host: "x" }, method: "GET" }, res);
  });
}

test("before any push message: 0 and no age", async () => {
  const body = await healthz(createState());
  assert.equal(body.pushMessages, 0);
  assert.equal(body.lastPushAgoSec, null);
});

test("each push message is counted, with the age of the last one", async () => {
  const state = createState();
  notePushMessage(state.flags, Date.now() - 65_000);
  notePushMessage(state.flags, Date.now() - 5_000);
  const body = await healthz(state);
  assert.equal(body.pushMessages, 2);
  assert.ok(body.lastPushAgoSec >= 5 && body.lastPushAgoSec <= 6);
});

test("counting works on flags that start without the fields", () => {
  const flags = {};
  notePushMessage(flags, 1);
  assert.deepEqual(flags, { pushMessages: 1, lastPushAt: 1 });
});
