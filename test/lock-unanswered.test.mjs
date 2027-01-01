// A lock command the lock never answered fails instead of reading as done: the SDK resolves lock/unlock once sent
// and reports the missing answer as a `commandAck` with `acked: false` (mega-yfue/ha-eufy-sdk-bridge#165).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";

import { createWsServer } from "../src/ws-server.mjs";
import { createState } from "../src/state.mjs";
import { watchUnansweredActuation } from "../src/command-ack.mjs";

const sn = "EXAMPLE-LOCK-0001";

/** A stub lock whose lock() reports `acked` the way the SDK's MQTT router does, before it resolves. */
function harness(acked, kind = "ff09-actuate") {
  const eufy = new EventEmitter();
  const lock = {
    lock: async () => {
      eufy.emit("commandAck", { sn, kind, acked });
    },
  };
  const dev = { lock: () => lock };
  Object.assign(eufy, { getDevice: async () => dev, getDevices: async () => [{ sn }] });
  const state = createState();
  state.flags.ready = true;
  const ctx = {
    cfg: {},
    eufy,
    state,
    SCHEMA_VERSION: 1,
    DEBUG: false,
    dbg: () => {},
    authStatus: () => ({ state: "ok" }),
  };
  const server = http.createServer();
  Object.assign(ctx, createWsServer(ctx, server));
  const call = async (action) => {
    const out = [];
    await ctx
      .handleMessage(
        { readyState: 1, OPEN: 1, send: (s) => out.push(JSON.parse(s)) },
        Buffer.from(JSON.stringify({ id: 1, cmd: "device.action", sn, action, args: [] })),
      )
      .catch(() => {});
    return out[0];
  };
  return { call, eufy, close: () => server.close() };
}

test("an answered lock command replies ok", async () => {
  const t = harness(true);
  try {
    const reply = await t.call("lock");
    assert.equal(reply.ok, true);
  } finally {
    t.close();
  }
});

test("an unanswered lock command replies with an error naming the lock", async () => {
  const t = harness(false);
  try {
    const reply = await t.call("lock");
    assert.equal(reply.ok, false);
    assert.match(reply.error, /did not answer the command/);
    assert.equal(t.eufy.listenerCount("commandAck"), 0);
  } finally {
    t.close();
  }
});

test("only an actuation for this device counts", () => {
  const eufy = new EventEmitter();
  const w = watchUnansweredActuation(eufy, sn);
  eufy.emit("commandAck", { sn: "OTHER", kind: "ff09-actuate", acked: false });
  eufy.emit("commandAck", { sn, kind: "mqtt-json", acked: false });
  assert.equal(w.stop(), undefined);
  const w2 = watchUnansweredActuation(eufy, sn);
  eufy.emit("commandAck", { sn, kind: "ff09-actuate", acked: false });
  assert.deepEqual(w2.stop(), { sn, kind: "ff09-actuate", acked: false });
});
