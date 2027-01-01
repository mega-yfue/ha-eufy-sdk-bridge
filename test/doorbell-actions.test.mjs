// A doorbell's quick responses through device.action: `quickResponses` lists the responses stored on the
// doorbell, `playQuickResponse(voiceId)` plays one at the visitor (mega-yfue/ha-eufy-sdk-addon#66).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Device } from "@mega-yfue/eufy-sdk";

import { createDeviceView } from "../src/device-view.mjs";
import { createWsServer } from "../src/ws-server.mjs";
import { createState } from "../src/state.mjs";

const sn = "EXAMPLE-DOORBELL-0001";
const station = "T8010P0000000000"; // a HomeBase serial: the SDK reads the topology off its prefix

// The SDK takes a product for a doorbell when its thing description lists the ring notification switch.
const things = {
  productCode: "T8213",
  version: "1",
  updateTime: 0,
  largeVersion: 0,
  largeVersionUpdateTime: 0,
  bundle: {},
  properties: {
    notification_ring_onoff: {
      identifier: "notification_ring_onoff",
      accessMode: "rw",
      type: "bool",
      members: [],
      readConditions: [],
      availableConditions: [],
    },
  },
  // Names the doorbell as one that keeps its responses itself, read over P2P.
  actions: { play_quickresponse_p2p: { identifier: "play_quickresponse_p2p", inputData: [], outputData: [] } },
  events: {},
};

// The station's reply to the list query (6237), as the SDK parses it.
const voiceList = [
  { voice_id: 1, voice_name: "Please leave it at the door", voice_path: "/system/snd//QuickReply_1.snd" },
  { voice_id: 101, voice_name: "Back in five", voice_path: "/user/quick_respone_diy//QuickReply_5.aac" },
];

/** A real SDK doorbell, bound to a media provider that answers the list query and a sink that records frames. */
function doorbell(model = "T8213") {
  const sent = [];
  const queries = [];
  const dev = Device.fromRecord(sn, { model, params: {}, parentSn: station, things });
  dev.bindActions(
    {
      codec: "camera",
      model,
      channel: 0,
      paramIds: new Set(),
      things,
      homeBaseAttached: true,
      stationSerial: station,
    },
    { dispatch: async (cmd) => void sent.push(cmd) },
    {
      live: async () => ({ stop() {} }),
      p2pQuery: async (subCmd) => {
        queries.push(subCmd);
        return { voice_list: voiceList };
      },
    },
  );
  return { dev, sent, queries };
}

function server(eufyDevice, liveDevice) {
  const state = createState();
  state.flags.ready = true;
  if (liveDevice) state.activeStreams.set(sn, { lease: Promise.resolve({ getDevice: async () => liveDevice }) });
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
    const sent = [];
    await ctx.handleMessage(
      { readyState: 1, OPEN: 1, send: (s) => sent.push(JSON.parse(s)) },
      Buffer.from(JSON.stringify({ id: 1, cmd: "device.action", sn, action, args })),
    );
    return sent[0];
  };
  return { call, close: () => http_.close() };
}

test("the summary lists a doorbell's quick-response actions under `doorbell`", async () => {
  const { dev } = doorbell();
  const view = createDeviceView({
    eufy: { getDevice: async () => dev, getDevices: async () => [{ sn }] },
    state: { streaming: new Set() },
  });
  const { actions } = await view.describeDevice(sn);
  assert.ok(actions.doorbell.includes("quickResponses"));
  assert.ok(actions.doorbell.includes("playQuickResponse"));
});

test("a model the SDK does not offer playback on lists the query but not the play", async () => {
  const { dev } = doorbell("T8223");
  const view = createDeviceView({
    eufy: { getDevice: async () => dev, getDevices: async () => [{ sn }] },
    state: { streaming: new Set() },
  });
  const { actions } = await view.describeDevice(sn);
  assert.ok(actions.doorbell.includes("quickResponses"));
  assert.equal(actions.doorbell.includes("playQuickResponse"), false);
});

test("quickResponses answers the doorbell's list, parsed by the SDK", async () => {
  const { dev, queries } = doorbell();
  const t = server(dev);
  try {
    const reply = await t.call("quickResponses");
    assert.equal(reply.ok, true);
    assert.deepEqual(queries, [6237]);
    assert.deepEqual(reply.result, [
      { voiceId: 1, name: "Please leave it at the door", path: "/system/snd//QuickReply_1.snd", custom: false },
      { voiceId: 101, name: "Back in five", path: "/user/quick_respone_diy//QuickReply_5.aac", custom: true },
    ]);
  } finally {
    t.close();
  }
});

test("playQuickResponse sends the voice id on 1706", async () => {
  const { dev, sent } = doorbell();
  const t = server(dev);
  try {
    // `{ engage: false }` skips the SDK's 2.5 s + 1.5 s live-stream wait, which this test does not exercise.
    const reply = await t.call("playQuickResponse", [101, { engage: false }]);
    assert.equal(reply.ok, true);
    assert.deepEqual(
      sent.map(({ kind, param, value }) => ({ kind, param, value })),
      [{ kind: "set-param", param: 1706, value: 101 }],
    );
  } finally {
    t.close();
  }
});

/** A stub device whose doorbell() records which session each call went through. */
function recording(session, calls) {
  const surface = {
    quickResponses: async () => (calls.push(`${session}:quickResponses`), []),
    playQuickResponse: async (id) => void calls.push(`${session}:playQuickResponse(${id})`),
  };
  return { doorbell: () => surface };
}

test("a doorbell action for a streaming doorbell goes through the live stream's session", async () => {
  const calls = [];
  const t = server(recording("control", calls), recording("live", calls));
  try {
    assert.equal((await t.call("playQuickResponse", [2])).ok, true);
    assert.equal((await t.call("quickResponses")).ok, true);
    assert.deepEqual(calls, ["live:playQuickResponse(2)", "live:quickResponses"]);
  } finally {
    t.close();
  }
});

test("without a live stream the control client takes the doorbell action", async () => {
  const calls = [];
  const t = server(recording("control", calls));
  try {
    assert.equal((await t.call("playQuickResponse", [2])).ok, true);
    assert.deepEqual(calls, ["control:playQuickResponse(2)"]);
  } finally {
    t.close();
  }
});

test("a failed play surfaces as an error reply", async () => {
  const surface = {
    playQuickResponse: async () => {
      throw new Error("could not engage a live stream");
    },
  };
  const t = server({ doorbell: () => surface });
  try {
    const reply = await t.call("playQuickResponse", [1]);
    assert.equal(reply.ok, false);
    assert.match(reply.error, /could not engage/);
  } finally {
    t.close();
  }
});
