// The siren's `trigger(seconds)`/`stop()` reach SDK 0.7.0, whose `trigger` takes alarm types and whose
// `stop` needs the types the trigger sounded, in the form that SDK takes; SDK 0.6.0 gets them unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createSirenActions, sirenAlarmTypes, soundType, LIVE_ALARM_SECS } from "../src/siren-action.mjs";
import { createWsServer } from "../src/ws-server.mjs";
import { createState } from "../src/state.mjs";

/** A `describe()` manifest whose siren `trigger` takes `arg`, as the SDK's manifest states it. */
const manifest = (codec, arg) => ({
  sn: "SN1",
  codec,
  capabilities: ["siren"],
  details: [
    {
      capability: "siren",
      accessor: "siren",
      actions: [
        { name: "trigger", form: "momentary", args: [arg] },
        { name: "stop", form: "momentary", args: [{ ...arg, optional: true }] },
      ],
    },
  ],
});
const SDK06_ARG = { name: "seconds", kind: "seconds", min: 1 };
const sdk07Arg = (values) => ({ values, name: "types", kind: "enum" });

/** A siren surface recording its calls. */
function surface(calls) {
  return {
    trigger: async (...a) => void calls.push(["trigger", ...a]),
    stop: async (...a) => void calls.push(["stop", ...a]),
    test: async (...a) => void calls.push(["test", ...a]),
  };
}

/** Timer functions that run nothing until `fire()`. */
function fakeTimers() {
  const timers = new Map();
  let next = 1;
  return {
    timers,
    schedule: (fn, ms) => {
      const id = next++;
      timers.set(id, { fn, ms });
      return id;
    },
    cancel: (id) => void timers.delete(id),
    fire: async () => {
      for (const [id, { fn }] of [...timers]) {
        timers.delete(id);
        fn();
      }
      await new Promise((r) => setImmediate(r));
    },
  };
}

test("sirenAlarmTypes: the types a 0.7.0 trigger lists; none where it takes seconds or is undescribed", () => {
  assert.deepEqual(sirenAlarmTypes(manifest("station", sdk07Arg(["0", "3"]))), [0, 3]);
  assert.equal(sirenAlarmTypes(manifest("station", SDK06_ARG)), undefined);
  assert.equal(sirenAlarmTypes({ sn: "SN1", capabilities: ["siren"] }), undefined);
  assert.equal(sirenAlarmTypes(undefined), undefined);
});

test("soundType: a HomeBase sounds 3; another device 0, else 2, else 3; light only has none", () => {
  assert.equal(soundType([0, 3], "station"), 3);
  assert.equal(soundType([0, 3], "camera"), 0);
  assert.equal(soundType([1, 2], "camera"), 2);
  assert.equal(soundType([1, 3], "camera"), 3);
  assert.equal(soundType([1], "camera"), undefined);
});

test("SDK 0.6.0: trigger(seconds) and stop() pass through unchanged, with no timed stop", async () => {
  const calls = [];
  const t = fakeTimers();
  const s = createSirenActions(t);
  await s.invoke("SN1", surface(calls), manifest("station", SDK06_ARG), "trigger", [10]);
  await s.invoke("SN1", surface(calls), manifest("station", SDK06_ARG), "stop", []);
  assert.deepEqual(calls, [["trigger", 10], ["stop"]]);
  assert.equal(t.timers.size, 0);
});

test("SDK 0.7.0: a HomeBase's trigger(30) sounds type 3 and leaves the end to the device", async () => {
  const calls = [];
  const t = fakeTimers();
  const s = createSirenActions(t);
  await s.invoke("SN1", surface(calls), manifest("station", sdk07Arg([0, 3])), "trigger", [LIVE_ALARM_SECS]);
  assert.deepEqual(calls, [["trigger", [3]]]);
  assert.equal(t.timers.size, 0);
});

test("SDK 0.7.0: a duration under the device's time-out is ended by stop(types) after it", async () => {
  const calls = [];
  const t = fakeTimers();
  const s = createSirenActions(t);
  await s.invoke("CAM1", surface(calls), manifest("camera", sdk07Arg([0, 1, 2])), "trigger", [5]);
  assert.deepEqual(calls, [["trigger", [0]]]);
  assert.deepEqual(
    [...t.timers.values()].map((x) => x.ms),
    [5000],
  );
  await t.fire();
  assert.deepEqual(calls, [
    ["trigger", [0]],
    ["stop", [0]],
  ]);
});

test("SDK 0.7.0: stop() with no args stops the sound type and cancels a pending timed stop", async () => {
  const calls = [];
  const t = fakeTimers();
  const s = createSirenActions(t);
  const m = manifest("camera", sdk07Arg([0, 3]));
  await s.invoke("CAM1", surface(calls), m, "trigger", [5]);
  await s.invoke("CAM1", surface(calls), m, "stop", []);
  assert.equal(t.timers.size, 0);
  assert.deepEqual(calls, [
    ["trigger", [0]],
    ["stop", [0]],
  ]);
});

test("SDK 0.7.0: a new trigger replaces the pending timed stop of the previous one", async () => {
  const calls = [];
  const t = fakeTimers();
  const s = createSirenActions(t);
  const m = manifest("camera", sdk07Arg([0]));
  await s.invoke("CAM1", surface(calls), m, "trigger", [5]);
  await s.invoke("CAM1", surface(calls), m, "trigger", [60]);
  assert.equal(t.timers.size, 0);
});

test("SDK 0.7.0: types given as an array, and explicit stop types, pass through", async () => {
  const calls = [];
  const s = createSirenActions(fakeTimers());
  const m = manifest("camera", sdk07Arg([0, 1, 2]));
  await s.invoke("CAM1", surface(calls), m, "trigger", [[1]]);
  await s.invoke("CAM1", surface(calls), m, "stop", [[1]]);
  assert.deepEqual(calls, [
    ["trigger", [1]],
    ["stop", [1]],
  ]);
});

test("SDK 0.7.0: a non-positive or fractional duration is refused before any dispatch", async () => {
  const calls = [];
  const s = createSirenActions(fakeTimers());
  const m = manifest("station", sdk07Arg([3]));
  for (const bad of [0, -5, 1.5])
    await assert.rejects(s.invoke("SN1", surface(calls), m, "trigger", [bad]), /positive safe whole-number/);
  assert.deepEqual(calls, []);
});

test("SDK 0.7.0: a device listing light only refuses a duration trigger", async () => {
  const calls = [];
  const s = createSirenActions(fakeTimers());
  await assert.rejects(
    s.invoke("CAM1", surface(calls), manifest("camera", sdk07Arg([1])), "trigger", [10]),
    /lists no sound alarm type/,
  );
  assert.deepEqual(calls, []);
});

test("a failed timed stop is logged, not thrown", async () => {
  const errors = [];
  const t = fakeTimers();
  const s = createSirenActions({ ...t, log: { error: (m) => errors.push(m) } });
  const siren = {
    trigger: async () => {},
    stop: async () => {
      throw new Error("offline");
    },
  };
  await s.invoke("CAM1", siren, manifest("camera", sdk07Arg([0])), "trigger", [3]);
  await t.fire();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /CAM1: stop after 3 s failed: offline/);
});

test("other siren actions pass through on SDK 0.7.0", async () => {
  const calls = [];
  const s = createSirenActions(fakeTimers());
  await s.invoke("SN1", surface(calls), manifest("station", sdk07Arg([0, 3])), "test", []);
  assert.deepEqual(calls, [["test"]]);
});

test("device.action: trigger(seconds) on a 0.7.0 HomeBase reaches the SDK as its alarm types", async () => {
  const calls = [];
  const dev = { describe: () => manifest("station", sdk07Arg([0, 3])), siren: () => surface(calls) };
  const state = createState();
  state.flags.ready = true;
  const ctx = {
    cfg: {},
    eufy: { getDevice: async () => dev, getDevices: async () => [{ sn: "HB1" }] },
    state,
    SCHEMA_VERSION: 1,
    DEBUG: false,
    dbg: () => {},
    authStatus: () => ({ state: "ok" }),
  };
  const server = http.createServer();
  Object.assign(ctx, createWsServer(ctx, server));
  const call = async (id, action, args) => {
    const sent = [];
    await ctx.handleMessage(
      { readyState: 1, OPEN: 1, send: (s) => sent.push(JSON.parse(s)) },
      Buffer.from(JSON.stringify({ id, cmd: "device.action", sn: "HB1", action, ...(args ? { args } : {}) })),
    );
    return sent[0];
  };
  try {
    assert.equal((await call(1, "trigger", [30])).ok, true);
    assert.equal((await call(2, "stop")).ok, true);
    assert.deepEqual(calls, [
      ["trigger", [3]],
      ["stop", [3]],
    ]);
  } finally {
    server.close();
  }
});
