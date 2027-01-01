import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createActivity } from "../src/activity.mjs";
import { createAvailability } from "../src/availability.mjs";
import { createBoot } from "../src/boot.mjs";
import { DETECTION_EVENTS, FORWARDED_EVENTS } from "../src/config.mjs";
import { createDeviceView } from "../src/device-view.mjs";

/** A HomeBase `HB1` with a battery camera `CAM1` behind it, and a standalone wired camera `CAM2`. */
function fakeDevices() {
  const dev = (sn, stationSn, codec, capabilities) => ({
    sn,
    stationSn,
    describe: () => ({ sn, name: sn, model: "T0000", modelName: sn, codec, capabilities }),
    getProperties: () => ({}),
  });
  return [
    dev("HB1", "HB1", "station", []),
    dev("CAM1", "HB1", "camera", ["camera", "video", "battery"]),
    dev("CAM2", "CAM2", "camera", ["camera", "video"]),
  ];
}

/**
 * The bridge's availability wiring over a fake client whose session map, `deviceState` and `deviceAvailability`
 * the test changes. `listCalls` counts `getDevices()` reads.
 */
function setup() {
  const sessions = new Map();
  const lastSeen = new Map();
  const avail = new Map();
  const devices = fakeDevices();
  const eufy = new EventEmitter();
  eufy.listCalls = 0;
  eufy.getDevices = async () => {
    eufy.listCalls++;
    return devices;
  };
  eufy.getDevice = async (sn) => devices.find((d) => d.sn === sn);
  eufy.getP2pSessions = () => sessions;
  eufy.deviceState = (sn) => ({ sn, lastSeenMs: lastSeen.get(sn) });
  eufy.deviceAvailability = (sn) => (avail.has(sn) ? { availability: avail.get(sn) } : undefined);
  const sent = [];
  const ctx = { eufy, state: { streaming: new Set() }, broadcast: (obj) => sent.push(obj) };
  const activity = createActivity({ onNote: (sn) => ctx.checkAvailability?.(sn) });
  ctx.noteActivity = activity.noteActivity;
  ctx.heardMs = activity.heardMs;
  Object.assign(ctx, createDeviceView(ctx), createAvailability(ctx));
  const events = () => sent.filter((m) => m.event === "availabilityChanged");
  return { ctx, eufy, sessions, lastSeen, avail, events };
}

test("availabilityChanged: the first evaluation at boot sends nothing", async () => {
  const { ctx, sessions, events } = setup();
  sessions.set("HB1", { isConnected: true }); // already reachable when first listed
  await ctx.deviceList();
  ctx.checkAllAvailability();
  assert.deepEqual(events(), []);
});

test("availabilityChanged: a station session closing flips it and its camera once, with the new values", async () => {
  const { ctx, sessions, lastSeen, events } = setup();
  sessions.set("HB1", { isConnected: true });
  lastSeen.set("CAM1", 1_700_000_000_000);
  await ctx.deviceList();
  sessions.set("HB1", { isConnected: false });
  ctx.checkAllAvailability();
  ctx.checkAllAvailability(); // a second check of the same state sends nothing more
  assert.deepEqual(events(), [
    { event: "availabilityChanged", deviceSn: "HB1", p2pReachable: false },
    { event: "availabilityChanged", deviceSn: "CAM1", p2pReachable: false, lastSeenMs: 1_700_000_000_000 },
  ]);
});

test("availabilityChanged: hearing from an unreachable device flips it to reachable", async () => {
  const { ctx, events } = setup();
  await ctx.deviceList();
  ctx.noteActivity("CAM2");
  ctx.noteActivity("CAM2"); // still reachable: no second event
  assert.deepEqual(events(), [{ event: "availabilityChanged", deviceSn: "CAM2", p2pReachable: true }]);
});

test("availabilityChanged: an explicit availability observation flips it", async () => {
  const { ctx, avail, events } = setup();
  await ctx.deviceList();
  avail.set("CAM2", "unavailable");
  ctx.checkAvailability("CAM2");
  assert.deepEqual(events(), [
    { event: "availabilityChanged", deviceSn: "CAM2", p2pReachable: false, availability: "unavailable" },
  ]);
});

test("availabilityChanged: no flip, no event (lastSeenMs moving alone is not a flip)", async () => {
  const { ctx, sessions, lastSeen, events } = setup();
  sessions.set("CAM2", { isConnected: true });
  await ctx.deviceList();
  lastSeen.set("CAM2", Date.now());
  ctx.noteActivity("CAM2");
  ctx.checkAllAvailability();
  assert.deepEqual(events(), []);
});

test("availabilityChanged: a lapsed local-activity window flips on the periodic re-check", async (t) => {
  const { ctx, events } = setup();
  await ctx.deviceList();
  ctx.noteActivity("CAM2"); // reachable now
  const later = Date.now() + 31 * 60 * 1000; // past the 30 min wired-camera window
  t.mock.method(Date, "now", () => later);
  ctx.checkAllAvailability();
  assert.deepEqual(
    events().map((e) => e.p2pReachable),
    [true, false],
  );
});

test("availabilityChanged: checks never list devices", async () => {
  const { ctx, eufy } = setup();
  await ctx.deviceList();
  const before = eufy.listCalls;
  ctx.checkAllAvailability();
  ctx.noteActivity("CAM1");
  ctx.checkAvailability("HB1");
  assert.equal(eufy.listCalls, before);
});

test("availabilityChanged: a removed device is no longer checked", async () => {
  const { ctx, sessions, events } = setup();
  sessions.set("CAM2", { isConnected: true });
  await ctx.deviceList();
  ctx.forgetAvailability("CAM2");
  sessions.delete("CAM2");
  ctx.checkAllAvailability();
  assert.deepEqual(events(), []);
});

test("boot: a p2pClose re-checks reachability and broadcasts the flip", async () => {
  const { ctx, eufy, sessions, events } = setup();
  sessions.set("CAM2", { isConnected: true });
  Object.assign(ctx, {
    cfg: {
      go2rtcEnable: false,
      go2rtcConfig: path.join(os.tmpdir(), `go2rtc-availability-test-${process.pid}.yaml`),
      streamIdleMs: 0,
      rtspIdleOffMs: 0,
    },
    DEBUG: false,
    SCHEMA_VERSION: 1,
    dbg: () => {},
    DETECTION_EVENTS,
    FORWARDED_EVENTS,
    state: { ...ctx.state, flags: {}, timers: {}, clients: new Set() },
    enrichPersonName: (_e, payload) => payload,
    eventLog: () => {},
    warmFaceRoster: async () => {},
    warmLastEventImages: async () => {},
    watchdogTick: async () => {},
  });
  await createBoot(ctx).completeBoot();
  clearInterval(ctx.state.timers.watchdog);
  fs.rmSync(ctx.cfg.go2rtcConfig, { force: true });
  assert.deepEqual(events(), []); // boot itself is silent
  sessions.set("CAM2", { isConnected: false });
  eufy.emit("p2pClose", "CAM2", "timeout");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events(), [{ event: "availabilityChanged", deviceSn: "CAM2", p2pReachable: false }]);
});
