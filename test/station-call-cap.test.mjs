// STATION_LIVE_CALL_MAX: an NVR or HomeBase serves only so many live calls at once (a T8N00 four), and past that
// its calls fail or decode corrupted. The bridge counts its own open calls per station, /stream feeds and
// /snapshot live bursts alike. At the cap a /snapshot answers from disk, and a /stream waits briefly for a slot,
// then 503s. Unset, nothing changes.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createStationCalls } from "../src/station-calls.mjs";

process.env.BRIDGE_STREAM_CONSUMER_LOG_MS = "0"; // no real HTTP at :1984 from the consumer probe
const { createHttpHandler } = await import("../src/http-routes.mjs");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01, 0xff, 0xd9]);

async function until(cond, what) {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

// --- the counter ---

const onStation = (map) => (sn) => map[sn];

test("no cap: every acquire succeeds", () => {
  const calls = createStationCalls({ max: 0, stationOf: () => "ST" });
  for (let i = 0; i < 10; i++) assert.equal(typeof calls.tryAcquire(`CAM${i}`, `live:CAM${i}`), "function");
});

test("the cap counts distinct calls per station; a shared key holds one slot", () => {
  const calls = createStationCalls({ max: 2, stationOf: onStation({ A: "ST", B: "ST", C: "ST", D: "OTHER" }) });
  const a = calls.tryAcquire("A", "live:A");
  const a2 = calls.tryAcquire("A", "live:A"); // a second request on the same live source
  const b = calls.tryAcquire("B", "live:B");
  assert.ok(a && a2 && b);
  assert.deepEqual(calls.usage("A"), { station: "ST", open: 2, max: 2 });
  assert.equal(calls.tryAcquire("C", "live:C"), null, "a third call on ST is refused");
  assert.equal(calls.tryAcquire("A", "still:A"), null, "a burst is a call of its own");
  assert.ok(calls.tryAcquire("D", "live:D"), "another station is counted apart");
  a();
  assert.equal(calls.tryAcquire("C", "live:C"), null, "A's source still has a holder");
  a2();
  a2(); // a second release changes nothing
  assert.equal(calls.usage("A").open, 1);
  assert.ok(calls.tryAcquire("C", "live:C"), "A's slot freed");
  b();
});

test("a device whose station is unknown is not capped", () => {
  const calls = createStationCalls({
    max: 1,
    stationOf: (sn) => {
      if (sn === "X") throw new Error("unknown device");
      return undefined;
    },
  });
  assert.ok(calls.tryAcquire("X", "live:X"));
  assert.ok(calls.tryAcquire("Y", "live:Y"));
  assert.ok(calls.tryAcquire("Z", "live:Z"));
});

test("acquire waits for a slot to free, and gives up with null after waitMs", async () => {
  const calls = createStationCalls({ max: 1, stationOf: () => "ST" });
  const a = calls.tryAcquire("A", "live:A");
  const started = Date.now();
  assert.equal(await calls.acquire("B", "live:B", 60), null);
  assert.ok(Date.now() - started >= 55, "waited");
  setTimeout(a, 30);
  const b = await calls.acquire("B", "live:B", 2000);
  assert.ok(b, "took the slot A released");
  assert.ok(Date.now() - started < 1000);
});

test("STATION_LIVE_CALL_MAX defaults to 0 (no cap); STATION_LIVE_CALL_WAIT_MS to 2 s, 0 allowed", () => {
  const base = { EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw" };
  assert.equal(loadConfig(base).cfg.stationLiveCallMax, 0);
  assert.equal(loadConfig({ ...base, STATION_LIVE_CALL_MAX: "4" }).cfg.stationLiveCallMax, 4);
  assert.equal(loadConfig({ ...base, STATION_LIVE_CALL_MAX: "four" }).cfg.stationLiveCallMax, 0);
  assert.equal(loadConfig(base).cfg.stationLiveCallWaitMs, 2000);
  assert.equal(loadConfig({ ...base, STATION_LIVE_CALL_WAIT_MS: "0" }).cfg.stationLiveCallWaitMs, 0);
  assert.equal(loadConfig({ ...base, STATION_LIVE_CALL_WAIT_MS: "500" }).cfg.stationLiveCallWaitMs, 500);
});

// --- the routes ---

/**
 * A bridge over cameras CAM1..CAM3 behind station ST. `t.plan[sn]` makes a camera's next open "fail"; every
 * other open returns a feed (in `t.feeds[sn]`). `t.burstGate` holds live bursts until it settles.
 */
async function setup(env = {}, { ownStation = false, station = "ST" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-cap-"));
  for (const sn of ["CAM1", "CAM2", "CAM3"]) fs.writeFileSync(path.join(dir, `last-event-${sn}.jpg`), JPEG);
  const config = loadConfig({
    EUFY_EMAIL: "x@y.z",
    EUFY_PASSWORD: "pw",
    STREAM_PLACEHOLDER: "0",
    STREAM_OPEN_ATTEMPTS: "1",
    STREAM_FAIL_BACKOFF_MS: "0",
    STATION_LIVE_CALL_WAIT_MS: "100",
    ...env,
  });
  const state = createState();
  state.flags.ready = true;
  const t = { opens: [], feeds: {}, bursts: [], plan: {}, burstGate: null, log: [] };
  const camera = (sn) => ({
    openReadable: async () => {
      t.opens.push(sn);
      if (t.plan[sn] === "fail") {
        delete t.plan[sn];
        throw new Error("P2P connect timeout");
      }
      const feed = new PassThrough();
      (t.feeds[sn] ??= []).push(feed);
      return feed;
    },
    snapshotLive: async () => {
      t.bursts.push(sn);
      if (t.burstGate) await t.burstGate;
      return { jpeg: Buffer.from(`LIVE-${sn}`) };
    },
  });
  const ctx = {
    ...config,
    state,
    eventImageDir: dir,
    eventLog: (line) => void t.log.push(line),
    authStatus: () => ({ status: "ok" }),
    broadcast: () => {},
    noteStreamOpened: () => {},
    noteStreamFailure: () => {},
    streamBackoffMs: () => 0,
    dropStreamClient: () => {},
    eufy: {
      deviceState: (sn) => ({ stationSn: ownStation ? sn : station, sn }),
      getDevice: async (sn) => ({
        camera: () => camera(sn),
        describe: () => ({ sn, model: "T8P00", capabilities: ["camera", "video"] }), // mains
      }),
    },
    streamClientFor: async () => ({ getDevice: async (sn) => ({ camera: () => camera(sn) }) }),
  };
  const handler = createHttpHandler(ctx); // once, as server.mjs does: the call counter lives in it
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.port = server.address().port;
  t.close = () => {
    server.closeAllConnections();
    fs.rmSync(dir, { recursive: true, force: true });
    return new Promise((r) => server.close(r));
  };
  return t;
}

/** GET `p`; `done` settles with the status and body once the response ends. */
function get(t, p) {
  const out = { chunks: [] };
  out.req = http.get({ host: "127.0.0.1", port: t.port, path: p });
  out.done = new Promise((resolve) => {
    out.req.on("response", (res) => {
      out.status = res.statusCode;
      res.on("data", (c) => out.chunks.push(c));
      res.on("end", () => resolve(Object.assign(out, { body: Buffer.concat(out.chunks).toString() })));
      res.on("error", () => resolve(out));
    });
    out.req.on("error", () => resolve(out));
  });
  return out;
}

/** Open /stream/<sn> and wait until its live feed flows. */
async function streaming(t, sn) {
  const before = t.feeds[sn]?.length ?? 0;
  const p = get(t, `/stream/${sn}`);
  await until(() => (t.feeds[sn]?.length ?? 0) > before, `${sn} feed opened`);
  t.feeds[sn].at(-1).write(Buffer.from("live"));
  await until(() => p.status === 200, `${sn} answered`);
  return p;
}

test("without STATION_LIVE_CALL_MAX every camera of a station streams at once", async () => {
  const t = await setup();
  try {
    for (const sn of ["CAM1", "CAM2", "CAM3"]) await streaming(t, sn);
    const snap = await get(t, "/snapshot/CAM1?mode=live").done;
    assert.equal(snap.body, "LIVE-CAM1");
  } finally {
    await t.close();
  }
});

test("a /stream past the cap waits, then 503s with a clear error and does not touch the camera", async () => {
  const t = await setup({ STATION_LIVE_CALL_MAX: "2" });
  try {
    await streaming(t, "CAM1");
    await streaming(t, "CAM2");
    const started = Date.now();
    const out = await get(t, "/stream/CAM3").done;
    assert.equal(out.status, 503);
    assert.ok(Date.now() - started >= 90, "waited for a slot first");
    assert.match(JSON.parse(out.body).error, /station ST is at its live-call cap \(2\/2 open, STATION_LIVE_CALL_MAX\)/);
    assert.deepEqual(t.opens, ["CAM1", "CAM2"], "CAM3 was never opened");
  } finally {
    await t.close();
  }
});

test("a /stream that waits gets the slot a stream ending meanwhile frees", async () => {
  const t = await setup({ STATION_LIVE_CALL_MAX: "1", STATION_LIVE_CALL_WAIT_MS: "2000" });
  try {
    const one = await streaming(t, "CAM1");
    const two = get(t, "/stream/CAM2");
    await until(() => t.log.some((l) => l.includes("waiting for one to end")), "CAM2 waiting");
    one.req.destroy(); // the viewer of CAM1 leaves
    await until(() => t.feeds.CAM2?.length, "CAM2 opened once CAM1 ended");
    t.feeds.CAM2[0].end(Buffer.from("x"));
    assert.equal((await two.done).status, 200);
  } finally {
    await t.close();
  }
});

test("requests sharing one camera's live source share its slot", async () => {
  const t = await setup({ STATION_LIVE_CALL_MAX: "1" });
  try {
    await streaming(t, "CAM1");
    await streaming(t, "CAM1"); // ffmpeg reconnecting before the old request closed
    assert.equal((await get(t, "/stream/CAM2").done).status, 503);
  } finally {
    await t.close();
  }
});

test("a failed open gives its slot back", async () => {
  const t = await setup({ STATION_LIVE_CALL_MAX: "1" });
  try {
    t.plan.CAM1 = "fail";
    assert.equal((await get(t, "/stream/CAM1").done).status, 502);
    await streaming(t, "CAM2");
  } finally {
    await t.close();
  }
});

test("a /snapshot live burst at the cap answers from disk instead of failing", async () => {
  const t = await setup({ STATION_LIVE_CALL_MAX: "1", SNAPSHOT_LIVE: "1" });
  try {
    await streaming(t, "CAM1");
    const out = await get(t, "/snapshot/CAM2").done;
    assert.equal(out.status, 200);
    assert.ok(Buffer.concat(out.chunks).equals(JPEG), "the picture on disk");
    assert.deepEqual(t.bursts, [], "no live burst was taken");
    assert.ok(
      t.log.some((l) => l.includes("/snapshot CAM2") && l.includes("live-call cap")),
      "logged why",
    );
  } finally {
    await t.close();
  }
});

test("a /snapshot live burst holds a slot while it runs, and gives it back", async () => {
  const t = await setup({ STATION_LIVE_CALL_MAX: "1" });
  try {
    let release;
    t.burstGate = new Promise((r) => (release = r));
    const snap = get(t, "/snapshot/CAM2?mode=live");
    await until(() => t.bursts.length === 1, "burst running");
    assert.equal((await get(t, "/stream/CAM1").done).status, 503, "the burst holds the station's one slot");
    release();
    assert.equal((await snap.done).body, "LIVE-CAM2");
    await streaming(t, "CAM1");
  } finally {
    await t.close();
  }
});

test("a camera that is its own station shares one slot between its stream and a live burst", async () => {
  // Such a camera streams on the control client, and a burst there attaches to the running live source.
  const t = await setup({ STATION_LIVE_CALL_MAX: "1" }, { ownStation: true });
  try {
    await streaming(t, "CAM1");
    assert.equal((await get(t, "/snapshot/CAM1?mode=live").done).body, "LIVE-CAM1");
    assert.deepEqual(t.bursts, ["CAM1"]);
  } finally {
    await t.close();
  }
});

test("a camera on a T8N00 shares one slot between its stream and a live burst", async () => {
  const t = await setup({ STATION_LIVE_CALL_MAX: "1" }, { station: "T8N00EXAMPLE0000" });
  try {
    await streaming(t, "CAM1");
    assert.equal((await get(t, "/snapshot/CAM1?mode=live").done).body, "LIVE-CAM1");
    assert.deepEqual(t.bursts, ["CAM1"]);
  } finally {
    await t.close();
  }
});
