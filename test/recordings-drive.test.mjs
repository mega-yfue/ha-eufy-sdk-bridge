// A HomeBase 3 with a drive installed stores its recordings on /zx/hdd_dataN and names that path in the
// row's storage_path; the bridge hands that path to the SDK. On internal storage nothing changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { recordingOf } from "../src/recordings.mjs";
import { createRecordingArchive } from "../src/recording-archive.mjs";
import { row, setup, get } from "./helpers/recordings-fixture.mjs";

const onVolume = (volume, stamp, camera = "Camera02") =>
  `/zx/${volume}/${camera}/${stamp.slice(0, 6)}/${stamp}/${stamp}.zxvideo`;
const driveRow = (sn, stamp, volume = "hdd_data1") => row(sn, stamp, { storage_path: onVolume(volume, stamp) });

test("recordingOf: keeps the row's path on a drive, and none on internal storage", () => {
  for (const volume of ["hdd_data0", "hdd_data1"]) {
    const p = onVolume(volume, "20260101120000");
    assert.equal(recordingOf(row("CAM1", "20260101120000", { storage_path: p })).storagePath, p);
  }
  assert.equal(recordingOf(row("CAM1", "20260101120000")).storagePath, undefined);
});

test("recordingOf: keeps no path that is not a HomeBase 3 recording path", () => {
  for (const p of [
    "/zx/hdd_data0/Camera02/202601/20260101120000/20260101120001.zxvideo",
    "/zx/hdd_data0/Camera02/202601/../20260101120000/20260101120000.zxvideo",
    "/zx/sdcard/Camera02/202601/20260101120000/20260101120000.zxvideo",
    "/media/mmcblk0p1/Camera02/20260101120000.dat",
  ]) {
    assert.equal(recordingOf(row("CAM1", "20260101120000", { storage_path: p }))?.storagePath, undefined, p);
  }
});

test("/recordings: lists a drive's recordings in the same shape as before", async () => {
  const { handler } = setup({ rows: [driveRow("CAM1", "20260101120000")] });
  const { recordings } = JSON.parse((await get(handler, "/recordings/CAM1")).body);
  assert.deepEqual(Object.keys(recordings[0]).sort(), ["cipherId", "end", "frames", "name", "start", "trigger"]);
});

const HB3 = "T8030HB3TEST0001";
const noData = () => Object.assign(new Error("the station holds no recording"), { reason: "no-data" });

test("/recording: asks the SDK for a listed recording at the drive path its row names", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [driveRow("CAM1", "20260101120000")] });
  await get(handler, "/recordings/CAM1");
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 200);
  assert.deepEqual(calls.download, [
    { sn: "CAM1", recording: "20260101120000", cipherId: 0, storagePath: onVolume("hdd_data1", "20260101120000") },
  ]);
  assert.equal(calls.table, 1); // already listed: not read again
});

test("/recording: on a HomeBase 3, reads the station's list once when nothing was listed yet", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [driveRow("CAM1", "20260101120000", "hdd_data0")] });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.download[0].storagePath, onVolume("hdd_data0", "20260101120000"));
  assert.equal(calls.table, 1);
});

test("/recording: another station's camera reads no list, as before", async () => {
  const { handler, calls } = setup({ rows: [driveRow("CAM1", "20260101120000")] });
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 200);
  assert.equal(calls.table, 0);
  assert.deepEqual(Object.keys(calls.download[0]).sort(), ["cipherId", "recording", "sn"]);
});

test("/recording: an older recording of a drive camera is asked for in the same camera folder", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [driveRow("CAM1", "20260101120000")] });
  await get(handler, "/recording/CAM1/20251231235900.mp4");
  assert.equal(calls.download[0].storagePath, onVolume("hdd_data1", "20251231235900"));
});

test("/recording: a guessed drive path with nothing there is asked once more on internal storage", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", "20260101120000")],
    download: (sn, opts) => {
      if (opts.storagePath) throw noData();
      return { video: Buffer.from("old"), frames: 300 };
    },
  });
  const out = await get(handler, "/recording/CAM1/20251231235900.mp4");
  assert.equal(out.code, 200);
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [onVolume("hdd_data1", "20251231235900"), undefined],
  );
});

test("/recording: a listed drive recording with nothing there is not asked again elsewhere", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", "20260101120000")],
    download: () => {
      throw noData();
    },
  });
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 404);
  assert.equal(calls.download.length, 1);
});

test("/recording: a recording its row names on internal storage gets no path, next to drive rows", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [row("CAM1", "20260101080000"), driveRow("CAM1", "20260101120000", "hdd_data0")],
  });
  await get(handler, "/recording/CAM1/20260101080000.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [undefined, onVolume("hdd_data0", "20260101120000")],
  );
});

test("/recording: a camera whose newest row is back on internal storage is no longer guessed on the drive", async () => {
  let rows = [driveRow("CAM1", "20260101120000")];
  const { handler, calls } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recordings/CAM1");
  rows = [driveRow("CAM1", "20260102080000"), row("CAM1", "20260102120000")]; // the drive was taken out
  await get(handler, "/recordings/CAM1");
  await get(handler, "/recording/CAM1/20251231235900.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4"); // no longer listed: guessed nowhere
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [undefined, undefined],
  );
});

test("/recording: a camera with no row in the latest list keeps the drive folder it had", async () => {
  let rows = [driveRow("CAM1", "20260101120000")];
  const { handler, calls } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recordings/CAM1");
  rows = []; // a new day before the camera recorded anything
  await get(handler, "/recordings/CAM1");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.download[0].storagePath, onVolume("hdd_data1", "20260101120000"));
});

test("/recording: a failing list read is not repeated on every download, nor run twice at once", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: () => {
      throw new Error("station offline");
    },
  });
  await Promise.all([
    get(handler, "/recording/CAM1/20260101120000.mp4"),
    get(handler, "/recording/CAM2/20260101120000.mp4"),
  ]);
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.table, 1);
  assert.equal(calls.download.length, 3);
});

test("/recording: on internal storage the SDK gets no path, and the list is read only once", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [row("CAM1", "20260101120000")] });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(
    calls.download.map((c) => Object.keys(c).sort()),
    [
      ["cipherId", "recording", "sn"],
      ["cipherId", "recording", "sn"],
    ],
  );
  assert.equal(calls.table, 1);
});

test("archive: saves a drive's recording through the path its row names", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T19:00:00Z") });
  const { ctx, calls } = setup({
    rows: [driveRow("CAM1", "20260101120000")],
    env: { RECORDINGS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "rec-")) },
    modules: [createRecordingArchive],
  });
  await ctx.recordingArchiveSweep();
  assert.deepEqual(calls.download, [
    { sn: "CAM1", recording: "20260101120000", cipherId: 0, storagePath: onVolume("hdd_data1", "20260101120000") },
  ]);
});

test("archive: saves a recording its row names on internal storage with no path, next to drive rows", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T19:00:00Z") });
  const { ctx, calls } = setup({
    rows: [row("CAM1", "20260101080000"), driveRow("CAM1", "20260101120000")],
    env: { RECORDINGS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "rec-")) },
    modules: [createRecordingArchive],
  });
  await ctx.recordingArchiveSweep();
  assert.deepEqual(
    calls.download.map((c) => [c.recording, c.storagePath]),
    [
      ["20260101080000", undefined],
      ["20260101120000", onVolume("hdd_data1", "20260101120000")],
    ],
  );
});

// ── The snapshot a download goes by: its lifetime, its station, and shared reads ──────────────────────
const MIN = 60_000;
const settle = () => new Promise((r) => setImmediate(r));
const invalid = (m) => Object.assign(new Error(m), { reason: "invalid-recording" });
const timedOut = () => Object.assign(new Error("the station sent nothing within 20000 ms"), { reason: "no-data" });
const camRow = (sn, stamp, volume, camera) => row(sn, stamp, { storage_path: onVolume(volume, stamp, camera) });

test("snapshot: a drive put in later is followed once the snapshot is 5 minutes old, without a list request", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-02T12:00:00Z") });
  let rows = [row("CAM1", "20260102080000")];
  const { handler, calls } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  rows = [row("CAM1", "20260102080000"), driveRow("CAM1", "20260102115000", "hdd_data0")];
  t.mock.timers.tick(4 * MIN + 59_000);
  await get(handler, "/recording/CAM1/20260101120000.mp4"); // inside the 5 minutes: the old snapshot, no read
  assert.equal(calls.table, 1);
  t.mock.timers.tick(2_000);
  await get(handler, "/recording/CAM1/20260101120000.mp4"); // the old snapshot serves while the list is read
  await settle();
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.table, 2);
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [undefined, undefined, undefined, onVolume("hdd_data0", "20260101120000")],
  );
});

test("snapshot: a drive taken out is followed once the snapshot is 5 minutes old", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-02T12:00:00Z") });
  let rows = [driveRow("CAM1", "20260102080000")];
  const { handler, calls } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  rows = [driveRow("CAM1", "20260102080000"), row("CAM1", "20260102115000")];
  t.mock.timers.tick(5 * MIN + 1);
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  await settle();
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [onVolume("hdd_data1", "20260101120000"), onVolume("hdd_data1", "20260101120000"), undefined],
  );
});

test("snapshot: a camera moved to another channel is guessed in its new folder after the next read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-02T12:00:00Z") });
  let rows = [camRow("CAM1", "20260102080000", "hdd_data0", "Camera02")];
  const { handler, calls } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  rows = [camRow("CAM1", "20260102115000", "hdd_data0", "Camera05")];
  t.mock.timers.tick(5 * MIN + 1);
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  await settle();
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(calls.download.map((c) => c.storagePath).slice(1), [
    onVolume("hdd_data0", "20260101120000", "Camera02"),
    onVolume("hdd_data0", "20260101120000", "Camera05"),
  ]);
});

test("snapshot: a guess the SDK refuses for the camera's channel drops the folder and asks internal storage", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [camRow("CAM1", "20260102080000", "hdd_data0", "Camera02")],
    download: (sn, opts) => {
      if (opts.storagePath) throw invalid(`no recording named ${opts.recording} at ${opts.storagePath}`);
      return { video: Buffer.from("x"), frames: 300 };
    },
  });
  assert.equal((await get(handler, "/recording/CAM1/20260101120000.mp4")).code, 200);
  await get(handler, "/recording/CAM1/20260101110000.mp4");
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [onVolume("hdd_data0", "20260101120000", "Camera02"), undefined, undefined],
  );
});

test("snapshot: a camera moved to another station goes by that station's list only", async () => {
  const B = "T8030HB3TEST0002";
  const rowsOf = {
    [HB3]: [driveRow("CAM1", "20260102080000", "hdd_data1")],
    [B]: [row("CAM1", "20260102090000")],
  };
  const { handler, calls, devices } = setup({ stationSn: HB3, rows: (station) => rowsOf[station] });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  devices.find((d) => d.sn === "CAM1").stationSn = B;
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(calls.tableOf, [HB3, B]);
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [onVolume("hdd_data1", "20260101120000"), undefined],
  );
});

test("snapshot: lists and downloads asked at once share one read of the station", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: async () => (await gate, [driveRow("CAM1", "20260102080000"), driveRow("CAM2", "20260102081000")]),
  });
  const asked = [
    get(handler, "/recordings/CAM1"),
    get(handler, "/recordings/CAM2"),
    get(handler, "/recording/CAM1/20260102080000.mp4"),
    get(handler, "/recording/CAM2/20260101120000.mp4"),
  ];
  await new Promise((r) => setImmediate(r));
  release();
  const out = await Promise.all(asked);
  assert.deepEqual(
    out.map((o) => o.code),
    [200, 200, 200, 200],
  );
  assert.equal(calls.table, 1);
  assert.equal(calls.download.find((c) => c.sn === "CAM2").storagePath, onVolume("hdd_data1", "20260101120000"));
});

test("fallback: a guess that timed out is not asked again elsewhere, so no late frame can join another transfer", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", "20260102080000")],
    download: () => {
      throw timedOut();
    },
  });
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 404);
  assert.equal(calls.download.length, 1);
});

test("fallback: after internal storage held an older recording, older ones are asked there first", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", "20260102080000")],
    download: (sn, opts) => {
      if (opts.storagePath) throw noData();
      return { video: Buffer.from("x"), frames: 300 };
    },
  });
  await get(handler, "/recording/CAM1/20251231120000.mp4"); // drive, then internal
  await get(handler, "/recording/CAM1/20251230120000.mp4"); // internal at once
  await get(handler, "/recording/CAM1/20260101120000.mp4"); // newer: drive first again
  assert.deepEqual(
    calls.download.map((c) => [c.recording, c.storagePath]),
    [
      ["20251231120000", onVolume("hdd_data1", "20251231120000")],
      ["20251231120000", undefined],
      ["20251230120000", undefined],
      ["20260101120000", onVolume("hdd_data1", "20260101120000")],
      ["20260101120000", undefined],
    ],
  );
});

test("archive: a queued recording takes the drive path the station names now, and keeps its attempts", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-01-01T19:00:00Z") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-"));
  const queued = {
    deviceSn: "CAM1",
    name: "20260101120000",
    cipherId: 0,
    start: "2026-01-01T18:00:00.000Z",
    end: "2026-01-01T18:00:59.000Z",
  };
  fs.writeFileSync(path.join(dir, ".queue.json"), JSON.stringify([{ rec: queued, attempts: 2 }]));
  const { ctx, calls } = setup({
    rows: [driveRow("CAM1", "20260101120000")],
    env: { RECORDINGS_DIR: dir },
    modules: [createRecordingArchive],
    download: () => {
      throw noData();
    },
  });
  ctx.startRecordingArchive();
  await ctx.recordingArchiveSweep();
  clearInterval(ctx.state.timers.recordings);
  assert.deepEqual(calls.download[0].storagePath, onVolume("hdd_data1", "20260101120000"));
  assert.equal(calls.download.length, 1); // its third failure: given up
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".queue.json"), "utf8")), []);
});

test("archive: a queue file's path that is not a drive recording path is dropped", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-01-02T07:00:00Z") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-"));
  const rec = {
    deviceSn: "CAM1",
    name: "20260101120000",
    cipherId: 0,
    start: "2026-01-01T18:00:00.000Z",
    end: "2026-01-01T18:00:59.000Z",
    storagePath: "/zx/hdd_data0/Camera02/202601/../../etc/20260101120000.zxvideo",
  };
  fs.writeFileSync(path.join(dir, ".queue.json"), JSON.stringify([{ rec, attempts: 0 }]));
  const { ctx, calls } = setup({ rows: [], env: { RECORDINGS_DIR: dir }, modules: [createRecordingArchive] });
  ctx.startRecordingArchive();
  await ctx.recordingArchiveSweep();
  clearInterval(ctx.state.timers.recordings);
  assert.deepEqual(Object.keys(calls.download[0]).sort(), ["cipherId", "recording", "sn"]);
});

test("snapshot: a list with recordings and none on a drive drops every camera's drive folder", async () => {
  let rows = [driveRow("CAM1", "20260102080000"), driveRow("CAM2", "20260102081000")];
  const { handler, calls, ctx } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recordings/CAM1");
  rows = [row("CAM1", "20260102120000")]; // the drive is out; CAM2 has recorded nothing since
  await ctx.stationRecordings(HB3);
  await get(handler, "/recording/CAM2/20260101120000.mp4");
  assert.deepEqual(Object.keys(calls.download[0]).sort(), ["cipherId", "recording", "sn"]);
});

test("snapshot: an empty list keeps the drive folders it had", async () => {
  let rows = [driveRow("CAM1", "20260102080000")];
  const { handler, calls, ctx } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recordings/CAM1");
  rows = [];
  await ctx.stationRecordings(HB3);
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.download[0].storagePath, onVolume("hdd_data1", "20260101120000"));
});

test("fallback: asked internal first, a drive guess refused for the channel drops the folder and answers 404", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [camRow("CAM1", "20260102080000", "hdd_data0", "Camera02")],
    download: (sn, opts) => {
      if (opts.storagePath && opts.recording === "20251231120000") throw noData();
      if (opts.storagePath) throw invalid(`no recording named ${opts.recording} at ${opts.storagePath}`);
      if (opts.recording === "20251231120000") return { video: Buffer.from("x"), frames: 300 };
      throw noData();
    },
  });
  await get(handler, "/recording/CAM1/20251231120000.mp4"); // drive held nothing, internal did
  assert.equal((await get(handler, "/recording/CAM1/20251230120000.mp4")).code, 404); // internal, then refused
  await get(handler, "/recording/CAM1/20251229120000.mp4"); // folder dropped: internal only
  assert.deepEqual(
    calls.download.slice(2).map((c) => [c.recording, c.storagePath]),
    [
      ["20251230120000", undefined],
      ["20251230120000", onVolume("hdd_data0", "20251230120000", "Camera02")],
      ["20251229120000", undefined],
    ],
  );
});

test("snapshot: two rows naming one recording on different volumes: the list and the download agree", async () => {
  const first = onVolume("hdd_data0", "20260102080000");
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", "20260102080000", "hdd_data0"), driveRow("CAM1", "20260102080000", "hdd_data1")],
  });
  await get(handler, "/recording/CAM1/20260102080000.mp4");
  assert.equal(calls.download[0].storagePath, first);
});

test("snapshot: a station other than a HomeBase 3 gets no path even after its list was read", async () => {
  const { handler, calls } = setup({ rows: [driveRow("CAM1", "20260101120000")] });
  await get(handler, "/recordings/CAM1");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(Object.keys(calls.download[0]).sort(), ["cipherId", "recording", "sn"]);
  assert.equal(calls.table, 1);
});

test("archive: a queue file's drive path for another recording is dropped", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-01-02T07:00:00Z") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-"));
  const rec = {
    deviceSn: "CAM1",
    name: "20260101120000",
    cipherId: 0,
    start: "2026-01-01T18:00:00.000Z",
    end: "2026-01-01T18:00:59.000Z",
    storagePath: onVolume("hdd_data0", "20260101110000"),
  };
  fs.writeFileSync(path.join(dir, ".queue.json"), JSON.stringify([{ rec, attempts: 0 }]));
  const { ctx, calls } = setup({ rows: [], env: { RECORDINGS_DIR: dir }, modules: [createRecordingArchive] });
  ctx.startRecordingArchive();
  await ctx.recordingArchiveSweep();
  clearInterval(ctx.state.timers.recordings);
  assert.deepEqual(Object.keys(calls.download[0]).sort(), ["cipherId", "recording", "sn"]);
});

/** CAM1 has no recording today; CAM2 has one on the drive. The day before, CAM1 has one on each storage. */
const earlierDay = (over = {}) =>
  setup({
    stationSn: HB3,
    rows: [driveRow("CAM2", "20260103120000")],
    history: () => [camRow("CAM1", "20260102120000", "hdd_data0", "Camera01"), row("CAM1", "20260102130000")],
    ...over,
  });

test("earlier day: a listed recording is asked for where its row names it, with no row of its camera today", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-04T05:30:00Z") });
  const { handler, calls } = earlierDay();
  await get(handler, "/recordings/CAM1?day=2026-01-02");
  await get(handler, "/recording/CAM1/20260102120000.mp4");
  t.mock.timers.tick(45 * MIN); // the day's list is no longer served again
  await get(handler, "/recordings/CAM2?day=2026-01-01");
  await get(handler, "/recording/CAM1/20260102120000.mp4");
  const onDrive = onVolume("hdd_data0", "20260102120000", "Camera01");
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [onDrive, onDrive],
  );
});

test("earlier day: a recording listed on internal storage is not guessed on the drive", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-04T05:30:00Z") });
  const { handler, calls } = earlierDay({ rows: [driveRow("CAM1", "20260103120000")] });
  await get(handler, "/recordings/CAM1?day=2026-01-02");
  await get(handler, "/recording/CAM1/20260102130000.mp4");
  assert.equal(calls.download.length, 1);
  assert.equal(calls.download[0].storagePath, undefined);
});

test("earlier day: a recording of a day not listed yet is found through that day's list, read once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-04T05:30:00Z") });
  const history = [];
  const { handler, calls } = earlierDay({
    history: (...args) => {
      history.push(args);
      return [
        camRow("CAM1", "20260102120000", "hdd_data0", "Camera01"),
        camRow("CAM1", "20260102140000", "hdd_data0", "Camera01"),
      ];
    },
    download: (sn, opts) => {
      if (!opts.storagePath) throw noData();
      return { video: Buffer.from("x"), frames: 300 };
    },
  });
  assert.equal((await get(handler, "/recording/CAM1/20260102120000.mp4")).code, 200);
  assert.equal((await get(handler, "/recording/CAM1/20260102140000.mp4")).code, 200);
  assert.equal((await get(handler, "/recording/CAM1/20260102150000.mp4")).code, 404); // on no list
  assert.equal(history.length, 1);
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [
      undefined,
      onVolume("hdd_data0", "20260102120000", "Camera01"),
      onVolume("hdd_data0", "20260102140000", "Camera01"),
      undefined,
    ],
  );
});

test("earlier day: a clip the station doesn't hold answers 404 when its day can't be listed, and today's is not looked up", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-04T05:30:00Z") });
  let reads = 0;
  const { handler } = earlierDay({
    history: () => {
      reads++;
      throw new Error("busy");
    },
    download: () => {
      throw noData();
    },
  });
  assert.equal((await get(handler, "/recording/CAM1/20260102120000.mp4")).code, 404);
  assert.equal(reads, 1);
  assert.equal((await get(handler, "/recording/CAM1/20260103130000.mp4")).code, 404); // today in the station's zone
  assert.equal(reads, 1);
});
