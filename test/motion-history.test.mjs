import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
import { createMotionHistory, localHistoryDay } from "../src/motion-history.mjs";

const HB = "T8030-TEST";
const SN = "T8910-TEST";
const OTHER = "T8910-OTHER";
const NOW = Date.parse("2026-12-20T12:00:00Z");
const row = (id, at, extra = {}) => ({
  record_id: id,
  device_sn: SN,
  device_type: 10,
  trigger_type: 1,
  video_type: 0,
  start_time: new Date(at).toISOString().slice(0, 19).replace("T", " "),
  time_zone: "+0000",
  ...extra,
});

function setup(t, { interval = 60_000, devices, read, things = {} } = {}) {
  let now = NOW;
  let rows = [];
  let locked = false;
  const calls = [];
  const events = [];
  const logs = [];
  const clients = new Set([{}]);
  const ctx = {
    cfg: { motionHistoryPollMs: interval },
    state: { clients, flags: {} },
    eufy: {
      getDevices: async () =>
        devices ?? [
          { sn: SN, stationSn: HB },
          { sn: OTHER, stationSn: HB },
        ],
      getDevice: async () => ({ thingValue: (key) => things[key] }),
      readStationTable: async (station, table, opts) => {
        assert.equal(locked, true);
        calls.push({ station, table, opts });
        return read ? read(station, rows) : rows;
      },
    },
    withDbLock: async (fn) => {
      assert.equal(locked, false);
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
      }
    },
    broadcast: (event) => events.push(event),
    eventLog: (message) => logs.push(message),
  };
  const poll = createMotionHistory(ctx, () => now);
  t.after(() => poll.stopMotionHistory());
  return {
    ctx,
    calls,
    events,
    logs,
    poll,
    clients,
    setRows: (r) => (rows = r),
    advance: (delta) => (now += delta),
    start: async () => {
      poll.startMotionHistory();
      await poll.motionHistorySweep();
    },
    sweep: () => poll.motionHistorySweep(),
    push: (sn = SN) => {
      const payload = { deviceSn: sn };
      if (poll.forwardMotionPush(payload)) events.push({ event: "motion", ...payload, source: "push" });
    },
  };
}

test("motion history is disabled by default; only positive whole intervals >= 30s enable it", () => {
  for (const value of [undefined, "", "0", "10000", "-1", "30000.5", "2147483648", "Infinity", "invalid"]) {
    assert.equal(loadConfig({ EUFY_MOTION_HISTORY_POLL_MS: value }).cfg.motionHistoryPollMs, undefined);
  }
  assert.equal(loadConfig({ EUFY_MOTION_HISTORY_POLL_MS: "30000" }).cfg.motionHistoryPollMs, 30_000);
  assert.equal(loadConfig({ EUFY_MOTION_HISTORY_POLL_MS: "60000" }).cfg.motionHistoryPollMs, 60_000);
  for (const value of ["15000", "60s", "30000.5", "2147483648"])
    assert.equal(loadConfig({ EUFY_MOTION_HISTORY_POLL_MS: value }).invalidMotionHistoryPollMs, true);
  for (const value of [undefined, "", "0", "30000", "2147483647"])
    assert.equal(loadConfig({ EUFY_MOTION_HISTORY_POLL_MS: value }).invalidMotionHistoryPollMs, false);
});

test("disabled polling never reads and does not change push delivery", async (t) => {
  const h = setup(t, { interval: 0 });
  await h.start();
  h.push();
  h.push();
  assert.equal(h.calls.length, 0);
  assert.equal(h.events.length, 2);
});

test("query only HomeBase 3 stations with T8910 devices; use host-local date and the verified query", async (t) => {
  const h = setup(t, {
    devices: [
      { sn: SN, stationSn: HB },
      { serialNumber: OTHER, raw: { station_sn: HB } },
      { sn: "T8910-HB2", stationSn: "T8010-OTHER" },
      { sn: "T8410-CAMERA", stationSn: "T8030-CAMERA-ONLY" },
    ],
  });
  await h.start();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].station, HB);
  assert.equal(h.calls[0].table, "history_record_info");
  assert.equal(h.calls[0].opts.innerCmd, 10011);
  assert.equal(h.calls[0].opts.timeoutMs, 8000);
  assert.ok(h.calls[0].opts.signal instanceof AbortSignal);
  assert.equal(h.calls[0].opts.query.start_date, localHistoryDay(NOW));
  assert.equal(h.calls[0].opts.query.end_date, localHistoryDay(NOW));
  assert.equal(h.calls[0].opts.query.count, 100);
});

test("local day follows the host timezone across midnight", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "America/Los_Angeles";
    assert.equal(localHistoryDay(Date.parse("2026-12-20T02:00:00Z")), "20261219");
    process.env.TZ = "Asia/Tokyo";
    assert.equal(localHistoryDay(Date.parse("2026-12-20T20:00:00Z")), "20261221");
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("baseline is silent; only new known T8910 motion IDs broadcast, even with repeated or unordered rows", async (t) => {
  const h = setup(t);
  const old = row(10, NOW - 1000);
  h.setRows([old]);
  await h.start();
  assert.deepEqual(h.events, []);
  h.advance(60_000);
  const first = row(11, NOW + 1000);
  const second = row(12, NOW + 2000, { device_sn: OTHER });
  h.setRows([
    row(17, NOW + 3000, { device_sn: "T8910-UNREGISTERED" }),
    row(16, NOW + 3000, { video_type: 1 }),
    row(15, NOW + 3000, { device_type: 2 }),
    row(14, NOW + 3000, { trigger_type: 2 }),
    row("bad-id", NOW + 3000),
    second,
    first,
    first,
    old,
  ]);
  await h.sweep();
  await h.sweep();
  assert.deepEqual(
    h.events.map((e) => [e.event, e.deviceSn, e.record_id, e.source]),
    [
      ["motion", SN, 11, "local-history"],
      ["motion", OTHER, 12, "local-history"],
    ],
  );
});

test("grouped rows (JSON and arrays) are parsed without reading companion tables", async (t) => {
  const h = setup(t);
  await h.start();
  h.advance(60_000);
  h.setRows([
    { table_name: "event_person_list", payload: [row(3, NOW + 4000)] },
    { table_name: "history_record_info", payload: JSON.stringify([row(1, NOW + 1000)]) },
    { table_name: "history_record_info", payload: [row(2, NOW + 2000)] },
  ]);
  await h.sweep();
  assert.deepEqual(
    h.events.map((e) => e.record_id),
    [1, 2],
  );
});

test("push-first dedup is one-to-one, uses station offset, and never suppresses another sensor", async (t) => {
  const h = setup(t);
  await h.start();
  h.advance(4000);
  h.push();
  h.advance(56_000);
  h.setRows([
    row(1, NOW + 1000, { start_time: "2026-12-20 13:00:01", time_zone: "+0100" }),
    row(2, NOW + 2000),
    row(3, NOW + 1000, { device_sn: OTHER }),
  ]);
  await h.sweep();
  assert.deepEqual(
    h.events.map((e) => [e.source, e.deviceSn, e.record_id]),
    [
      ["push", SN, undefined],
      ["local-history", SN, 2],
      ["local-history", OTHER, 3],
    ],
  );
});

test("history-first matching suppresses one nearby late push, not every push", async (t) => {
  const h = setup(t);
  await h.start();
  h.advance(60_000);
  h.setRows([row(1, NOW + 59_000)]);
  await h.sweep();
  h.push();
  h.push();
  assert.deepEqual(
    h.events.map((e) => e.source),
    ["local-history", "push"],
  );
});

test("pushes outside the time window remain independent", async (t) => {
  const h = setup(t);
  await h.start();
  h.advance(1000);
  h.push();
  h.advance(59_000);
  h.setRows([row(1, NOW + 40_000)]);
  await h.sweep();
  assert.equal(h.events.length, 2);
});

test("no clients, session loss and long gaps reset the baseline without replay", async (t) => {
  const h = setup(t);
  await h.start();
  h.clients.clear();
  await h.sweep();
  assert.equal(h.calls.length, 1);
  h.clients.add({});
  h.setRows([row(1, NOW)]);
  await h.sweep();
  assert.equal(h.events.length, 0);
  h.ctx.state.flags.sessionLost = true;
  await h.sweep();
  assert.equal(h.calls.length, 2);
  h.ctx.state.flags.sessionLost = false;
  h.setRows([row(2, NOW)]);
  await h.sweep();
  h.advance(300_000);
  h.setRows([row(3, NOW + 299_000)]);
  await h.sweep();
  assert.equal(h.events.length, 0);
});

test("midnight baselines a new day even if record IDs reset", async (t) => {
  const h = setup(t);
  h.setRows([row(90, NOW)]);
  await h.start();
  h.advance(86_400_000);
  h.setRows([row(1, NOW + 86_400_000)]);
  await h.sweep();
  h.advance(60_000);
  h.setRows([row(2, NOW + 86_401_000)]);
  await h.sweep();
  assert.deepEqual(
    h.events.map((e) => e.record_id),
    [2],
  );
});

test("concurrent sweep calls share the in-flight read; stopping during a read prevents delivery", async (t) => {
  let release;
  let entered;
  const reading = new Promise((resolve) => (entered = resolve));
  const result = new Promise((resolve) => (release = resolve));
  const h = setup(t, {
    read: async () => {
      entered();
      return result;
    },
  });
  h.poll.startMotionHistory();
  await reading;
  const first = h.sweep();
  const second = h.sweep();
  assert.equal(first, second);
  assert.equal(h.calls.length, 1);
  h.poll.stopMotionHistory();
  release([row(1, NOW)]);
  await first;
  assert.equal(h.events.length, 0);
  await h.sweep();
  assert.equal(h.calls.length, 1);
});

test("malformed history response does not advance baseline; failed station does not starve other stations", async (t) => {
  const h = setup(t, {
    devices: [
      { sn: SN, stationSn: HB },
      { sn: OTHER, stationSn: "T8030-SECOND" },
    ],
    read: async (station, rows) => {
      if (station === HB) throw new Error("no reply");
      return rows;
    },
  });
  await h.start();
  h.advance(60_000);
  h.setRows([{ table_name: "history_record_info", payload: "bad JSON" }]);
  await h.sweep();
  h.setRows([row(1, NOW + 1000, { device_sn: OTHER })]);
  await h.sweep();
  assert.equal(h.calls.length, 6);
  assert.deepEqual(
    h.events.map((e) => e.record_id),
    [1],
  );
});

test("no T8910 on HomeBase 3 means no history read", async (t) => {
  const h = setup(t, { devices: [{ sn: "T8410-CAMERA", stationSn: HB }] });
  await h.start();
  await h.sweep();
  assert.equal(h.calls.length, 0);
});

test("old, future or malformed timestamps are not replayed as live motions", async (t) => {
  const h = setup(t);
  await h.start();
  h.advance(60_000);
  h.setRows([
    row(1, NOW - 300_000),
    row(2, NOW + 100_000),
    row(3, NOW + 1000, { start_time: "invalid" }),
    row(4, NOW + 2000, { time_zone: "invalid" }),
    row(5, NOW + 3000),
  ]);
  await h.sweep();
  assert.deepEqual(
    h.events.map((e) => e.record_id),
    [5],
  );
});

test("RTC routes are skipped before acquiring a database lock, and logged only once", async (t) => {
  for (const things of [
    { is_connect_webrtc: "2" },
    { is_connect_webrtc: "true" },
    { is_connect_webrtc: "1", is_connect_webrtc_sub_device_list: '["T8410"]' },
  ]) {
    const h = setup(t, {
      things,
      devices: [
        { sn: SN, stationSn: HB, model: "T8910" },
        { sn: "T8410-CAMERA", stationSn: HB, model: "T8410" },
      ],
    });
    h.ctx.withDbLock = () => assert.fail("RTC station must not acquire DB lock");
    await h.start();
    await h.sweep();
    assert.equal(h.calls.length, 0);
    assert.equal(h.logs.filter((line) => line.includes("skipping RTC station")).length, 1);
    h.push();
    assert.equal(h.events.length, 1);
  }
});

test("a level-1 station with no matching child model remains on P2P", async (t) => {
  const h = setup(t, {
    things: { is_connect_webrtc: "1", is_connect_webrtc_sub_device_list: '["T8223"]' },
    devices: [{ sn: SN, stationSn: HB, model: "T8910" }],
  });
  await h.start();
  assert.equal(h.calls.length, 1);
});

test("invalid timestamp warnings count rejected IDs once and are rate-limited", async (t) => {
  const h = setup(t);
  await h.start();
  h.advance(60_000);
  const bad = row(1, NOW, { start_time: "invalid" });
  h.setRows([bad, bad, row(2, NOW, { time_zone: "invalid" })]);
  await h.sweep();
  h.advance(60_000);
  h.setRows([row(3, NOW, { start_time: "invalid" })]);
  await h.sweep();
  assert.equal(h.events.length, 0);
  assert.equal(h.logs.filter((line) => line.includes("dropped ")).length, 1);
  assert.ok(h.logs.some((line) => line.includes("dropped 2 row(s)")));
});
