// The summary names a camera listed in TRANSCODE_H264 and the conversion it gets, so a host reading the raw
// /stream feed can convert it the same way for players that cannot decode H.265.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Device } from "@mega-yfue/eufy-sdk";

import { createDeviceView } from "../src/device-view.mjs";

const sn = "EXAMPLE-CAMERA-0001";

function view(cfg) {
  const dev = Device.fromRecord(sn, { model: "T8170", params: {} });
  return createDeviceView({
    cfg,
    eufy: { getDevice: async () => dev, getDevices: async () => [{ sn }] },
    state: { streaming: new Set() },
  });
}

test("a listed camera carries its width and bitrate cap", async () => {
  const summary = await view({ transcodeH264: [sn], transcodeWidth: 1280, transcodeMaxrateKbps: 3000 }).describeDevice(
    sn,
  );
  assert.deepEqual(summary.transcodeH264, { width: 1280, maxrateKbps: 3000 });
});

test("a listed camera kept at its own size reports a null width and the default cap", async () => {
  const summary = await view({ transcodeH264: [sn] }).describeDevice(sn);
  assert.deepEqual(summary.transcodeH264, { width: null, maxrateKbps: 1500 });
});

test("a camera that is not listed carries no transcodeH264", async () => {
  const summary = await view({ transcodeH264: ["OTHER"], transcodeWidth: 1280 }).describeDevice(sn);
  assert.equal(summary.transcodeH264, undefined);
  assert.equal("transcodeH264" in JSON.parse(JSON.stringify(summary)), false);
});
