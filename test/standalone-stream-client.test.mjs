// Standalone cameras are their own station (`stationSn === sn`), so no sibling camera shares their P2P
// session. Opening a second client through streams.mjs creates a competing P2P session alongside the control
// client (`ctx.eufy`), which single-session standalone devices drop. Route own-station cameras through
// `ctx.eufy`, never pass the control client to `dropStreamClient`, and keep HomeBase-attached cameras on
// their dedicated per-camera stream client.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { silentAdtsFrame } from "../src/audio-primer.mjs";

process.env.BRIDGE_STREAM_CONSUMER_LOG_MS = "0"; // no real HTTP at :1984 from the consumer probe
const { createHttpHandler } = await import("../src/http-routes.mjs");

const VIDEO_FRAME = Buffer.from([0, 0, 0, 1, 0x65, 0x88]);
const ADTS_AUDIO = silentAdtsFrame({ mpeg2: 0, profile: 1, rateIndex: 8, channels: 1 });

function makeCamera({ openError, liveAudio = false } = {}) {
  let videoOpens = 0;
  let audioOpens = 0;
  return {
    get videoOpens() {
      return videoOpens;
    },
    get audioOpens() {
      return audioOpens;
    },
    camera: () => ({
      openReadable: async () => {
        videoOpens++;
        if (openError) throw openError;
        return Readable.from([VIDEO_FRAME]);
      },
      ...(liveAudio && {
        live: async () => {
          audioOpens++;
          if (openError) throw openError;
          const consumer = new EventEmitter();
          consumer.stop = () => {};
          setImmediate(() => {
            consumer.emit("audio", { codec: "aac-lc", sampleRate: 16000, channels: 1, data: ADTS_AUDIO });
            consumer.emit("stop");
          });
          return consumer;
        },
      }),
    }),
  };
}

function setup({ stations = {}, eufyDevices = {}, dedicatedDevices = {}, hasDeviceState = true } = {}) {
  const config = loadConfig({
    EUFY_EMAIL: "x@y.z",
    EUFY_PASSWORD: "pw",
    STREAM_OPEN_ATTEMPTS: "1",
    STREAM_PLACEHOLDER: "0",
  });
  const state = createState();
  state.flags.ready = true;
  const dedicatedOpens = [];
  const dropped = [];
  const failures = [];
  const eufy = {
    ...(hasDeviceState && {
      deviceState: (sn) => (sn in stations ? { sn, stationSn: stations[sn] } : { sn }),
    }),
    getDevice: async (sn) => {
      if (!eufyDevices[sn]) throw new Error(`unexpected control getDevice(${sn})`);
      return eufyDevices[sn];
    },
  };
  const ctx = {
    ...config,
    eufy,
    state,
    eventImageDir: undefined,
    eventLog: () => {},
    broadcast: () => {},
    noteStreamOpened: () => {},
    noteStreamFailure: (sn, reason) => void failures.push({ sn, reason }),
    streamBackoffMs: () => 0,
    streamClientFor: async (sn) => {
      dedicatedOpens.push(sn);
      return {
        getDevice: async (s) => {
          if (!dedicatedDevices[s]) throw new Error(`unexpected dedicated getDevice(${s})`);
          return dedicatedDevices[s];
        },
      };
    },
    dropStreamClient: (sn) => {
      dropped.push(sn);
      return true;
    },
  };
  return { handler: createHttpHandler(ctx), eufy, state, dedicatedOpens, dropped, failures };
}

async function pull(handler, urlPath) {
  const out = { chunks: [] };
  const res = new EventEmitter();
  res.writeHead = (code) => {
    out.code = code;
  };
  res.write = (c) => {
    out.chunks.push(Buffer.from(c));
    return true;
  };
  res.end = (body) => {
    if (body) out.chunks.push(Buffer.from(body));
    res.emit("finish");
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit("close");
  };
  const req = new EventEmitter();
  req.url = urlPath;
  req.headers = { host: "localhost" };
  await handler(req, res);
  // Wait for Readable.from() to finish piping if a 200 stream was opened.
  if (out.code === 200) await new Promise((r) => setImmediate(r));
  return out;
}

test("standalone camera (/stream) reuses ctx.eufy without opening a dedicated stream client", async () => {
  const feed = new PassThrough();
  feed.write(VIDEO_FRAME);
  let opens = 0;
  const solo = {
    camera: () => ({
      openReadable: async () => {
        opens++;
        return feed;
      },
    }),
  };
  const { handler, eufy, state, dedicatedOpens, dropped } = setup({
    stations: { SOLO1: "SOLO1" },
    eufyDevices: { SOLO1: solo },
  });
  const out = await pull(handler, "/stream/SOLO1");
  assert.equal(out.code, 200);
  assert.equal(opens, 1);
  assert.equal(await state.activeStreams.get("SOLO1")?.lease, eufy, "active stream lease resolves to ctx.eufy");
  assert.deepEqual(dedicatedOpens, [], "no competing streamClientFor session opened");
  assert.deepEqual(dropped, []);
  feed.end();
  await new Promise((r) => setImmediate(r));
});

test("standalone camera (/audio) also reuses ctx.eufy without opening a dedicated stream client", async () => {
  const solo = makeCamera({ liveAudio: true });
  const { handler, dedicatedOpens, dropped } = setup({
    stations: { SOLO1: "SOLO1" },
    eufyDevices: { SOLO1: solo },
  });
  const out = await pull(handler, "/audio/SOLO1");
  assert.equal(out.code, 200);
  assert.equal(solo.audioOpens, 1);
  assert.deepEqual(dedicatedOpens, [], "no competing streamClientFor session opened");
  assert.deepEqual(dropped, []);
});

test("failed open on a standalone camera arms backoff on each attempt without dropping ctx.eufy", async () => {
  const solo = makeCamera({ openError: new Error("P2P connect timeout") });
  const { handler, dedicatedOpens, dropped, failures } = setup({
    stations: { SOLO1: "SOLO1" },
    eufyDevices: { SOLO1: solo },
  });
  const first = await pull(handler, "/stream/SOLO1");
  const second = await pull(handler, "/stream/SOLO1");
  assert.equal(first.code, 502);
  assert.equal(second.code, 502);
  assert.equal(solo.videoOpens, 2);
  assert.deepEqual(dedicatedOpens, []);
  assert.deepEqual(dropped, [], "control client is never passed to dropStreamClient");
  assert.equal(failures.length, 2, "each failed open arms backoff independently");
});

test("HomeBase-attached camera keeps using a dedicated stream client and drops it on failure", async () => {
  const attached = makeCamera();
  const broken = makeCamera({ openError: new Error("P2P connect timeout") });
  const { handler, dedicatedOpens, dropped, failures } = setup({
    stations: { HUBCAM1: "HUB1", HUBCAM2: "HUB1" },
    dedicatedDevices: { HUBCAM1: attached, HUBCAM2: broken },
  });
  const ok = await pull(handler, "/stream/HUBCAM1");
  assert.equal(ok.code, 200);
  assert.equal(attached.videoOpens, 1);
  assert.deepEqual(dedicatedOpens, ["HUBCAM1"]);

  const fail = await pull(handler, "/stream/HUBCAM2");
  assert.equal(fail.code, 502);
  assert.deepEqual(dedicatedOpens, ["HUBCAM1", "HUBCAM2"]);
  assert.deepEqual(dropped, ["HUBCAM2"]);
  assert.equal(failures.length, 1);
});

test("T8N00-attached cameras stream on ctx.eufy, and a failed open does not drop it", async () => {
  const good = makeCamera();
  const broken = makeCamera({ openError: new Error("P2P connect timeout") });
  const { handler, dedicatedOpens, dropped, failures } = setup({
    stations: { NVRCAM1: "T8N00EXAMPLE0000", NVRCAM2: "T8N00EXAMPLE0000" },
    eufyDevices: { NVRCAM1: good, NVRCAM2: broken },
  });
  assert.equal((await pull(handler, "/stream/NVRCAM1")).code, 200);
  assert.equal((await pull(handler, "/stream/NVRCAM2")).code, 502);
  assert.equal(good.videoOpens, 1);
  assert.deepEqual(dedicatedOpens, []);
  assert.deepEqual(dropped, []);
  assert.equal(failures.length, 1);
});

test("camera without station topology metadata falls back to streamClientFor", async () => {
  const cam = makeCamera();
  const { handler, dedicatedOpens } = setup({
    hasDeviceState: false,
    dedicatedDevices: { CAM1: cam },
  });
  const out = await pull(handler, "/stream/CAM1");
  assert.equal(out.code, 200);
  assert.equal(cam.videoOpens, 1);
  assert.deepEqual(dedicatedOpens, ["CAM1"]);
});
