// A standalone camera on WebRTC has no P2P session: its "Last event" picture comes from its own stored events,
// read through the SDK. Each read reaches the camera, so how often that happens is pinned too.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWarmup } from "../src/warmup.mjs";

const SN = "T8223P0000000000";
const jpegOf = (file) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(file), Buffer.alloc(300, 0x41)]);
const row = (n, extra = {}) => ({
  device_sn: SN,
  record_id: 100 - n, // not the order of the events
  start_time: `2027-01-02 10:00:0${n}`,
  storage_path: `/mnt/data/Camera00/2027010210000${n}.dat`,
  thumb_path: `/mnt/data/Camera00/2027010210000${n}.jpg`,
  ...extra,
});

function setup({ days, webrtc = "1", stationSn = SN, image = jpegOf, sdk = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-history-"));
  const calls = { days: [], images: [], nudges: 0 };
  const log = [];
  const device = { sn: SN, stationSn, model: "T8223", thingValue: (k) => (k === "is_connect_webrtc" ? webrtc : "") };
  const warm = createWarmup({
    eventImageDir: dir,
    eventLog: (line) => log.push(line),
    broadcast: (m) => m.event === "eventImageUpdated" && (calls.nudges += 1),
    state: { faceNames: new Map(), streaming: new Set() },
    eufy: {
      getP2pSessions: () => new Map(),
      getDevices: async () => [device],
      getDevice: async () => device,
      readStationHistory: async (sn, day) => {
        calls.days.push(day);
        return days(calls.days.length, day);
      },
      readStationImage: async (sn, file) => {
        calls.images.push(file);
        return image(file);
      },
      ...sdk,
    },
  });
  const saved = () => {
    const file = path.join(dir, `last-event-${SN}.jpg`);
    return fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  };
  return { warm, calls, log, saved };
}

/** Let `ms` of mocked time pass in 1 s steps, settling promises between them. */
async function pass(ms) {
  for (let t = 0; t < ms; t += 1000) {
    mock.timers.tick(1000);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }
}
async function timed(fn) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await fn();
  } finally {
    mock.timers.reset();
  }
}

test("Refresh Last Event saves the picture of the newest stored event, by its time", async () => {
  const { warm, calls, saved } = setup({ days: () => [row(1), row(3), row(2), row(9, { device_sn: "OTHER" })] });
  assert.equal(await warm.forceRefreshEventImage(SN), true);
  assert.deepEqual(calls.images, [row(3).thumb_path]);
  assert.deepEqual(saved(), jpegOf(row(3).thumb_path));
  assert.equal(calls.nudges, 1);
  assert.equal(await warm.forceRefreshEventImage(SN), false); // the same event again: its picture is not re-fetched
  assert.equal(calls.images.length, 1);
});

test("a day with no picture is followed by the day before, and its field names are logged", async () => {
  const bare = { device_sn: SN, start_time: "2027-01-02 10:00:00", thumb_path: "snapshort.jpg" };
  const { warm, calls, log } = setup({ days: (n) => (n === 1 ? [bare] : [row(1)]) });
  assert.equal(await warm.forceRefreshEventImage(SN), true);
  assert.equal(new Set(calls.days).size, 2);
  assert.match(log.join("\n"), /no picture named in the 1 event\(s\).*fields: device_sn,start_time,thumb_path/);
});

test("a detection stops at the first newer picture, and tries three times at most", () =>
  timed(async () => {
    let rows = [row(1)];
    const { warm, calls, saved } = setup({ days: () => rows });
    await warm.forceRefreshEventImage(SN);
    calls.days.length = 0;
    warm.onDetectionRefresh(SN);
    warm.onDetectionRefresh(SN); // a burst shares the one follow-up
    await pass(6000);
    assert.equal(calls.days.length, 1);
    rows = [row(1), row(2)];
    await pass(300_000);
    assert.equal(calls.days.length, 2);
    assert.deepEqual(saved(), jpegOf(row(2).thumb_path));
    warm.onDetectionRefresh(SN); // nothing newer ever arrives
    await pass(300_000);
    assert.equal(calls.days.length, 5);
  }));

test("Home Assistant polling the image never reaches the camera", async () => {
  const { warm, calls } = setup({ days: () => [row(1)] });
  warm.autoHealEventImage(SN);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.days.length, 0);
});

test("a failed read or an undecodable picture leaves the image alone and says why", async () => {
  const refused = setup({ days: () => Promise.reject(new Error("no reply")) });
  assert.equal(await refused.warm.forceRefreshEventImage(SN), false);
  assert.match(refused.log.join("\n"), /read failed: no reply/);
  const odd = setup({ days: () => [row(1)], image: () => Buffer.from("not an image at all") });
  assert.equal(await odd.warm.forceRefreshEventImage(SN), false);
  assert.match(odd.log.join("\n"), /is not a JPEG/);
  assert.equal(odd.saved(), undefined);
});

test("a camera on a HomeBase, one not on WebRTC and an older SDK are not read this way", async () => {
  for (const opts of [{ stationSn: "T8030P0000000000" }, { webrtc: "0" }, { sdk: { readStationImage: undefined } }]) {
    const { warm, calls } = setup({ days: () => [row(1)], ...opts });
    assert.equal(await warm.forceRefreshEventImage(SN), false);
    assert.equal(calls.days.length, 0);
  }
});
