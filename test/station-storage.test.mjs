// A HomeBase 3's storage figures become station properties (bridge#238): read with the SDK's
// readStationStorage, merged into the station's state and property manifest, and broadcast when they move.
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createDeviceView } from "../src/device-view.mjs";
import { createStationStorage, storageProperties } from "../src/station-storage.mjs";

const env = { EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw" };
const DRIVE = {
  drive: {
    sizeMiB: 953869,
    videoSizeMiB: 899752,
    videoUsedMiB: 800489,
    health: 0,
    type: 1,
  },
  driveStatus: 1,
};
const INTERNAL = { internal: { sizeMB: 16000, videoSizeMB: 10535, videoUsedMB: 9422, health: 0 } };
const DRIVE_NAMES = ["driveSize", "driveUsed", "driveFree", "driveUsedPercent", "driveHealth", "driveType"];
const INTERNAL_NAMES = [
  "internalStorageSize",
  "internalStorageUsed",
  "internalStorageFree",
  "internalStorageUsedPercent",
  "internalStorageHealth",
];

/** The module on a bridge that has listed its devices once, as the boot does before the first read. */
async function setup({ read = async () => DRIVE, devices, sdk = true, vars = {} } = {}) {
  const calls = [];
  const sent = [];
  const eufy = {
    getDevices: async () =>
      devices ?? [
        { sn: "HB3A", model: "T8030" },
        { sn: "CAM1", model: "T8160", stationSn: "HB3A" },
        { sn: "HB2A", model: "T8010" },
      ],
  };
  if (sdk)
    eufy.readStationStorage = async (sn) => {
      calls.push(sn);
      return read(sn);
    };
  const ctx = {
    cfg: loadConfig({ ...env, ...vars }).cfg,
    eufy,
    state: createState(),
    broadcast: (msg) => sent.push(msg),
  };
  Object.assign(ctx, createStationStorage(ctx), createDeviceView(ctx));
  await ctx.deviceList();
  return { ctx, calls, sent };
}

/** A station Device as the view reads it: no SDK properties of its own unless given. */
const station = (sn, model, properties = []) => ({
  sn,
  properties,
  getProperties: () => Object.fromEntries(properties.map((p) => [p.name, { value: p.value }])),
  describe: () => ({ sn, model, details: [] }),
});

test("storageProperties: each storage's size, free as the app counts it, used, percent used and health, and the drive's type and status", () => {
  const drive = {
    driveSize: 953869,
    driveFree: 99263,
    driveUsed: 854606,
    driveUsedPercent: 89.6,
    driveHealth: 0,
    driveType: 1,
    driveStatus: 1,
  };
  const internal = {
    internalStorageSize: 16000,
    internalStorageFree: 1113,
    internalStorageUsed: 14887,
    internalStorageUsedPercent: 93,
    internalStorageHealth: 0,
  };
  assert.deepEqual(storageProperties(DRIVE), drive);
  assert.deepEqual(storageProperties(INTERNAL), internal);
  assert.deepEqual(storageProperties({ ...INTERNAL, ...DRIVE }), { ...internal, ...drive });
});

test("storageProperties: leaves out health and type when the SDK doesn't read them", () => {
  const drive = { sizeMiB: 953869, videoSizeMiB: 899752, videoUsedMiB: 800489 };
  assert.deepEqual(Object.keys(storageProperties({ drive })), DRIVE_NAMES.slice(0, 4));
});

test("storageProperties: only the size from an area larger than the storage, or more recorded than the area", () => {
  for (const [videoSizeMiB, videoUsedMiB] of [
    [150, 60],
    [50, 60],
  ])
    assert.deepEqual(storageProperties({ drive: { sizeMiB: 100, videoSizeMiB, videoUsedMiB } }), { driveSize: 100 });
});

test("poll: reads only HomeBase 3 stations, and the station's state carries the drive figures", async () => {
  const { ctx, calls } = await setup();
  await ctx.pollStationStorage();
  assert.deepEqual(calls, ["HB3A"]);
  assert.deepEqual(ctx.propertyState(station("HB3A", "T8030")), {
    driveSize: 953869,
    driveFree: 99263,
    driveUsed: 854606,
    driveUsedPercent: 89.6,
    driveHealth: 0,
    driveType: 1,
    driveStatus: 1,
  });
  assert.deepEqual(ctx.propertyState(station("HB2A", "T8010")), {});
});

test("poll: reads the stations one after another", async () => {
  let open = 0;
  let most = 0;
  const { ctx, calls } = await setup({
    devices: [
      { sn: "HB3A", model: "T8030" },
      { sn: "HB3B", model: "T8030" },
    ],
    read: async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 5));
      open--;
      return DRIVE;
    },
  });
  await ctx.pollStationStorage();
  assert.deepEqual(calls, ["HB3A", "HB3B"]);
  assert.equal(most, 1);
});

test("poll: one asked for while another is going joins it", async () => {
  const { ctx, calls } = await setup();
  await Promise.all([ctx.pollStationStorage(), ctx.pollStationStorage()]);
  assert.deepEqual(calls, ["HB3A"]);
});

test("specs: a HomeBase 3 declares its storage properties before the first read, reported once read", async () => {
  const { ctx } = await setup({ read: async () => ({ ...INTERNAL, ...DRIVE }) });
  const before = ctx.propertySpecs(station("HB3A", "T8030"));
  assert.deepEqual(
    before.map((p) => [p.name, p.type, p.unit, p.kind, p.writable, p.reported]),
    [
      ["internalStorageSize", "number", "MB", "megabytes", false, undefined],
      ["internalStorageUsed", "number", "MB", "megabytes", false, undefined],
      ["internalStorageFree", "number", "MB", "megabytes", false, undefined],
      ["internalStorageUsedPercent", "number", "%", "percent", false, undefined],
      ["internalStorageHealth", "enum", undefined, "enum", false, undefined],
      ["driveSize", "number", "MiB", "megabytes", false, undefined],
      ["driveUsed", "number", "MiB", "megabytes", false, undefined],
      ["driveFree", "number", "MiB", "megabytes", false, undefined],
      ["driveUsedPercent", "number", "%", "percent", false, undefined],
      ["driveHealth", "enum", undefined, "enum", false, undefined],
      ["driveStatus", "enum", undefined, "enum", false, undefined],
      ["driveType", "enum", undefined, "enum", false, undefined],
    ],
  );
  const labels = Object.fromEntries(before.filter((p) => p.enumValues).map((p) => [p.name, p.enumValues]));
  const health = { 0: "Normal", 1: "Warning", 2: "Critical", 3: "Bad" };
  assert.deepEqual(labels, {
    internalStorageHealth: health,
    driveHealth: health,
    driveStatus: {
      0: "No drive",
      1: "Ready",
      2: "Formatting",
      3: "Not partitioned",
      4: "Not a eufy drive",
      5: "Not formatted",
      6: "Another user's drive",
      7: "Bad",
      8: "Waiting for network",
      9: "Partitioned",
      10: "Mounting",
    },
    driveType: { 1: "SSD", 2: "HDD", 3: "eMMC", 4: "USB drive" },
  });
  await ctx.pollStationStorage();
  assert.deepEqual(
    ctx.propertySpecs(station("HB3A", "T8030")).map((p) => p.reported),
    Array(12).fill(true),
  );
  assert.deepEqual(ctx.propertySpecs(station("HB2A", "T8010")), []);
});

test("a station with no drive says so beside its internal storage, with the drive's six reported false", async () => {
  const { ctx } = await setup({ read: async () => ({ ...INTERNAL, driveStatus: 0 }) });
  await ctx.pollStationStorage();
  const state = ctx.propertyState(station("HB3A", "T8030"));
  assert.equal(state.driveStatus, 0);
  assert.deepEqual(Object.keys(state), ["driveStatus", ...INTERNAL_NAMES]);
  assert.deepEqual(
    ctx.propertySpecs(station("HB3A", "T8030")).map((p) => [p.name, p.reported]),
    [
      ...INTERNAL_NAMES.map((n) => [n, true]),
      ...DRIVE_NAMES.slice(0, 5).map((n) => [n, false]),
      ["driveStatus", true],
      ["driveType", false],
    ],
  );
});

test("an SDK that reads the drive alone leaves the internal storage's five unreported", async () => {
  const { ctx } = await setup();
  await ctx.pollStationStorage();
  assert.deepEqual(
    ctx.propertySpecs(station("HB3A", "T8030")).map((p) => [p.name, p.reported]),
    [
      ...INTERNAL_NAMES.map((n) => [n, false]),
      ...DRIVE_NAMES.slice(0, 5).map((n) => [n, true]),
      ["driveStatus", true],
      ["driveType", true],
    ],
  );
});

test("a size-only read reports the size and leaves the rest unreported", async () => {
  const { ctx } = await setup({ read: async () => ({ drive: { sizeMiB: 100, videoSizeMiB: 150, videoUsedMiB: 60 } }) });
  await ctx.pollStationStorage();
  assert.deepEqual(
    ctx
      .propertySpecs(station("HB3A", "T8030"))
      .filter((p) => p.reported)
      .map((p) => p.name),
    ["driveSize"],
  );
});

test("broadcasts propertyChanged for each figure that moved, and nothing when none did", async () => {
  let report = DRIVE;
  const { ctx, sent } = await setup({ read: async () => report });
  await ctx.pollStationStorage();
  assert.equal(sent.length, 7);
  sent.length = 0;
  await ctx.pollStationStorage();
  assert.deepEqual(sent, []);
  report = { ...DRIVE, drive: { ...DRIVE.drive, videoUsedMiB: 800589 } };
  await ctx.pollStationStorage();
  assert.deepEqual(sent, [
    { event: "propertyChanged", deviceSn: "HB3A", property: "driveUsed", value: 854706 },
    { event: "propertyChanged", deviceSn: "HB3A", property: "driveFree", value: 99163 },
  ]);
  sent.length = 0;
  report = { driveStatus: 0 }; // the drive was taken out
  await ctx.pollStationStorage();
  assert.equal(sent.length, 7);
  assert.ok(sent.every((m) => m.value === (m.property === "driveStatus" ? 0 : null)));
});

test("a failed read keeps the last figures and is logged once until a read succeeds", async (t) => {
  const logs = t.mock.method(console, "log", () => {});
  let fail = false;
  const { ctx, sent } = await setup({
    read: async () => {
      if (fail) throw new Error("readStorageInfo: HB3A sent no storage report");
      return DRIVE;
    },
  });
  await ctx.pollStationStorage();
  fail = true;
  sent.length = 0;
  await ctx.pollStationStorage();
  await ctx.pollStationStorage();
  assert.equal(ctx.propertyState(station("HB3A", "T8030")).driveSize, 953869);
  assert.deepEqual(sent, []);
  const failures = () => logs.mock.calls.filter((c) => c.arguments.join(" ").includes("failed")).length;
  assert.equal(failures(), 1);
  fail = false;
  await ctx.pollStationStorage();
  fail = true;
  await ctx.pollStationStorage();
  assert.equal(failures(), 2);
});

test("poll: fetches no device list of its own, and reads the HomeBase 3s of the latest one", async (t) => {
  const { ctx, calls } = await setup();
  const list = t.mock.method(ctx.eufy, "getDevices", async () => [{ sn: "HB3B", model: "T8030" }]);
  await ctx.pollStationStorage();
  await ctx.pollStationStorage();
  assert.equal(list.mock.callCount(), 0);
  assert.deepEqual(calls, ["HB3A", "HB3A"]);
  await ctx.deviceList(); // a host's next poll finds one added and the other gone
  await ctx.pollStationStorage();
  assert.deepEqual(calls, ["HB3A", "HB3A", "HB3B"]);
});

test("an SDK without readStationStorage reads nothing and declares nothing", async () => {
  const { ctx } = await setup({ sdk: false });
  await ctx.startStationStorage();
  assert.equal(ctx.state.timers.stationStorage, null);
  assert.deepEqual(ctx.propertySpecs(station("HB3A", "T8030")), []);
});

test("STATION_STORAGE_POLL_MS: 30 min by default, 0 turns the read off, anything else invalid keeps the default", async () => {
  assert.equal(loadConfig(env).cfg.stationStoragePollMs, 1_800_000);
  assert.equal(loadConfig({ ...env, STATION_STORAGE_POLL_MS: "600000" }).cfg.stationStoragePollMs, 600_000);
  assert.equal(loadConfig({ ...env, STATION_STORAGE_POLL_MS: "soon" }).cfg.stationStoragePollMs, 1_800_000);
  assert.equal(loadConfig({ ...env, STATION_STORAGE_POLL_MS: "0" }).cfg.stationStoragePollMs, 0);
  const { ctx, calls } = await setup({ vars: { STATION_STORAGE_POLL_MS: "0" } });
  await ctx.startStationStorage();
  assert.deepEqual(calls, []);
  assert.equal(ctx.state.timers.stationStorage, null);
  assert.deepEqual(ctx.propertySpecs(station("HB3A", "T8030")), []);
});

test("start: until every station has been read once, all are read again after 1 min, then 2", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  t.mock.method(console, "log", () => {});
  let up = false;
  const { ctx, calls } = await setup({
    devices: [
      { sn: "HB3A", model: "T8030" },
      { sn: "HB3B", model: "T8030" },
    ],
    read: async (sn) => {
      if (sn === "HB3B" && !up) throw new Error("no P2P session");
      return DRIVE;
    },
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((r) => setImmediate(r));
  };
  await ctx.startStationStorage();
  await tick(59_999);
  assert.equal(calls.length, 2);
  await tick(1);
  assert.equal(calls.length, 4);
  await tick(60_000);
  assert.equal(calls.length, 4);
  up = true;
  await tick(60_000);
  assert.equal(calls.length, 6);
  await tick(20 * 60_000);
  assert.equal(calls.length, 6);
  clearInterval(ctx.state.timers.stationStorage);
});

test("start: the last retry comes before the next poll", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  t.mock.method(console, "log", () => {});
  const { ctx, calls } = await setup({
    read: async () => {
      throw new Error("no P2P session");
    },
  });
  await ctx.startStationStorage();
  for (let min = 1; min <= 35; min++) {
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(calls.length, 6); // at start, after 1, 3, 7 and 15 min, then the 30 min poll
  clearInterval(ctx.state.timers.stationStorage);
});

test("start: no retry is planned once the shutdown has cleared the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  t.mock.method(console, "log", () => {});
  const { ctx } = await setup({
    read: async () => {
      throw new Error("no P2P session");
    },
  });
  const started = ctx.startStationStorage();
  clearInterval(ctx.state.timers.stationStorage);
  ctx.state.timers.stationStorage = null;
  await started;
  assert.equal(ctx.state.timers.stationStorageRetry, null);
});

test("start: one timer, with a first read right away", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(console, "log", () => {});
  const { ctx, calls } = await setup();
  await ctx.startStationStorage();
  await ctx.startStationStorage();
  assert.deepEqual(calls, ["HB3A"]);
  assert.ok(ctx.state.timers.stationStorage);
  clearInterval(ctx.state.timers.stationStorage);
});
