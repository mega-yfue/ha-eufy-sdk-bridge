// A HomeBase 2 never answers the direct `history_record_info` read (10000), and each unanswered read waits
// ~14 s before latest-info (10013) is asked. A station that has never answered and leaves two in a row
// unanswered is asked latest-info only, with the direct read sent again once every retry interval. A station
// that answers the direct read is read as before.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWarmup } from "../src/warmup.mjs";

/** A station session: `direct` answers the 10000 read (rows), `latest` answers 10013 (entries). */
function fakeStation({ direct, latest }) {
  const s = new EventEmitter();
  s.isConnected = true;
  s.asked = [];
  s.queryDatabase = (_table, opts) => {
    s.asked.push(`${opts.innerCmd}@${opts.channel ?? 255}`);
    const reply = opts.innerCmd === 10000 ? direct?.() : opts.innerCmd === 10013 ? latest?.() : undefined;
    if (reply) setTimeout(() => s.emit("dbChunk", { text: JSON.stringify(reply) }), 0);
  };
  s.requestImage = (file) => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(file), Buffer.alloc(300, 0x41)]);
    setTimeout(() => s.emit("image", { file, data: jpeg }), 0);
  };
  return s;
}

function setup(station, { stationSn = "HB2", ownStation } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skip-direct-"));
  const log = [];
  const warm = createWarmup({
    eventImageDir: dir,
    eventLog: (m) => log.push(m),
    broadcast: () => {},
    state: { faceNames: new Map() },
    eufy: {
      getP2pSessions: () => new Map([[stationSn, station]]),
      getDevices: async () => [{ sn: stationSn }, { sn: "CAM1", stationSn: ownStation }],
    },
  });
  return { warm, log, file: path.join(dir, "last-event-CAM1.jpg") };
}

const latestFor = (crop, count) => () => ({
  data: [{ device_sn: "CAM1", payload: { event_count: count, crop_hb3_path: crop, crop_cloud_path: "" } }],
  cmd: 10013,
  mIntRet: 0,
});

/** Run `fn` under mocked timers, ticking them until it settles; answers its result and the time it took. */
async function run(fn) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let done = false;
    let elapsed = 0;
    const p = fn().finally(() => (done = true));
    while (!done) {
      mock.timers.tick(200);
      elapsed += 200;
      await new Promise((r) => setImmediate(r));
    }
    return { result: await p, elapsed };
  } finally {
    mock.timers.reset();
  }
}

test("a station that never answers the direct read is asked latest-info only after two unanswered reads", async () => {
  let crop = "/media/mmcblk0p1/video/20261013100000_c01.jpg";
  const station = fakeStation({ latest: () => latestFor(crop, 41)() });
  const { warm, log } = setup(station);

  const first = await run(() => warm.refreshLastEventImageFor("CAM1"));
  assert.equal(first.result, true);
  assert.ok(first.elapsed >= 14_000, "an unanswered direct read is waited out");
  await run(() => warm.refreshLastEventImageFor("CAM1"));
  assert.deepEqual(station.asked, ["10000@255", "10000@255", "10013@0", "10000@255", "10000@255", "10013@0"]);
  assert.equal(log.filter((m) => m.includes("left 2 direct reads in a row unanswered")).length, 1);

  station.asked.length = 0;
  crop = "/media/mmcblk0p1/video/20261013110000_c01.jpg";
  const third = await run(() => warm.refreshLastEventImageFor("CAM1"));
  assert.equal(third.result, true);
  assert.deepEqual(station.asked, ["10013@0"]);
  assert.ok(third.elapsed < 5_000, `answered in ${third.elapsed} ms`);
  await run(() => warm.refreshLastEventImageFor("CAM1"));
  assert.deepEqual(station.asked, ["10013@0", "10013@0"]);
});

test("a skipped station is sent the direct read again after the retry interval, and kept on it once it answers", async () => {
  let direct;
  const station = fakeStation({ direct: () => direct?.(), latest: latestFor("/mnt/a.jpg", 1) });
  const { warm } = setup(station);
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    for (let i = 0; i < 3; i++) await run(() => warm.refreshLastEventImageFor("CAM1"));
    assert.equal(station.asked.filter((a) => a === "10000@255").length, 4, "two reads of two sends, then skipped");

    now += 10 * 60_000;
    direct = () => ({ data: [{ device_sn: "CAM1", record_id: 9, crop_hb3_path: "/mnt/b.jpg" }] });
    station.asked.length = 0;
    assert.equal((await run(() => warm.refreshLastEventImageFor("CAM1"))).result, true);
    assert.deepEqual(station.asked, ["10000@255"]);

    direct = undefined; // a station that has answered is not skipped when a read drops
    station.asked.length = 0;
    for (let i = 0; i < 2; i++) await run(() => warm.refreshLastEventImageFor("CAM1"));
    assert.equal(station.asked.filter((a) => a === "10000@255").length, 4);
    assert.ok(!station.asked.includes("10013@0"));
  } finally {
    Date.now = realNow;
  }
});

test("a station that answers the direct read is read the direct way every time", async () => {
  let id = 1;
  const station = fakeStation({
    direct: () => ({ data: [{ device_sn: "CAM1", record_id: id, crop_hb3_path: `/zx/${id}.jpg` }] }),
    latest: latestFor("/zx/latest.jpg", 1),
  });
  const { warm } = setup(station, { stationSn: "HB3", ownStation: "HB3" });

  for (; id <= 4; id++) assert.equal((await run(() => warm.refreshLastEventImageFor("CAM1"))).result, true);
  assert.deepEqual(station.asked, ["10000@255", "10000@255", "10000@255", "10000@255"]);
});

test("a latest-info crop that has not advanced is logged as no new cover, not as no cover found", async () => {
  const station = fakeStation({ latest: latestFor("/media/mmcblk0p1/video/20261013100000_c01.jpg", 41) });
  const { warm, log } = setup(station, { ownStation: "HB2" });

  assert.equal((await run(() => warm.refreshLastEventImageFor("CAM1"))).result, true);
  assert.equal((await run(() => warm.refreshLastEventImageFor("CAM1"))).result, false);
  assert.ok(log.includes("local refresh: CAM1 — no new cover on station HB2 (latest-info crop unchanged)"));
  assert.ok(!log.some((m) => m.includes("no local cover found")));
});

test("a first-seen latest-info crop kept off an image on disk is logged as such", async () => {
  const station = fakeStation({ latest: latestFor("/media/mmcblk0p1/video/20261013100000_c01.jpg", 41) });
  const { warm, log, file } = setup(station);
  fs.writeFileSync(file, "newer push thumbnail");

  assert.equal((await run(() => warm.refreshLastEventImageFor("CAM1"))).result, false);
  assert.ok(log.includes("local refresh: CAM1 — no new cover on station HB2 (latest-info crop first seen)"));
  assert.ok(!log.some((m) => m.includes("no local cover found")));
});
