// A battery camera watched only through /stream never pulls /audio, so its ADTS format was never
// saved and restreamAudio stayed false. View 0 opened through live() — the battery path — now keeps
// the format from the first audio frame, without pausing or delaying the video Readable.
// openReadable stays video-only.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { adtsFormat, lastAudioFormatFile, saveAudioFormat } from "../src/audio-primer.mjs";

process.env.BRIDGE_STREAM_CONSUMER_LOG_MS = "0"; // no real HTTP at :1984 from the consumer probe
const { createHttpHandler } = await import("../src/http-routes.mjs");

// A T8200's first live ADTS header: AAC-LC, 16 kHz, stereo. Mono is the same header with one channel.
const STEREO = { mpeg2: 0, profile: 1, rateIndex: 8, channels: 2 };
const LIVE_FRAME = Buffer.from("fff16080181ffc211a", "hex");
const MONO_FRAME = Buffer.from("fff16040181ffc211a", "hex");

/** The SDK's live() consumer, as far as /stream uses it. */
class FakeConsumer extends EventEmitter {
  paused = false;
  pauses = 0;
  stopped = 0;
  pause() {
    this.paused = true;
    this.pauses++;
  }
  resume() {
    this.paused = false;
  }
  stop() {
    this.stopped++;
  }
}

async function until(cond, what) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

/** Fail if `file` is written during the next 200ms. A matching format must leave the old mtime. */
async function stays(file) {
  const start = Date.now();
  while (Date.now() - start < 200) {
    assert.ok(fs.statSync(file).mtimeMs < start - 1000, "format file was rewritten");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function readFormat(dir, id) {
  try {
    return JSON.parse(fs.readFileSync(lastAudioFormatFile(dir, id), "utf8"));
  } catch {
    return null;
  }
}

/** A bridge HTTP server over one fake camera. No describe() counts as battery, so /stream uses live(). */
async function setup({ views, describe } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-audio-"));
  const config = loadConfig({ EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw", STREAM_PLACEHOLDER: "0" });
  const state = createState();
  state.flags.ready = true;
  const t = { dir, state, consumers: [], readableOpens: 0, reads: [] };
  const camera = {
    ...(views ? { views: () => views } : {}),
    openReadable: async () => {
      t.readableOpens++;
      const feed = new PassThrough();
      t.reads.push(feed);
      return feed;
    },
    live: async () => {
      const c = new FakeConsumer();
      t.consumers.push(c);
      return c;
    },
  };
  const ctx = {
    ...config,
    state,
    eventImageDir: dir,
    eventLog: () => {},
    broadcast: () => {},
    noteStreamOpened: () => {},
    noteStreamFailure: () => {},
    streamBackoffMs: () => 0,
    dropStreamClient: () => {},
    streamClientFor: async () => ({
      getDevice: async () => ({
        ...(describe ? { describe } : {}),
        camera: () => camera,
      }),
    }),
  };
  const server = http.createServer((req, res) => void createHttpHandler(ctx)(req, res));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.port = server.address().port;
  t.close = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return t;
}

/** GET `urlPath`; resolves once headers arrive. Body chunks collect on `res.body`. */
function get(port, urlPath = "/stream/CAM1") {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: urlPath }, (res) => {
      res.body = [];
      // Listen for end before data: a stream that already finished emits end as the data listener is added.
      res.ended = new Promise((r) => res.on("end", r));
      res.on("data", (c) => res.body.push(c));
      res.req = req;
      resolve(res);
    });
    req.on("error", reject);
  });
}

test("the first audio frame on a /stream view-0 feed saves the ADTS format", async () => {
  const t = await setup();
  try {
    const pending = get(t.port);
    await until(() => t.consumers[0]?.listenerCount("audio") > 0, "the audio listener");
    const c = t.consumers[0];
    c.emit("video", { data: Buffer.from("V1") });
    const res = await pending;
    assert.equal(res.statusCode, 200);
    c.emit("audio", { codec: "aac-lc", data: LIVE_FRAME });
    await until(() => readFormat(t.dir, "CAM1")?.channels === 2, "the format file");
    assert.deepEqual(readFormat(t.dir, "CAM1"), STEREO);
    assert.equal(c.listenerCount("audio"), 0, "the listener detaches after the first frame");
    assert.equal(t.readableOpens, 0, "a battery /stream uses live(), not openReadable");
    const file = lastAudioFormatFile(t.dir, "CAM1");
    fs.utimesSync(file, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
    c.emit("audio", { codec: "aac-lc", data: MONO_FRAME });
    await stays(file);
    assert.deepEqual(readFormat(t.dir, "CAM1"), STEREO, "a later frame is not heard");
  } finally {
    await t.close();
  }
});

test("a same-format audio frame does not rewrite the saved format", async () => {
  const t = await setup();
  try {
    await saveAudioFormat(t.dir, "CAM1", STEREO);
    const file = lastAudioFormatFile(t.dir, "CAM1");
    const pending = get(t.port);
    await until(() => t.consumers[0]?.listenerCount("audio") > 0, "the audio listener");
    fs.utimesSync(file, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
    const c = t.consumers[0];
    c.emit("video", { data: Buffer.from("V1") });
    const res = await pending;
    assert.equal(res.statusCode, 200);
    c.emit("audio", { codec: "aac-lc", data: LIVE_FRAME });
    assert.equal(c.listenerCount("audio"), 0);
    await stays(file);
    assert.deepEqual(readFormat(t.dir, "CAM1"), STEREO);
  } finally {
    await t.close();
  }
});

test("a /stream view other than 0 does not save an audio format", async () => {
  const t = await setup({ views: [0, 1] });
  try {
    const pending = get(t.port, "/stream/CAM1?view=1");
    await until(() => t.consumers[0]?.listenerCount("video") > 0, "the view-1 feed");
    const c = t.consumers[0];
    assert.equal(c.listenerCount("audio"), 0, "view 1 does not listen for audio");
    c.emit("audio", { codec: "aac-lc", data: LIVE_FRAME });
    c.emit("video", { data: Buffer.from("V1") });
    const res = await pending;
    assert.equal(res.statusCode, 200);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fs.existsSync(lastAudioFormatFile(t.dir, "CAM1")), false);
    assert.equal(fs.existsSync(lastAudioFormatFile(t.dir, "CAM1_view_1")), false);
  } finally {
    await t.close();
  }
});

test("/audio of a view whose format is kept answers with silence, and stays up when only video arrives", async () => {
  const t = await setup({ views: [0, 1] });
  try {
    await saveAudioFormat(t.dir, "CAM1_view_1", STEREO);
    const res = await get(t.port, "/audio/CAM1?view=1");
    assert.equal(res.statusCode, 200);
    await until(() => t.consumers[0]?.listenerCount("audio") > 0, "the view-1 feed");
    t.consumers[0].emit("video", { data: Buffer.from("V1") });
    const heard = res.body.length;
    await until(() => res.body.length > heard + 2, "more silence after the video started");
    assert.deepEqual(adtsFormat(Buffer.concat(res.body)), STEREO);
  } finally {
    await t.close();
  }
});

test("video keeps flowing while audio frames arrive", async () => {
  const t = await setup();
  try {
    const pending = get(t.port);
    await until(() => t.consumers[0]?.listenerCount("audio") > 0, "the audio listener");
    const c = t.consumers[0];
    c.emit("audio", { codec: "aac-lc", data: LIVE_FRAME });
    c.emit("audio", { codec: "aac-lc", data: MONO_FRAME });
    assert.equal(c.pauses, 0, "audio does not pause the consumer");
    assert.equal(c.paused, false);
    assert.equal(c.listenerCount("audio"), 0);
    c.emit("video", { data: Buffer.from("V1") });
    const res = await pending;
    for (let i = 0; i < 4; i++) c.emit("audio", { codec: "g711a", data: Buffer.alloc(64) });
    c.emit("video", { data: Buffer.from("V2") });
    await until(() => Buffer.concat(res.body).equals(Buffer.from("V1V2")), "video bytes, with no audio mixed in");
    assert.equal(c.pauses, 0);
    assert.equal(c.paused, false);
    await until(() => readFormat(t.dir, "CAM1")?.channels === 2, "the first frame saved while video flowed");
    assert.deepEqual(readFormat(t.dir, "CAM1"), STEREO, "frames after the first are ignored");
  } finally {
    await t.close();
  }
});

test("openReadable does not learn an audio format", async () => {
  const t = await setup({ describe: () => ({ model: "T8410", capabilities: ["camera"] }) });
  try {
    const pending = get(t.port);
    await until(() => t.reads.length === 1, "openReadable");
    assert.equal(t.consumers.length, 0, "live() is not opened");
    t.reads[0].end(Buffer.from("V1"));
    const res = await pending;
    await until(() => Buffer.concat(res.body).toString() === "V1", "the openReadable bytes");
    assert.equal(res.statusCode, 200);
    assert.equal(fs.existsSync(lastAudioFormatFile(t.dir, "CAM1")), false);
  } finally {
    await t.close();
  }
});
