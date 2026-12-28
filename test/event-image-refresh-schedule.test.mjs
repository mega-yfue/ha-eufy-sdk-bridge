import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { createWarmup } from "../src/warmup.mjs";
import { loadConfig } from "../src/config.mjs";

const flush = () => new Promise((r) => setImmediate(r));

/** A warmup whose every local-cover attempt is recorded at the mocked time it ran. */
function setup() {
  const attempts = [];
  let now = 0;
  const warm = createWarmup({
    ...loadConfig({ EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw" }),
    eventImageDir: os.tmpdir(),
    eventLog: () => {},
    broadcast: () => {},
    state: { faceNames: new Map() },
    eufy: {
      getP2pSessions: () => new Map([["HB1", { isConnected: false }]]),
      getDevices: async () => {
        attempts.push(now);
        return [];
      },
      getDevice: async () => ({}),
    },
  });
  /** Let `ms` of mocked time pass, in steps small enough to put each attempt at its own time. */
  const elapse = async (t, ms) => {
    for (let passed = 0; passed < ms; passed += 500) {
      await flush();
      now += 500;
      t.mock.timers.tick(500);
      await flush();
    }
  };
  return { warm, attempts, elapse };
}

test("a detection checks the HomeBase for its crop every 2 s from 3 s to 19 s after the push", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { warm, attempts, elapse } = setup();
  warm.onDetectionRefresh("SN1");
  await elapse(t, 20000);
  assert.deepEqual(attempts, [3000, 5000, 7000, 9000, 11000, 13000, 15000, 17000, 19000]);
});

test("a detection that arrives during an auto-heal still runs its own schedule", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { warm, attempts, elapse } = setup();
  warm.autoHealEventImage("SN1"); // HA's image poll: one attempt, right away
  warm.onDetectionRefresh("SN1"); // the push lands while that attempt is still running
  await elapse(t, 8000);
  assert.deepEqual(attempts, [0, 3000, 5000, 7000]);
});

test("an auto-heal does nothing while a detection's schedule is running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { warm, attempts, elapse } = setup();
  warm.onDetectionRefresh("SN1");
  warm.autoHealEventImage("SN1");
  await elapse(t, 4000);
  assert.deepEqual(attempts, [3000]);
});
