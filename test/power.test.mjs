// Which cameras the bridge treats as battery-powered (see power.mjs). The `battery` capability alone is not
// the answer: the SDK's mains-only models (the T8423 floodlight, ha-eufy-sdk-bridge#101) still resolve it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { batteryWithoutTierOf, onBatteryPower } from "../src/power.mjs";
import { createStreamIdle } from "../src/stream-idle.mjs";
import { createState } from "../src/state.mjs";

test("a battery camera is on battery power", () => {
  assert.equal(onBatteryPower({}, "BATT", "T8170", ["camera", "battery"]), true);
});

test("a mains-only model is not, even when it resolves the battery capability", () => {
  const eufy = { powerTierOf: (sn) => ({ MAINS: "wired" })[sn] };
  assert.equal(onBatteryPower(eufy, "MAINS", "T8423", ["camera", "light", "battery"]), false);
});

test("without powerTierOf, the pinned SDK's fallback reads the battery capability alone", () => {
  assert.equal(onBatteryPower({}, "MAINS", "T8423", ["camera", "light", "battery"]), true);
});

test("a camera without the battery capability is not", () => {
  assert.equal(onBatteryPower({}, "PT", "T8410", ["camera", "ptz"]), false);
  assert.equal(onBatteryPower(undefined, undefined, undefined, undefined), false);
});

test("the SDK's powerTierOf decides where it has one, such as a wired E340 that resolves battery", () => {
  const eufy = { powerTierOf: (sn) => ({ WIRED: "wired", CELL: "battery" })[sn] };
  assert.equal(onBatteryPower(eufy, "WIRED", "T8214", ["camera", "battery", "doorbell"]), false);
  assert.equal(onBatteryPower(eufy, "CELL", "T8214", ["camera", "battery", "doorbell"]), true);
  // A serial the SDK's list does not hold falls back to the model and capabilities.
  assert.equal(onBatteryPower(eufy, "UNLISTED", "T8170", ["camera", "battery"]), true);
});

test("an SDK whose cameraPowerTier takes one context reads the battery capability alone, never mains", () => {
  const contextOnly = (ctx) => (ctx?.capabilities?.has("battery") ? "battery" : "wired");
  assert.equal(batteryWithoutTierOf(contextOnly, "T8170", ["camera", "battery"]), true);
  assert.equal(batteryWithoutTierOf(contextOnly, "T8410", ["camera", "ptz"]), false);
  const twoArgs = (model, caps) => (caps.has("battery") && model !== "T8423" ? "battery" : "wired");
  assert.equal(batteryWithoutTierOf(twoArgs, "T8423", ["camera", "battery"]), false);
});

test("the rtspStream auto-off skips a mains camera and still turns a battery one off", async () => {
  const state = createState();
  state.flags.ready = true;
  const writes = [];
  const devices = [
    { sn: "MAINS", model: "T8423", capabilities: ["battery"], state: { rtspStream: true } },
    { sn: "BATT", model: "T8170", capabilities: ["battery"], state: { rtspStream: true } },
  ];
  const idle = createStreamIdle({
    cfg: { rtspIdleOffMs: 1 },
    state,
    deviceList: async () => devices,
    eufy: {
      setProperty: async (sn, name, value) => void writes.push([sn, name, value]),
      powerTierOf: (sn) => ({ MAINS: "wired", BATT: "battery" })[sn],
    },
  });
  await idle.rtspIdleSweep(); // first sight starts each camera's idle window
  await new Promise((r) => setTimeout(r, 5));
  await idle.rtspIdleSweep();
  assert.deepEqual(writes, [["BATT", "rtspStream", false]]);
});

test("the device summary carries each camera's power tier, and none for a non-camera", async () => {
  const { createDeviceView } = await import("../src/device-view.mjs");
  const manifests = {
    MAINS: { sn: "MAINS", model: "T8423", capabilities: ["camera", "light", "battery"] },
    BATT: { sn: "BATT", model: "T8170", capabilities: ["camera", "battery"] },
    SENSOR: { sn: "SENSOR", model: "T8900", capabilities: ["contact", "battery"] },
  };
  const device = (sn) => ({ describe: () => ({ details: [], ...manifests[sn] }), getProperties: () => ({}) });
  const view = createDeviceView({
    eufy: { getDevice: async (sn) => device(sn), powerTierOf: (sn) => ({ MAINS: "wired", BATT: "battery" })[sn] },
    state: { streaming: new Set() },
  });
  assert.equal((await view.describeDevice("MAINS")).power, "wired");
  assert.equal((await view.describeDevice("BATT")).power, "battery");
  assert.equal((await view.describeDevice("SENSOR")).power, undefined);
});

test("the device summary takes a camera's power tier from the SDK's powerTierOf", async () => {
  const { createDeviceView } = await import("../src/device-view.mjs");
  const e340 = { sn: "E340", model: "T8214", capabilities: ["camera", "battery", "doorbell"] };
  const view = createDeviceView({
    eufy: {
      getDevice: async () => ({ describe: () => ({ details: [], ...e340 }), getProperties: () => ({}) }),
      powerTierOf: () => "wired",
    },
    state: { streaming: new Set() },
  });
  assert.equal((await view.describeDevice("E340")).power, "wired");
});
