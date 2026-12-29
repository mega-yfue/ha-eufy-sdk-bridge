import { test } from "node:test";
import assert from "node:assert/strict";

import { createDeviceView } from "../src/device-view.mjs";

/** A device with `capabilities` whose `ptz()` surface carries `ptz` (none when undefined). */
function view(capabilities, ptz) {
  const dev = {
    describe: () => ({
      sn: "CAM1",
      name: "CAM1",
      model: "T8419",
      modelName: "Pan & Tilt",
      codec: "camera",
      capabilities,
    }),
    getProperties: () => ({}),
    ...(ptz && { ptz: () => ptz }),
  };
  const eufy = { getDevice: async () => dev, getP2pSessions: () => new Map() };
  return createDeviceView({ eufy, state: { streaming: new Set() } });
}

test("canCalibrate is true where the SDK offers ptz().calibrate", async () => {
  const rec = await view(["camera", "video", "ptz"], { left() {}, calibrate() {} }).describeDevice("CAM1");
  assert.equal(rec.canCalibrate, true);
});

test("canCalibrate is false on a pan/tilt camera without the action, as on an older SDK", async () => {
  const rec = await view(["camera", "video", "ptz"], { left() {} }).describeDevice("CAM1");
  assert.equal(rec.canCalibrate, false);
});

test("canCalibrate is absent on a device without the ptz capability", async () => {
  const rec = await view(["camera", "video"]).describeDevice("CAM1");
  assert.equal(rec.canCalibrate, undefined);
});

test("canZoom follows the SDK's ptz().zoom, which a split-view camera offers in single view only", async () => {
  assert.equal((await view(["camera", "video", "ptz"], { left() {}, zoom() {} }).describeDevice("CAM1")).canZoom, true);
  assert.equal((await view(["camera", "video", "ptz"], { left() {} }).describeDevice("CAM1")).canZoom, false);
  assert.equal((await view(["camera", "video"]).describeDevice("CAM1")).canZoom, undefined);
});
