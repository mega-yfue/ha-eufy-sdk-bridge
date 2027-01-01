// A detection's "Last event" takes a HomeBase cover only from a record newer than the newest one read before
// the detection arrived (ha-eufy-sdk-bridge#155). The HomeBase writes the detection's record seconds after the
// push, so until then its newest record is the previous event's, whose cover differs from the push thumbnail
// already on disk. The records have the HomeBase 3 (T8030) shape: `record_id` is the day plus a running count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWarmup } from "../src/warmup.mjs";

const record = (n) => ({
  device_sn: "CAM1",
  station_sn: "HB3",
  record_id: Number(`20261026${String(n).padStart(5, "0")}`),
  start_time: `2026-10-26 18:15:${String(n).padStart(2, "0")}`,
  storage_path: `/zx/hdd_data0/Camera00/202610/202610261815${n}/202610261815${n}.zxvideo`,
  thumb_path: "snapshort.jpg",
  trigger_type: 4,
});

/** The JPEG the fake station sends for a cover path. */
const coverOf = (n) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from(`/zx/hdd_data0/Camera00/202610/202610261815${n}/snapshort.jpg`),
    Buffer.alloc(300, 0x41),
  ]);

/** A HomeBase 3 session that answers the direct read with `rows()` and each image request with its bytes. */
function fakeStation(rows) {
  const s = new EventEmitter();
  s.isConnected = true;
  s.close = async () => {};
  s.queryDatabase = (_table, opts) => {
    if (opts.innerCmd !== 10000) return;
    const data = rows();
    setTimeout(() => s.emit("dbChunk", { text: JSON.stringify({ data }) }), 0);
  };
  s.requestImage = (file) => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(file), Buffer.alloc(300, 0x41)]);
    setTimeout(() => s.emit("image", { file, data: jpeg }), 0);
  };
  return s;
}

function setup(t, station) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "detection-record-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nudges = [];
  const warm = createWarmup({
    eventImageDir: dir,
    eventLog: () => {},
    broadcast: (msg) => nudges.push(msg),
    state: { faceNames: new Map(), streaming: new Set() },
    eufy: {
      getP2pSessions: () => new Map([["HB3", station]]),
      getDevices: async () => [
        { sn: "HB3", stationSn: "HB3" },
        { sn: "CAM1", stationSn: "HB3" },
      ],
      connectStation: async () => {},
    },
  });
  const file = path.join(dir, "last-event-CAM1.jpg");
  return { warm, file, nudges };
}

const flush = () => new Promise((r) => setImmediate(r));

/** Let `ms` of mocked time pass in 200 ms steps (the station reads poll every 200 ms). */
async function elapse(t, ms) {
  for (let passed = 0; passed < ms; passed += 200) {
    await flush();
    t.mock.timers.tick(200);
    await flush();
  }
}

test("a detection does not take the cover of the record that was newest before it arrived", async (t) => {
  let rows = [record(1)];
  const { warm, file, nudges } = setup(
    t,
    fakeStation(() => rows),
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // The previous event's record and cover are read before the detection (boot warm-up, earlier refresh).
  const warmed = warm.warmLastEventImages();
  await elapse(t, 1000);
  await warmed;
  assert.deepEqual(fs.readFileSync(file), coverOf(1));

  // This detection's push thumbnail is on disk; the HomeBase has not written its record yet.
  const push = Buffer.from("push-thumbnail-of-this-detection");
  fs.writeFileSync(file, push);
  warm.onDetectionRefresh("CAM1");
  await elapse(t, 8000); // three reads (3 s, 5 s, 7 s) that still return only record 1
  assert.deepEqual(fs.readFileSync(file), push, "the previous event's cover is not written over the thumbnail");
  assert.equal(nudges.length, 0);

  // The HomeBase writes this detection's record: its cover is taken.
  rows = [record(1), record(2)];
  await elapse(t, 2400);
  assert.deepEqual(fs.readFileSync(file), coverOf(2));
  assert.deepEqual(nudges, [{ event: "eventImageUpdated", deviceSn: "CAM1" }]);
});

test("with no record read before the detection, the newest cover is taken", async (t) => {
  const { warm, file } = setup(
    t,
    fakeStation(() => [record(1)]),
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fs.writeFileSync(file, Buffer.from("older-image"));

  warm.onDetectionRefresh("CAM1");
  await elapse(t, 4000);
  assert.deepEqual(fs.readFileSync(file), coverOf(1));
});
