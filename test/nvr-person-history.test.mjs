import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createState } from "../src/state.mjs";
import { loadConfig } from "../src/config.mjs";
import { createWsServer } from "../src/ws-server.mjs";
const station = "T8N00EXAMPLE0000",
  camera = "T8E00EXAMPLE0001",
  other = "T8P10EXAMPLE0002";
function setup(enabled = true) {
  const rows = {
    history_record_info: [camera, other, camera].map((device_sn, i) => ({
      station_sn: station,
      device_sn,
      record_id: 101 + i,
      start_time: "2026-01-03 10:11:12",
      time_zone: "+0100",
      trigger_type: 4,
      storage_path: "private",
    })),
    record_crop_picture_info: [
      { device_sn: camera, record_id: 101, person_id: 19, detection_type: 2, crop_path: "private" },
      { device_sn: other, record_id: 102, person_id: 27, detection_type: 2 },
    ],
    person_basic_info: [
      { person_id: 19, name: "Sample" },
      { person_id: 27, name: "Elsewhere" },
    ],
  };
  const devices = [
    { sn: station, model: "T8N00", name: "NVR", category: "station" },
    {
      sn: camera,
      model: "T8E00",
      name: "PoE Cam S4",
      category: "camera",
      capabilities: ["camera"],
      stationSn: station,
    },
    {
      sn: other,
      model: "T8P10",
      name: "PoE Cam E41",
      category: "camera",
      capabilities: ["camera"],
      stationSn: station,
    },
  ];
  const calls = [];
  const ctx = {
    ...loadConfig({ EUFY_NVR_PERSON_HISTORY: enabled ? "1" : "0" }),
    state: createState(),
    dbg() {},
    withDbLock: (fn) => fn(),
    eufy: {
      familiarFacesOf: () => true,
      getDevice: async (sn) => {
        const device = devices.find((d) => d.sn === sn);
        return { ...device, describe: () => device };
      },
      readStationTable: async (sn, table) => {
        assert.equal(sn, station);
        calls.push(table);
        return rows[table];
      },
    },
  };
  ctx.state.flags.ready = true;
  const { handleMessage } = createWsServer(ctx, http.createServer());
  const request = async (sn = camera) => {
    const replies = [];
    await handleMessage(
      { readyState: 1, OPEN: 1, send: (s) => replies.push(JSON.parse(s)) },
      Buffer.from(JSON.stringify({ id: 1, cmd: "device.personHistory", sn })),
    );
    return replies[0];
  };
  return { request, ctx, rows, calls, devices };
}
test("I can read T8N00 person history without a push or clip support", async () => {
  const { request } = setup();
  const reply = await request();
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(
    reply.records.map((r) => [r.recordId, r.personName]),
    [
      ["101", "Sample"],
      ["103", undefined],
    ],
  );
  assert.doesNotMatch(JSON.stringify(reply), /private|Elsewhere|personDetected/);
});
test("I reject ambiguous links and unknown faces", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { request, rows } = setup();
  rows.record_crop_picture_info.push(
    { device_sn: camera, record_id: 101, person_id: 27, detection_type: 2 },
    { device_sn: other, record_id: 103, person_id: 19, detection_type: 2 },
  );
  assert.ok((await request()).records.every((r) => !r.personName));
  rows.record_crop_picture_info.pop();
  rows.record_crop_picture_info.pop();
  rows.person_basic_info[0].name = "stranger123";
  t.mock.timers.tick(30_000);
  assert.ok((await request()).records.every((r) => !r.personName));
});
test("I make no station read by default, while signed out or for a different station type", async () => {
  const disabled = setup(false);
  assert.equal((await disabled.request()).ok, false);
  assert.equal(disabled.calls.length, 0);
  const { ctx, request, calls, devices } = setup();
  ctx.state.flags.ready = false;
  assert.equal((await request()).ok, false);
  ctx.state.flags.ready = true;
  ctx.eufy.familiarFacesOf = () => false;
  assert.equal((await request()).ok, false);
  assert.equal(calls.length, 0);
});
test("I omit duplicate recording keys and duplicate roster identities", async () => {
  const { rows, request } = setup();
  rows.history_record_info.push({ ...rows.history_record_info[2], device_sn: other });
  rows.person_basic_info.push({ person_id: 19, name: "Second" });
  const r = await request();
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].personName, undefined);
});
test("I do not publish stale data after logout or a camera move, and recover after a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const change of ["logout", "move", "timeout"]) {
    const { ctx, request, devices } = setup();
    const read = ctx.eufy.readStationTable;
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    ctx.eufy.readStationTable = async (sn, table) => {
      if (table === "person_basic_info") {
        started.resolve();
        await release.promise;
      }
      return read(sn, table);
    };
    const pending = request();
    await started.promise;
    if (change === "logout") ctx.state.flags.ready = false;
    if (change === "move") devices[1].stationSn = "other";
    if (change === "timeout") release.reject(Error("private timeout"));
    else release.resolve();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /Sample|private/);
    ctx.state.flags.ready = true;
    devices[1].stationSn = station;
    if (change === "timeout") {
      const retry = await request();
      assert.equal(retry.ok, false);
      t.mock.timers.tick(60_000);
    }
    ctx.eufy.readStationTable = read;
    assert.equal((await request()).records[0].personName, "Sample");
  }
});
test("two camera orders share one station read and keep their own results", async () => {
  for (const order of [
    [camera, other],
    [other, camera],
  ]) {
    const { request, calls } = setup();
    const results = await Promise.all(order.map(request));
    assert.deepEqual(
      results.map((r) => r.records[0].personName),
      order.map((sn) => (sn === camera ? "Sample" : "Elsewhere")),
    );
    await request();
    assert.deepEqual(calls, ["history_record_info", "record_crop_picture_info", "person_basic_info"]);
  }
});

test("slow reads retain their full TTL and failures back off across cameras", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const warnings = t.mock.method(console, "warn", () => {});
  const { ctx, request, calls } = setup();
  const read = ctx.eufy.readStationTable;
  let attempts = 0;
  let fail = true;
  ctx.eufy.readStationTable = async (...args) => {
    if (args[1] === "history_record_info") {
      attempts++;
      t.mock.timers.tick(40_000);
      if (fail) throw new Error("synthetic read timeout");
    }
    return read(...args);
  };
  assert.equal((await request()).ok, false);
  t.mock.timers.tick(59_999);
  assert.equal((await request(other)).ok, false);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  assert.equal((await request(other)).ok, false);
  assert.equal(attempts, 2);
  assert.equal(warnings.mock.callCount(), 1);
  assert.ok(warnings.mock.calls[0].arguments.includes("synthetic read timeout"));
  t.mock.timers.tick(60_000);
  fail = false;
  assert.equal((await request()).ok, true);
  t.mock.timers.tick(29_999);
  assert.equal((await request(other)).ok, true);
  assert.equal(calls.length, 3);
  t.mock.timers.tick(1);
  fail = true;
  assert.equal((await request()).ok, false);
  assert.equal(warnings.mock.callCount(), 2);
});
