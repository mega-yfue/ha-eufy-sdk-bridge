import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeviceView } from "../src/device-view.mjs";
import { createHttpHandler } from "../src/http-routes.mjs";
import { createState } from "../src/state.mjs";
import { createSockTelemetry, decodeSockSample } from "../src/smart-sock.mjs";
import { setTimeout as delay } from "node:timers/promises";

const sock = "T8340-TEST";
const base = "T8351-TEST";
const reportedAt = 1795186260000;
const data = {
  [sock]: { battery: 100, charging: true, rssi: -17, devUpgrade: false, motion: true, unknown_3512: "0" },
  [base]: { ipAddress: "192.0.2.2", armingMode: 1, hubUpgrade: false, nasSendSecurityPasswd: "dummy" },
};

function fixture() {
  const ctx = {
    cfg: { go2rtcEnable: false },
    state: createState(),
    eufy: {
      async getDevice(sn) {
        return {
          describe: () => ({ sn, model: sn.slice(0, 5), codec: "camera", capabilities: ["video", "arming", "camera"] }),
          info: () => ({ firmwareVersion: "1.2.5.1", hardwareVersion: "\ufffd1", updateAvailable: false }),
          getProperties: () => Object.fromEntries(Object.entries(data[sn]).map(([key, val]) => [key, { value: val }])),
        };
      },
      deviceState: () => ({ lastSeenMs: reportedAt }),
      getP2pSessions: () => new Map([[base, { isConnected: true }]]),
    },
  };
  return Object.assign(ctx, createDeviceView(ctx));
}

test("projects only confirmed Smart Sock and base telemetry without camera or security capabilities", async () => {
  const ctx = fixture();
  const wearable = await ctx.describeDevice(sock);
  const charger = await ctx.describeDevice(base);
  assert.equal(wearable.codec, "smart_sock");
  assert.equal(charger.codec, "smart_sock_base");
  for (const device of [wearable, charger]) {
    assert.equal(device.stream, undefined);
    assert.equal(device.firmwareVersion, "1.2.5.1");
    assert.equal(device.hardwareVersion, undefined);
    assert.equal(device.canReboot, false);
    assert.ok(device.capabilities.every((cap) => ["info", "battery", "link"].includes(cap)));
    assert.equal(device.state.lastSeen, new Date(reportedAt).toISOString());
    assert.equal(device.state.firmwareUpdating, false);
    assert.equal(device.state.firmwareUpdateAvailable, false);
    const specs = ctx.propertySpecs(await ctx.eufy.getDevice(device.sn));
    assert.ok(Object.keys(device.state).every((name) => specs.some((spec) => spec.name === name)));
    assert.ok(specs.every(({ writable }) => writable === false));
  }
  assert.equal(wearable.state.battery, 100);
  assert.equal(wearable.state.charging, true);
  assert.equal(wearable.state.rssi, -17);
  assert.equal(charger.state.localBridgeLink, true);
  assert.equal(charger.state.ipAddress, "192.0.2.2");
});

test("old sock and base media URLs return 404 before opening a device session", async () => {
  const ctx = fixture();
  ctx.state.flags.ready = true;
  ctx.eufy.getDevice = () => {
    throw new Error("Sock media route reached the SDK");
  };
  const handle = createHttpHandler(ctx);
  for (const route of ["stream", "snapshot", "event-image", "clip"]) {
    for (const serial of [sock, base]) {
      let status;
      await handle(
        { url: `/${route}/${serial}`, headers: { host: "localhost" } },
        {
          writeHead(code) {
            status = code;
          },
          end() {},
        },
      );
      assert.equal(status, 404);
    }
  }
});

test("wearable telemetry accepts current samples only from a known Sock Base and expires readings", async (t) => {
  const ctx = fixture();
  const events = [];
  ctx.broadcast = (event) => events.push(event);
  Object.assign(ctx, createSockTelemetry(ctx, { ttlMs: 15 }));
  t.after(ctx.stopSockTelemetry);
  ctx.setSockDevices([
    { sn: sock, model: "T8340" },
    { sn: base, model: "T8351" },
  ]);
  const time = Math.floor(Date.now() / 1000);
  const payload = {
    sn: sock,
    time,
    hr: 84,
    oxy: 98,
    charge: 0,
    battery_vol: 76,
    rssi: -51,
    wear: 0,
    sleep_state: 3,
    move: 16,
  };
  const frame = { commandId: 1351, channel: 255, stationSn: base, json: { cmd: 3503, payload } };

  ctx.receiveSockFrame({ ...frame, stationSn: "T8351-UNKNOWN" });
  ctx.receiveSockFrame({ ...frame, json: { ...frame.json, payload: { ...payload, time: time - 60 } } });
  assert.equal(events.length, 0);

  ctx.receiveSockFrame(frame);
  assert.ok(events.some(({ property, value }) => property === "heartRate" && value === 84));
  let { state } = await ctx.describeDevice(sock);
  assert.equal(state.bloodOxygen, 98);
  assert.equal(state.sleepState, "Drifting off to sleep");
  assert.equal(state.charging, false);
  assert.equal(state.wearCode, 0);
  assert.equal(state.movement, true);
  assert.equal(state.battery, 76);

  ctx.receiveSockFrame({ ...frame, json: { ...frame.json, payload: { ...payload, hr: 88 } } });
  assert.equal(ctx.sockTelemetry(sock).heartRate, 84);
  ctx.receiveSockFrame({ ...frame, json: { ...frame.json, payload: { ...payload, time: time + 1, hr: 0, oxy: 0 } } });
  assert.equal(ctx.sockTelemetry(sock).heartRate, null);
  assert.equal(ctx.sockTelemetry(sock).bloodOxygen, null);
  assert.equal(ctx.sockTelemetry(sock).vitalsReporting, false);

  await delay(35);
  ({ state } = await ctx.describeDevice(sock));
  assert.equal(state.liveTelemetry, false);
  assert.equal(state.lastLiveSample, new Date((time + 1) * 1000).toISOString());
  assert.equal(state.heartRate, null);
  assert.equal(state.charging, true);
  assert.equal(state.battery, 100);
  assert.ok(events.some(({ property, value }) => property === "charging" && value === true));
});

test("Smart Sock states follow the app labels and preserve unconfirmed codes", () => {
  for (const [code, label] of [
    [1, "Moving around"],
    [3, "Drifting off to sleep"],
    [6, "Calm"],
    [8, "Wiggly"],
    [9, "9"],
  ]) {
    assert.equal(decodeSockSample({ sleep_state: code }).sleepState, label);
  }
  for (const [code, label, detected] of [
    [0, "No sustained movement", false],
    [16, "Calming movement", true],
    [17, "Lots of movement", true],
    [1, null, null],
  ]) {
    const sample = decodeSockSample({ move: code, wear_threshold: 42_000 });
    assert.equal(sample.movementCode, code);
    assert.equal(sample.movementStatus, label);
    assert.equal(sample.movement, detected);
    assert.equal(sample.wearThreshold, 42_000);
  }
  for (const code of [16, 17, 18]) {
    assert.equal(decodeSockSample({ wear: code }).wearStatus, "Not worn properly");
  }
  assert.equal(decodeSockSample({ wear: 0 }).wearStatus, null);
});

test("a connected Sock Base with a stalled stream is reopened and readings resume", async (t) => {
  const ctx = fixture();
  ctx.broadcast = () => {};
  let time = Date.now();
  let closeCount = 0;
  let connectCount = 0;
  const session = {
    isConnected: true,
    async close() {
      closeCount++;
      this.isConnected = false;
      ctx.sockBaseClosed(base);
    },
  };
  const sessions = new Map([[base, session]]);
  ctx.eufy.getP2pSessions = () => sessions;
  ctx.eufy.connectStation = async (sn) => {
    assert.equal(sn, base);
    connectCount++;
    session.isConnected = true;
  };
  Object.assign(ctx, createSockTelemetry(ctx, { now: () => time }));
  t.after(ctx.stopSockTelemetry);
  ctx.setSockDevices([
    { sn: sock, model: "T8340" },
    { sn: base, model: "T8351" },
    { sn: "T8360-TEST", model: "T8360" },
  ]);
  const sendSample = () =>
    ctx.receiveSockFrame({
      stationSn: base,
      channel: 255,
      commandId: 1351,
      json: { cmd: 3503, payload: { sn: sock, time: Math.floor(time / 1000), move_val: 2 } },
    });

  sendSample();
  time += 59_000;
  await ctx.recoverSockBases();
  assert.equal(connectCount, 0);

  time += 1_000;
  await Promise.all([ctx.recoverSockBases(), ctx.recoverSockBases()]);
  assert.equal(closeCount, 1);
  assert.equal(connectCount, 1);
  assert.equal(ctx.sockTelemetry(sock).liveTelemetry, false);

  time += 59_000;
  await ctx.recoverSockBases();
  assert.equal(connectCount, 1);
  time += 1_000;
  await ctx.recoverSockBases();
  assert.equal(connectCount, 2);

  sendSample();
  assert.equal(ctx.sockTelemetry(sock).liveTelemetry, true);
  assert.equal(ctx.sockTelemetry(sock).movementValue, 2);

  session.isConnected = false;
  ctx.sockBaseClosed(base);
  await ctx.recoverSockBases();
  assert.equal(closeCount, 2);
  assert.equal(connectCount, 3);
});
