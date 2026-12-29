// The history read is sent twice, the second time 1.5 s later in case the first is dropped. When the station
// answers fast, the read finishes and the DB lock is released before that resend fires, so the resend can land
// while the next read holds the station. The SDK then throws "already reading a table" from a timer callback,
// which nothing can catch, and the bridge exits (#266).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWarmup } from "../src/warmup.mjs";

const RECORD = {
  device_sn: "CAM1",
  station_sn: "HB3",
  record_id: 2026121200001,
  start_time: "2026-12-12 08:08:11",
  storage_path: "/zx/hdd_data0/Camera00/202612/20261212080811/20261212080811.zxvideo",
  thumb_path: "snapshort.jpg",
  trigger_type: 4,
};

/** A HomeBase that answers at once, and throws like the SDK when a read arrives while `busy` is set. */
function fakeStation({ answer = true } = {}) {
  const s = new EventEmitter();
  s.isConnected = true;
  s.busy = false;
  s.reads = 0;
  s.close = async () => {};
  s.queryDatabase = (_table, opts) => {
    if (s.busy) throw new Error("queryDatabase: HB3 is already reading a table");
    if (opts.innerCmd !== 10000) return;
    s.reads += 1;
    if (answer) setTimeout(() => s.emit("dbChunk", { text: JSON.stringify({ data: [RECORD] }) }), 0);
  };
  s.requestImage = (file) => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(file), Buffer.alloc(300, 0x41)]);
    setTimeout(() => s.emit("image", { file, data: jpeg }), 0);
  };
  return s;
}

function setup(station) {
  return createWarmup({
    eventImageDir: fs.mkdtempSync(path.join(os.tmpdir(), "resend-")),
    eventLog: () => {},
    broadcast: () => {},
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
}

/** Tick mocked timers until `fn` settles, then keep ticking `after` ms, as the real event loop would. */
async function run(fn, after = 0) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let done = false;
    const p = fn().finally(() => (done = true));
    while (!done) {
      mock.timers.tick(100);
      await new Promise((r) => setImmediate(r));
    }
    const result = await p;
    for (let t = 0; t < after; t += 100) {
      mock.timers.tick(100);
      await new Promise((r) => setImmediate(r));
    }
    return result;
  } finally {
    mock.timers.reset();
  }
}

test("a read answered before the resend is due does not resend into the next read", async () => {
  const hb3 = fakeStation();
  const warm = setup(hb3);
  let result;
  // The next read takes the station as soon as this one has finished.
  await assert.doesNotReject(
    run(async () => {
      result = await warm.refreshLastEventImageFor("CAM1");
      hb3.busy = true;
    }, 3000),
  );
  assert.equal(result, true);
  assert.equal(hb3.reads, 1, "the resend was cancelled once the answer arrived");
});

test("a resend that collides with another read is dropped instead of crashing", async () => {
  // The first send goes out; by the time the resend is due, something else is reading the station.
  const hb3 = fakeStation({ answer: false });
  const warm = setup(hb3);
  const orig = hb3.queryDatabase;
  hb3.queryDatabase = (...a) => {
    orig(...a);
    hb3.busy = true; // after the first send, every later read collides
  };
  await assert.doesNotReject(run(() => warm.refreshLastEventImageFor("CAM1"), 3000));
  assert.equal(hb3.reads, 1);
});

for (const failure of ["history", "latest-info", "image"]) {
  test(`a failed ${failure} request releases its listener and allows the next cover read`, async () => {
    const hb3 = fakeStation();
    const warm = setup(hb3);
    const { queryDatabase, requestImage } = hb3;
    const other = () => {};
    hb3.on("dbChunk", other);
    hb3.on("image", other);
    const disconnected = () => {
      throw new Error("not connected");
    };
    if (failure === "history") hb3.busy = true;
    if (failure === "image") hb3.requestImage = disconnected;
    if (failure === "latest-info") {
      hb3.queryDatabase = (_, { innerCmd }) => {
        if (innerCmd === 10013) disconnected();
      };
    }

    assert.equal(await run(() => warm.refreshLastEventImageFor("CAM1")), false);
    assert.deepEqual(hb3.listeners("dbChunk"), [other]);
    assert.deepEqual(hb3.listeners("image"), [other]);

    hb3.busy = false;
    Object.assign(hb3, { queryDatabase, requestImage });
    assert.equal(await run(() => warm.refreshLastEventImageFor("CAM1")), true);
    assert.deepEqual(hb3.listeners("dbChunk"), [other]);
    assert.deepEqual(hb3.listeners("image"), [other]);
  });
}
