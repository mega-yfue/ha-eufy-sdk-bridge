// A property with `enumValues` is a fixed choice, so the manifest marks it `kind: "enum"` whatever `type`
// the SDK states for it; `type` stays the raw wire type (ha-eufy-sdk-bridge#46).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITY_MODULES } from "@mega-yfue/eufy-sdk";
import { createDeviceView } from "../src/device-view.mjs";

function specsOf(properties, { details = [], surfaces = {}, unobservable = () => [] } = {}) {
  const dev = { properties, describe: () => ({ details }), ...surfaces };
  return createDeviceView({
    eufy: {},
    state: { streaming: new Set() },
    unobservableMembers: unobservable,
  }).propertySpecs(dev);
}

const byName = (specs) => Object.fromEntries(specs.map((s) => [s.name, s]));

test("a property with enumValues is kind enum, its wire type kept", () => {
  const specs = byName(
    specsOf([
      { name: "sirenVolume", type: "number", kind: "scalar", writable: true, enumValues: { 1: "Low", 2: "High" } },
      { name: "watermark", type: "enum", kind: "scalar", writable: true, enumValues: { 0: "Off", 1: "Timestamp" } },
      { name: "recordingQuality", type: "string", writable: true, enumValues: { 1: "HD (720P)" } },
      { name: "dingdongRingtone", type: "number", kind: "enum", writable: true, enumValues: { 1: "Tone 1" } },
    ]),
  );
  assert.deepEqual(
    Object.values(specs).map((s) => [s.name, s.type, s.kind]),
    [
      ["sirenVolume", "number", "enum"],
      ["watermark", "enum", "enum"],
      ["recordingQuality", "string", "enum"],
      ["dingdongRingtone", "number", "enum"],
    ],
  );
  assert.deepEqual(specs.sirenVolume.enumValues, { 1: "Low", 2: "High" });
  assert.equal(specs.sirenVolume.writable, true);
});

test("a property without enumValues, or with an empty map, keeps the SDK's kind", () => {
  const specs = byName(
    specsOf([
      { name: "battery", type: "number", unit: "%", kind: "percent", writable: false },
      { name: "nightVision", type: "enum", kind: "scalar", writable: true },
      { name: "alarmDuration", type: "enum", kind: "scalar", writable: true, enumValues: {} },
      { name: "statusLed", type: "bool", writable: true },
    ]),
  );
  assert.equal(specs.battery.kind, "percent");
  assert.equal(specs.nightVision.kind, "scalar");
  assert.equal(specs.alarmDuration.kind, "scalar");
  assert.equal(specs.statusLed.kind, undefined);
});

test("a bitfield keeps its kind even with enumValues", () => {
  const [spec] = specsOf([
    { name: "aiDetectType", type: "number", kind: "bitfield", writable: true, enumValues: { 1: "Person", 2: "Pet" } },
  ]);
  assert.equal(spec.kind, "bitfield");
});

test("a write-only setting with stated values is kind enum too", () => {
  const surface = { chime: undefined };
  const specs = specsOf([], {
    details: [
      {
        capability: "doorbell",
        accessor: "doorbell",
        actions: [
          {
            name: "setChime",
            args: [{ name: "chime", kind: "scalar", values: [0, 1], labels: { 0: "Off", 1: "On" } }],
            description: "Chime",
          },
        ],
      },
    ],
    surfaces: { doorbell: () => surface },
    unobservable: () => ["chime"],
  });
  assert.deepEqual(
    specs.map((s) => [s.name, s.type, s.kind, s.writeOnly]),
    [["chime", "enum", "enum", true]],
  );
});

test("the SDK's siren volume, stated as number/scalar with enumValues, comes out kind enum", () => {
  const sdkSpec = CAPABILITY_MODULES.siren.properties.find((p) => p.name === "sirenVolume");
  assert.ok(sdkSpec?.enumValues && Object.keys(sdkSpec.enumValues).length > 0, "SDK states sirenVolume's choices");
  assert.notEqual(sdkSpec.kind, "enum", "SDK still states sirenVolume's kind as something other than enum");
  const [spec] = specsOf([sdkSpec]);
  assert.equal(spec.type, sdkSpec.type);
  assert.equal(spec.kind, "enum");
});
