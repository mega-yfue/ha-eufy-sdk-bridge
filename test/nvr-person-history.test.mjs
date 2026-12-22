// Created with Codex
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createState } from "../src/state.mjs";
import { loadConfig } from "../src/config.mjs";
import { createWsServer } from "../src/ws-server.mjs";
const station = "T8N00EXAMPLE0000",
  camera = "T8E00EXAMPLE0001",
  other = "T8P00EXAMPLE0002";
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
    { sn: camera, model: "T8E00", name: "PoE Cam S4", category: "camera", stationSn: station },
    { sn: other, model: "T8P00", name: "PoE Cam E40", category: "camera", stationSn: station },
  ];
  const calls = [];
  const ctx = {
    ...loadConfig({ EUFY_NVR_PERSON_HISTORY: enabled ? "1" : "0" }),
    state: createState(),
    dbg() {},
    withDbLock: (fn) => fn(),
    eufy: {
      getDevices: async () => devices,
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
test("I reject ambiguous links and unknown faces", async () => {
  const { request, rows } = setup();
  rows.record_crop_picture_info.push(
    { device_sn: camera, record_id: 101, person_id: 27, detection_type: 2 },
    { device_sn: other, record_id: 103, person_id: 19, detection_type: 2 },
  );
  assert.ok((await request()).records.every((r) => !r.personName));
  rows.record_crop_picture_info.pop();
  rows.record_crop_picture_info.pop();
  rows.person_basic_info[0].name = "stranger123";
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
  devices[0].model = "T8030";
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
test("I do not publish stale data after logout or a camera move, and recover after a timeout", async () => {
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
    ctx.eufy.readStationTable = read;
    assert.equal((await request()).records[0].personName, "Sample");
  }
});
test("I keep overlapping camera requests separate in both completion orders", async () => {
  for (const first of [0, 1]) {
    const { request, ctx } = setup();
    const read = ctx.eufy.readStationTable;
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    let n = 0;
    ctx.eufy.readStationTable = async (sn, table) => {
      if (table === "history_record_info") await gates[n++].promise;
      return read(sn, table);
    };
    const calls = [request(camera), request(other)];
    gates[first].resolve();
    await calls[first];
    gates[1 - first].resolve();
    const results = await Promise.all(calls);
    assert.deepEqual(
      results.map((r) => r.records[0].personName),
      ["Sample", "Elsewhere"],
    );
  }
});
