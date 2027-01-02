// A HomeBase 3 camera's stored recordings over HTTP: the list read from the station's table, and one
// served by name as an mp4.
import fs from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

import { DAY_LIST_MS, recordingOf } from "../src/recordings.mjs";
import { row, setup, get, files } from "./helpers/recordings-fixture.mjs";

test("recordingOf: names a row's recording by its stamp, starting at the stamp in the row's zone", () => {
  const rec = recordingOf(row("CAM1", "20260101120041", { start_time: "2026-01-01 12:00:44" }));
  assert.equal(rec.name, "20260101120041");
  assert.equal(rec.start.toISOString(), "2026-01-01T18:00:41.000Z");
  assert.equal(rec.end.toISOString(), "2026-01-01T18:00:59.000Z");
  assert.equal(rec.cipherId, 0);
  assert.equal(recordingOf(row("CAM1", "20260101120041", { cipher_id: 0x1234500a })).cipherId, 0x0a);
});

test("recordingOf: skips a row that stored no video", () => {
  assert.equal(recordingOf(row("CAM1", "20260101120041", { storage_path: "", frame_num: 0 })), undefined);
  assert.equal(recordingOf(row("CAM1", "20260101120041", { frame_num: 0 })), undefined);
});

test("/recordings: lists one camera's recordings from the station's table, newest first", async () => {
  const rows = [row("CAM1", "20260101120000"), row("CAM2", "20260101121000"), row("CAM1", "20260101130000")];
  const { handler, calls } = setup({ rows });
  const out = await get(handler, "/recordings/CAM1");
  assert.equal(out.code, 200);
  const { recordings } = JSON.parse(out.body);
  assert.deepEqual(
    recordings.map((r) => [r.name, r.cipherId, r.start, r.frames, r.trigger]),
    [
      ["20260101130000", 0, "2026-01-01T19:00:00.000Z", 300, 4],
      ["20260101120000", 0, "2026-01-01T18:00:00.000Z", 300, 4],
    ],
  );
  assert.equal(calls.locked, 1); // the table read shares the station's DB stream, so it takes the lock
});

const HB3 = "T8030P0000000000";
/** 2026-01-03 23:30 at the station (`-0600`), already the next day in UTC. */
const NOW = Date.parse("2026-01-04T05:30:00Z");
const today = [row("CAM1", "20260103120000")];
const names = (out) => JSON.parse(out.body).recordings.map((r) => r.name);

test("/recordings?day=: lists an earlier day newest first, one read serving every camera of the station", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: today,
    history: () => [
      row("CAM2", "20260103000001"), // the neighbouring day, within the station's range
      row("CAM1", "20260102120000"),
      row("CAM2", "20260102121000"),
      row("CAM1", "20260102130000"),
      row("CAM1", "20260102140000", { storage_path: "", frame_num: 0 }),
      row("CAM1", "20260101235959"),
    ],
  });
  const [one, two] = await Promise.all(["CAM1", "CAM2"].map((sn) => get(handler, `/recordings/${sn}?day=2026-01-02`)));
  assert.equal(one.code, 200);
  assert.deepEqual(names(one), ["20260102130000", "20260102120000"]);
  assert.deepEqual(names(two), ["20260102121000"]);
  const { recordings, ...rest } = JSON.parse(one.body);
  assert.deepEqual(rest, { day: "2026-01-02" });
  assert.deepEqual(recordings[1], {
    name: "20260102120000",
    cipherId: 0,
    start: "2026-01-02T18:00:00.000Z",
    end: "2026-01-02T18:00:59.000Z",
    frames: 300,
    trigger: 4,
  });
  await get(handler, "/recordings/CAM1?day=2026-01-02");
  assert.deepEqual(calls.history, ["20260102"]);
  assert.equal(calls.locked, calls.table + 1);
  t.mock.timers.setTime(NOW + DAY_LIST_MS); // past the station's midnight too: 01-03 is an earlier day now
  await get(handler, "/recordings/CAM1?day=2026-01-02");
  await get(handler, "/recordings/CAM1?day=2026-01-03");
  assert.deepEqual(calls.history, ["20260102", "20260102", "20260103"]);
});

test("/recordings?day=: the station's own current day is its table read, in the station's zone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { handler, calls } = setup({ stationSn: HB3, rows: today, history: () => assert.fail("read by day") });
  const out = await get(handler, "/recordings/CAM1?day=2026-01-03");
  assert.deepEqual(names(out), ["20260103120000"]);
  assert.equal(JSON.parse(out.body).day, "2026-01-03");
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-01-04")).code, 400); // the future there
  assert.deepEqual(calls.history, []);
  assert.deepEqual(Object.keys(JSON.parse((await get(handler, "/recordings/CAM1")).body)), ["recordings"]);
});

test("/recordings?day=: with no row naming the station's zone the day is read by day, and not kept", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: () => [] });
  for (let i = 0; i < 2; i++) assert.equal((await get(handler, "/recordings/CAM1?day=2026-01-02")).code, 200);
  assert.deepEqual(calls.history, ["20260102", "20260102"]);
});

test("/recordings?day=: 400 for a day that is not on the calendar, before the station is asked", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: today, history: () => assert.fail("read by day") });
  for (const day of ["", "20260102", "2026-02-30", "2026-13-01", "yesterday"])
    assert.equal((await get(handler, `/recordings/CAM1?day=${day}`)).code, 400, day);
  assert.equal(calls.table, 0);
});

test("/recordings?day=: 501 for an earlier day with an SDK that cannot list one", async () => {
  const old = setup({ stationSn: HB3, rows: today });
  const out = await get(old.handler, "/recordings/CAM1?day=2026-01-02");
  assert.equal(out.code, 501);
  assert.match(JSON.parse(out.body).error, /readStationHistory/);
});

test("/recordings?day=: 502 with the SDK's reason on a station it does not read by day", async () => {
  const other = setup({
    rows: today,
    history: () => {
      throw new Error("readStationHistory: T8010P0000000000 does not read its history with cmd 10011");
    },
  });
  const out = await get(other.handler, "/recordings/CAM1?day=2026-01-02");
  assert.equal(out.code, 502);
  assert.match(JSON.parse(out.body).error, /cmd 10011/);
});

test("/recordings?day=: 502 when the station refuses, and the next request asks again", async () => {
  let refuse = true;
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: today,
    history: () => {
      if (refuse) throw new Error("history_record_info refused: -6006");
      return [];
    },
  });
  const out = await get(handler, "/recordings/CAM1?day=2026-01-02");
  assert.equal(out.code, 502);
  assert.match(JSON.parse(out.body).error, /-6006/);
  refuse = false;
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-01-02")).code, 200);
  assert.equal(calls.history.length, 2);
});

test("/recording: downloads a recording by name and serves the mp4, leaving no file behind", async () => {
  const { handler, calls, dir } = setup();
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 200);
  assert.equal(out.headers["content-type"], "video/mp4");
  assert.equal(out.body.toString(), "MP4:CAM1:20260101120000");
  assert.deepEqual(calls.download, [{ sn: "CAM1", recording: "20260101120000", cipherId: 0 }]);
  assert.deepEqual(files(dir), []);
});

test("a HomeBase 2's codec-prefixed names are listed by their stamp and downloaded as named", async () => {
  const at = (name) => row("CAM1", name, { storage_path: `/media/mmcblk0p1/Camera00/${name}.dat` });
  const { handler, calls } = setup({
    history: () => [
      at("h265_20260102110000"),
      at("20260102120000"),
      at("h264_20260102130000"),
      at("h264_20260101235959"), // the neighbouring day
      at("av1_20260102140000"),
    ],
  });
  const out = await get(handler, "/recordings/CAM1?day=2026-01-02");
  assert.deepEqual(names(out), ["h264_20260102130000", "20260102120000", "h265_20260102110000"]);
  assert.equal(JSON.parse(out.body).recordings[0].start, "2026-01-02T19:00:00.000Z");
  assert.equal((await get(handler, "/recording/CAM1/h264_20260102130000.mp4?cipher=45")).code, 200);
  assert.deepEqual(
    calls.download.map((c) => [c.recording, c.cipherId]),
    [["h264_20260102130000", 45]],
  );
  assert.equal((await get(handler, "/recording/CAM1/av1_20260102140000.mp4")).code, 400);
});

test("/recording: 400 for a name that is not a stamp, 404 for one the station does not hold", async () => {
  const { handler, calls } = setup({
    download: () => {
      throw Object.assign(new Error("the station holds no recording"), { reason: "no-data" });
    },
  });
  assert.equal((await get(handler, "/recording/CAM1/latest.mp4")).code, 400);
  assert.equal(calls.download.length, 0);
  const out = await get(handler, "/recording/CAM1/20200101000000");
  assert.equal(out.code, 404);
  assert.equal(JSON.parse(out.body).reason, "no-data");
});

test("/recording: two requests for the same recording each get the whole mp4", async () => {
  let muxes = 0;
  const { handler, dir } = setup({
    muxClip: async (clip, out) => {
      const wait = 5 * ++muxes; // each ffmpeg run takes a different while, so the requests overlap
      await fs.promises.writeFile(out, Buffer.concat([Buffer.from("MP4:"), clip.video]));
      await new Promise((r) => setTimeout(r, wait));
    },
  });
  const outs = await Promise.all([1, 2, 3].map(() => get(handler, "/recording/CAM1/20260101120000.mp4")));
  assert.deepEqual(
    outs.map((o) => [o.code, String(o.body)]),
    [1, 2, 3].map(() => [200, "MP4:CAM1:20260101120000"]),
  );
  assert.deepEqual(files(dir), []);
});
