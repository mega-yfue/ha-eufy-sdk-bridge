import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { memoizeGetDevice } from "../src/client.mjs";

// A stand-in for the SDK client: counts real resolutions and serves a mutable device list.
function fakeEufy({ serials = ["A", "B"], failFor = new Set() } = {}) {
  const eufy = Object.assign(new EventEmitter(), {
    calls: 0,
    lists: 0,
    listFails: false,
    serials,
    async getDevice(sn) {
      eufy.calls++;
      if (failFor.has(sn)) throw new Error(`no device ${sn}`);
      return { sn, build: eufy.calls };
    },
    async getDevices() {
      eufy.lists++;
      if (eufy.listFails) throw new Error("cloud down");
      return eufy.serials.map((sn) => ({ sn }));
    },
  });
  memoizeGetDevice(eufy);
  return eufy;
}

test("memoizeGetDevice: a second getDevice(sn) returns the same object", async () => {
  const eufy = fakeEufy();
  const a1 = await eufy.getDevice("A");
  const a2 = await eufy.getDevice("A");
  assert.equal(a1, a2);
  assert.equal(eufy.calls, 1);
});

test("memoizeGetDevice: a rejected resolution is not cached", async () => {
  const failFor = new Set(["A"]);
  const eufy = fakeEufy({ failFor });
  await assert.rejects(eufy.getDevice("A"), /no device A/);
  failFor.delete("A");
  const a = await eufy.getDevice("A");
  assert.equal(a.sn, "A");
  assert.equal(eufy.calls, 2); // retried for real, not served the cached rejection
});

test("memoizeGetDevice: forgetDevices() drops every cached device", async () => {
  const eufy = fakeEufy();
  const a1 = await eufy.getDevice("A");
  const b1 = await eufy.getDevice("B");
  eufy.forgetDevices();
  assert.notEqual(await eufy.getDevice("A"), a1);
  assert.notEqual(await eufy.getDevice("B"), b1);
  assert.equal(eufy.calls, 4);
});

test("memoizeGetDevice: a serial missing from a fresh getDevices() is dropped, the rest kept", async () => {
  const eufy = fakeEufy();
  const a1 = await eufy.getDevice("A");
  const b1 = await eufy.getDevice("B");
  eufy.serials = ["B"]; // A left the account
  const list = await eufy.getDevices();
  assert.deepEqual(
    list.map((d) => d.sn),
    ["B"],
  );
  assert.equal(await eufy.getDevice("B"), b1); // still cached
  assert.notEqual(await eufy.getDevice("A"), a1); // re-resolved, not the stale model
  assert.equal(eufy.calls, 3);
});

const sns = (list) => list.map((d) => d.sn);

test("memoizeGetDevice: the device list is read once and kept, so a timer's list reaches no camera (#308)", async () => {
  const eufy = fakeEufy();
  assert.deepEqual(sns(await eufy.getDevices()), ["A", "B"]);
  eufy.serials = ["A", "B", "C"];
  assert.deepEqual(sns(await eufy.getDevices()), ["A", "B"], "kept, not read again");
  assert.equal(eufy.lists, 1);
});

test("memoizeGetDevice: the SDK poll's deviceAdded / deviceRemoved keep the list current", async () => {
  const eufy = fakeEufy();
  await eufy.getDevices();
  const a1 = await eufy.getDevice("A");
  eufy.emit("deviceAdded", { sn: "C" });
  eufy.emit("deviceAdded", { sn: "C" }); // a repeat adds nothing
  eufy.emit("deviceRemoved", { sn: "A" });
  assert.deepEqual(sns(await eufy.getDevices()), ["B", "C"]);
  assert.notEqual(await eufy.getDevice("A"), a1, "a removed device is not served from the cache");
  assert.equal(eufy.lists, 1);
});

test("memoizeGetDevice: a re-login reads the list again, and a failed read is not kept", async () => {
  const eufy = fakeEufy();
  await eufy.getDevices();
  eufy.serials = ["B"];
  eufy.forgetDevices();
  assert.deepEqual(sns(await eufy.getDevices()), ["B"]);
  eufy.forgetDevices();
  eufy.listFails = true;
  await assert.rejects(eufy.getDevices(), /cloud down/);
  eufy.listFails = false;
  assert.deepEqual(sns(await eufy.getDevices()), ["B"]);
  assert.equal(eufy.lists, 4);
});
