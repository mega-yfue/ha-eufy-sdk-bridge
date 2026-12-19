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
  return { warm, attempts, advance: (ms) => (now += ms) };
}

test("a detection checks the HomeBase for its crop every 2 s from 3 s to 19 s after the push", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { warm, attempts, advance } = setup();
  warm.onDetectionRefresh("SN1");
  for (let ms = 0; ms < 20000; ms += 500) {
    await flush();
    advance(500);
    t.mock.timers.tick(500);
    await flush();
  }
  assert.deepEqual(attempts, [3000, 5000, 7000, 9000, 11000, 13000, 15000, 17000, 19000]);
});
