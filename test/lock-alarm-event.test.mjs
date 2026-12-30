import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createBoot } from "../src/boot.mjs";
import { DETECTION_EVENTS, FORWARDED_EVENTS } from "../src/config.mjs";

test("a lock alarm reaches the WS clients as it came, and is not taken for a detection", async () => {
  const eufy = new EventEmitter();
  eufy.getDevices = async () => [];
  const sent = [];
  const detections = [];
  const ctx = {
    cfg: {
      go2rtcEnable: false,
      go2rtcConfig: path.join(os.tmpdir(), `go2rtc-lock-alarm-test-${process.pid}.yaml`),
      streamIdleMs: 0,
      rtspIdleOffMs: 0,
    },
    eufy,
    DEBUG: false,
    SCHEMA_VERSION: 1,
    dbg: () => {},
    DETECTION_EVENTS,
    FORWARDED_EVENTS,
    state: { flags: {}, timers: {}, clients: new Set() },
    broadcast: (obj) => sent.push(obj),
    noteDetection: (sn) => detections.push(sn),
    enrichPersonName: (_e, payload) => payload,
    eventLog: () => {},
    deviceList: async () => [],
    warmFaceRoster: async () => {},
    warmLastEventImages: async () => {},
    watchdogTick: async () => {},
  };
  await createBoot(ctx).completeBoot();
  clearInterval(ctx.state.timers.watchdog);
  fs.rmSync(ctx.cfg.go2rtcConfig, { force: true });
  sent.length = 0;

  const alarm = { deviceSn: "LOCK", eventType: 519, alarm: "LOCK_MECHANICAL_ANOMALY" };
  eufy.emit("lockAlarm", alarm);
  assert.deepEqual(sent, [{ event: "lockAlarm", ...alarm }]);
  assert.deepEqual(detections, []);
});
