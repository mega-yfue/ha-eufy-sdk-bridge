// `device.personHistory`: the people a station recognised in its recordings, read from its three tables.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createState } from "../src/state.mjs";
import { loadConfig } from "../src/config.mjs";
import { createPersonHistory } from "../src/nvr-person-history.mjs";
import { createWsServer } from "../src/ws-server.mjs";

const STATION = "T8N00EXAMPLE0000";
const CAMERA = "T8E00EXAMPLE0001";
const OTHER = "T8P10EXAMPLE0002";
const TABLES = ["history_record_info", "record_crop_picture_info", "person_basic_info"];

function setup({ env = { EUFY_NVR_PERSON_HISTORY: "1" }, faces = "true" } = {}) {
  const recording = (record_id, device_sn) => ({
    station_sn: STATION,
    device_sn,
    record_id,
    start_time: "2026-01-03 10:11:12",
    time_zone: "+0100",
    trigger_type: 4,
    storage_path: "private",
  });
  const rows = {
    history_record_info: [recording(101, CAMERA), recording(102, OTHER), recording(103, CAMERA)],
    record_crop_picture_info: [
      { device_sn: CAMERA, record_id: 101, person_id: 19, detection_type: 2, crop_path: "private" },
      { payload: { device_sn: OTHER, record_id: "102", person_id: "27", detection_type: "2" } },
    ],
    person_basic_info: [
      { person_id: 19, name: "Sample" },
      { person_id: 27, name: "Elsewhere" },
    ],
  };
  const devices = {
    [STATION]: { capabilities: ["storage"], stationSn: STATION, thingValue: () => faces },
    [CAMERA]: { capabilities: ["camera"], stationSn: STATION },
    [OTHER]: { capabilities: ["camera"], stationSn: STATION },
  };
  const calls = [];
  const recovered = [];
  const ctx = {
    ...loadConfig(env),
    state: createState(),
    withDbLock: (fn) => fn(),
    maybeRecoverSession: (e) => recovered.push(e.name),
    eufy: {
      getDevice: async (sn) => {
        if (!devices[sn]) throw new Error(`no device ${sn}`);
        return { ...devices[sn], describe: () => devices[sn] };
      },
      readStationTable: async (sn, table) => {
        assert.equal(sn, STATION);
        calls.push(table);
        return rows[table];
      },
    },
  };
  ctx.state.flags.ready = true;
  Object.assign(ctx, createPersonHistory(ctx));
  const { handleMessage } = createWsServer(ctx, http.createServer());
  const request = async (sn = CAMERA) => {
    const replies = [];
    await handleMessage(
      { readyState: 1, OPEN: 1, send: (s) => replies.push(JSON.parse(s)) },
      Buffer.from(JSON.stringify({ id: 1, cmd: "device.personHistory", sn })),
    );
    return replies[0];
  };
  const names = async (sn) => Object.fromEntries((await request(sn)).records.map((r) => [r.recordId, r.personName]));
  return { request, names, ctx, rows, calls, recovered };
}

test("a camera gets its own recordings, named where a face was recognised, and nothing else of the rows", async () => {
  const { request } = setup();
  const at = { startTime: "2026-01-03 10:11:12", timeZone: "+0100" };
  assert.deepEqual(await request(), {
    id: 1,
    ok: true,
    records: [
      { recordId: "101", ...at, personName: "Sample" },
      { recordId: "103", ...at },
    ],
  });
});

test("a recording stays unnamed unless every face in it is one named person", async () => {
  const face = (over) => ({ device_sn: CAMERA, record_id: 101, person_id: 19, detection_type: 2, ...over });
  for (const [why, change] of [
    ["two people", (rows) => rows.record_crop_picture_info.push(face({ person_id: 27 }))],
    ["a face of another camera", (rows) => rows.record_crop_picture_info.push(face({ device_sn: OTHER }))],
    ["a crop that is not a face", (rows) => rows.record_crop_picture_info.push(face({ detection_type: 1 }))],
    ["an unmatched face", (rows) => (rows.record_crop_picture_info = [face({ person_id: -1 })])],
    ["two profiles with one id", (rows) => rows.person_basic_info.push({ person_id: 19, name: "Second" })],
    ["an unnamed profile", (rows) => (rows.person_basic_info[0].name = "stranger123")],
    ["an unnamed profile with a time", (rows) => (rows.person_basic_info[0].name = "stranger_1700000000000")],
    ["a profile without a name", (rows) => delete rows.person_basic_info[0].name],
  ]) {
    const { names, rows } = setup();
    change(rows);
    assert.deepEqual(await names(), { 101: undefined, 103: undefined }, why);
  }
  const { names, rows } = setup();
  rows.record_crop_picture_info.push(face());
  assert.equal((await names())[101], "Sample", "two faces of the same person");
});

test("a recording is left out when its id is not unique, or it is not a person recording of this station", async () => {
  const { names, rows } = setup();
  const [first, , third] = rows.history_record_info;
  rows.history_record_info.push(
    { ...third, device_sn: OTHER },
    { ...first, record_id: 104, trigger_type: 2 },
    { ...first, record_id: 105, station_sn: "T8N00EXAMPLE0009" },
    { ...first, record_id: 0 },
  );
  assert.deepEqual(await names(), { 101: "Sample" });
});

test("nothing is read when it is off, signed out, or for a device that has no person history", async () => {
  const off = setup({ env: {} });
  assert.equal((await off.request()).ok, false);
  const noFaces = setup({ faces: "false" });
  assert.equal((await noFaces.request()).ok, false);
  const on = setup();
  for (const sn of [STATION, "T8E00EXAMPLE0404", ""]) assert.equal((await on.request(sn)).ok, false);
  on.ctx.state.flags.ready = false;
  assert.equal((await on.request()).ok, false);
  assert.deepEqual([...off.calls, ...noFaces.calls, ...on.calls], []);
});

test("the face tables are not read when the station has no person recording", async () => {
  const { request, rows, calls } = setup();
  rows.history_record_info = [];
  assert.deepEqual((await request()).records, []);
  assert.deepEqual(calls, TABLES.slice(0, 1));
});

test("one station read answers all of its cameras for 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { names, calls } = setup();
  const both = await Promise.all([names(OTHER), names(CAMERA)]);
  assert.deepEqual(both, [{ 102: "Elsewhere" }, { 101: "Sample", 103: undefined }]);
  t.mock.timers.tick(29_999);
  await names(OTHER);
  assert.deepEqual(calls, TABLES);
  t.mock.timers.tick(1);
  await names(OTHER);
  assert.equal(calls.length, 2 * TABLES.length);
});

test("a failed read holds off every camera for a minute and is logged once per streak", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const warn = t.mock.method(console, "warn", () => {});
  const { request, ctx, recovered } = setup();
  const read = ctx.eufy.readStationTable;
  let attempts = 0;
  const failing = async () => {
    attempts++;
    t.mock.timers.tick(40_000); // a slow failure must not eat into the wait after it
    throw Object.assign(new Error("private timeout"), { name: "SessionExpiredError" });
  };
  ctx.eufy.readStationTable = failing;
  const reply = await request();
  assert.equal(reply.ok, false);
  assert.doesNotMatch(reply.error, /private/);
  t.mock.timers.tick(59_999);
  assert.equal((await request(OTHER)).ok, false);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  assert.equal((await request(OTHER)).ok, false);
  assert.equal(attempts, 2);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(recovered, ["SessionExpiredError", "SessionExpiredError"]);

  t.mock.timers.tick(60_000);
  ctx.eufy.readStationTable = read;
  assert.equal((await request()).ok, true);
  t.mock.timers.tick(30_000);
  ctx.eufy.readStationTable = failing;
  assert.equal((await request()).ok, false);
  assert.equal(warn.mock.callCount(), 2, "a new streak is logged again");
});
