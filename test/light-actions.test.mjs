// A camera light's motion-activated light through device.action: `setAutoSpotlight(on, opts)` sends the whole
// setting (1422), which the device never reports back (mega-yfue/ha-eufy-sdk#220).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Device } from "@mega-yfue/eufy-sdk";

import { createDeviceView } from "../src/device-view.mjs";
import { createWsServer } from "../src/ws-server.mjs";
import { createState } from "../src/state.mjs";

const sn = "EXAMPLE-FLOODLIGHT-0001";

// The SDK offers the light capability on a product whose thing description lists the spotlight switch.
const things = {
  productCode: "T8425",
  version: "1",
  updateTime: 0,
  largeVersion: 0,
  largeVersionUpdateTime: 0,
  bundle: {},
  properties: {
    spotlight_switch: {
      identifier: "spotlight_switch",
      accessMode: "rw",
      type: "bool",
      members: [],
      readConditions: [],
      availableConditions: [],
    },
  },
  actions: {},
  events: {},
};

/** A real SDK floodlight camera bound to a sink that records the frames it sends. */
function floodlight() {
  const sent = [];
  const dev = Device.fromRecord(sn, { model: "T8425", params: { 1400: "0" }, things });
  dev.bindActions(
    { codec: "camera", model: "T8425", channel: 0, paramIds: new Set([1400]), things },
    { dispatch: async (cmd) => void sent.push(cmd) },
  );
  return { dev, sent };
}

function server(eufyDevice) {
  const state = createState();
  state.flags.ready = true;
  const ctx = {
    cfg: {},
    eufy: { getDevice: async () => eufyDevice, getDevices: async () => [{ sn }] },
    state,
    SCHEMA_VERSION: 1,
    DEBUG: false,
    dbg: () => {},
    authStatus: () => ({ state: "ok" }),
  };
  const http_ = http.createServer();
  Object.assign(ctx, createWsServer(ctx, http_));
  const call = async (action, args = []) => {
    const out = [];
    await ctx.handleMessage(
      { readyState: 1, OPEN: 1, send: (s) => out.push(JSON.parse(s)) },
      Buffer.from(JSON.stringify({ id: 1, cmd: "device.action", sn, action, args })),
    );
    return out[0];
  };
  return { call, close: () => http_.close() };
}

test("the summary lists setAutoSpotlight under `light`", async () => {
  const { dev } = floodlight();
  const view = createDeviceView({
    eufy: { getDevice: async () => dev, getDevices: async () => [{ sn }] },
    state: { streaming: new Set() },
  });
  const { actions } = await view.describeDevice(sn);
  assert.ok(actions.light?.includes("setAutoSpotlight"));
});

test("setAutoSpotlight sends the whole setting on 1422", async () => {
  const { dev, sent } = floodlight();
  const t = server(dev);
  try {
    const reply = await t.call("setAutoSpotlight", [true, { brightness: 80, time: 60 }]);
    assert.equal(reply.ok, true);
    assert.equal(sent.length, 1);
    const cmd = sent[0];
    assert.equal(cmd.cmd ?? cmd.param, 1422);
    assert.match(JSON.stringify(cmd), /"brightness":80/);
    assert.match(JSON.stringify(cmd), /"enable":1/);
    assert.match(JSON.stringify(cmd), /"time":60/);
  } finally {
    t.close();
  }
});
