import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { createWarmup } from "../src/warmup.mjs";
import { loadConfig } from "../src/config.mjs";

/**
 * createWarmup over a fake SDK that records every station DB query it is asked to make. The context is built
 * the way server.mjs builds it (`{ ...loadConfig(env), … }`), so the flag is read from where it really lands.
 */
function setup(flag) {
  const asked = [];
  const env = {
    EUFY_EMAIL: "x@y.z",
    EUFY_PASSWORD: "pw",
    ...(flag === undefined ? {} : { EUFY_LOCAL_EVENT_REFRESH: flag }),
  };
  const ctx = {
    ...loadConfig(env),
    eventImageDir: os.tmpdir(),
    eventLog: () => {},
    broadcast: () => {},
    state: { faceNames: new Map() },
    eufy: {
      getP2pSessions: () => new Map([["HB1", {}]]),
      getStationFaces: async (sn) => {
        asked.push(`faces:${sn}`);
        return [];
      },
      getDevices: async () => {
        asked.push("getDevices");
        return [];
      },
    },
  };
  return { warm: createWarmup(ctx), asked };
}

test("EUFY_LOCAL_EVENT_REFRESH=0 makes the local-storage warm-ups and refreshes no-ops", async () => {
  const { warm, asked } = setup("0");
  await warm.warmFaceRoster();
  await warm.warmLastEventImages();
  warm.onDetectionRefresh("T8423X00000000");
  warm.autoHealEventImage("T8423X00000000");
  await new Promise((r) => setTimeout(r, 20)); // let any stray async settle
  assert.deepEqual(asked, [], "no HomeBase/local-storage P2P query should have been made");
  // The push-thumbnail path and explicit force stay available.
  assert.equal(typeof warm.refreshStoredSnapshotFor, "function");
  assert.equal(typeof warm.forceRefreshEventImage, "function");
});

test("default (flag on) still queries the station roster", async () => {
  const { warm, asked } = setup(undefined);
  await warm.warmFaceRoster();
  assert.deepEqual(asked, ["faces:HB1"]);
});
