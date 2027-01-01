// The device summary's `actions`: each capability's callable actions, as the SDK's manifest lists them now.
import { test } from "node:test";
import assert from "node:assert/strict";

import { createDeviceView } from "../src/device-view.mjs";

function view(details) {
  const dev = {
    describe: () => ({ sn: "CAM1", name: "CAM1", model: "T8416", codec: "camera", capabilities: [], details }),
    getProperties: () => ({}),
  };
  return createDeviceView({ eufy: { getDevice: async () => dev }, state: { streaming: new Set() } });
}

test("actions lists each capability's described and undescribed actions by accessor", async () => {
  const rec = await view([
    {
      capability: "ptz",
      accessor: "ptz",
      reads: [],
      actions: [{ name: "left" }, { name: "zoom" }],
      undescribedActions: ["preset"],
    },
    { capability: "camera", accessor: "camera", reads: [], actions: [{ name: "talkback" }], undescribedActions: [] },
  ]).describeDevice("CAM1");
  assert.deepEqual(rec.actions, { ptz: ["left", "zoom", "preset"], camera: ["talkback"] });
});

test("a capability with no actions, or no accessor, is left out", async () => {
  const rec = await view([
    { capability: "info", accessor: "info", reads: [{ accessor: "rssi" }], actions: [], undescribedActions: [] },
    { capability: "person_detection", reads: [], actions: [], undescribedActions: [] },
  ]).describeDevice("CAM1");
  assert.deepEqual(rec.actions, {});
});

test("a setter of the capability's own read is left out; device.set writes it", async () => {
  const rec = await view([
    {
      capability: "camera",
      accessor: "camera",
      reads: [{ accessor: "imageFlipped" }],
      actions: [{ name: "setImageFlipped" }, { name: "talkback" }, { name: "setSomethingElse" }],
      undescribedActions: [],
    },
  ]).describeDevice("CAM1");
  assert.deepEqual(rec.actions, { camera: ["talkback", "setSomethingElse"] });
});

test("a dog camera lists toss under treat only where the SDK offers it", async () => {
  const offered = await view([
    {
      capability: "treat",
      accessor: "treat",
      reads: [{ accessor: "lastTossAt" }],
      actions: [{ name: "toss" }],
      undescribedActions: [],
    },
  ]).describeDevice("CAM1");
  assert.deepEqual(offered.actions, { treat: ["toss"] });
  const readOnly = await view([
    {
      capability: "treat",
      accessor: "treat",
      reads: [{ accessor: "lastTossAt" }],
      actions: [],
      undescribedActions: [],
    },
  ]).describeDevice("CAM1");
  assert.deepEqual(readOnly.actions, {});
});
