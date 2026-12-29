// POST /talkback/<sn> over a real loopback HTTP connection.
//
// - Non-loopback clients are rejected with 403.
// - A camera whose SDK camera().talkback is absent answers 404 and drops its lease.
// - Forwards incoming audio chunks to talk.write(), calls talk.end() on request end, and answers 200 on finished.
// - An early client close stops talkback and drops the lease.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";

process.env.BRIDGE_STREAM_CONSUMER_LOG_MS = "0";
const { createHttpHandler } = await import("../src/http-routes.mjs");

async function until(cond, what) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

async function setup({ hasTalkback = true, codec = "aac-lc", writeImpl } = {}) {
  const config = loadConfig({ EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw" });
  const state = createState();
  state.flags.ready = true;
  const t = { state, talks: [], dropped: [], events: [] };

  const camera = {
    ...(hasTalkback && {
      talkback: async () => {
        const talk = new EventEmitter();
        talk.codec = codec;
        talk.chunks = [];
        talk.ended = false;
        talk.stops = 0;
        talk.writable = () =>
          new Writable({
            highWaterMark: 8,
            write(chunk, _enc, cb) {
              talk.chunks.push(Buffer.from(chunk));
              if (writeImpl) return writeImpl(chunk, cb);
              cb();
            },
            final(cb) {
              talk.ended = true;
              cb();
            },
          });
        talk.stop = async () => {
          talk.stops++;
        };
        t.talks.push(talk);
        return talk;
      },
    }),
  };

  const ctx = {
    ...config,
    state,
    eventLog: (line) => void t.events.push(line),
    broadcast: () => {},
    noteStreamOpened: () => {},
    noteStreamFailure: () => {},
    streamBackoffMs: () => 0,
    dropStreamClient: (sn) => void t.dropped.push(sn),
    streamClientFor: async () => ({ getDevice: async () => ({ camera: () => camera }) }),
  };

  const handler = createHttpHandler(ctx);
  t.handler = handler;
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.port = server.address().port;
  t.close = () => new Promise((r) => server.close(r));
  return t;
}

test("POST /talkback/:sn returns 404 when camera().talkback is absent and drops the lease", async (t) => {
  const s = await setup({ hasTalkback: false });
  t.after(s.close);

  const res = await fetch(`http://127.0.0.1:${s.port}/talkback/CAM1`, { method: "POST", body: "abc" });
  assert.equal(res.status, 404);
  assert.deepEqual(s.dropped, ["CAM1"]);
});

test("POST /talkback/:sn rejects non-loopback requests with 403", async (t) => {
  const s = await setup({ hasTalkback: true });
  t.after(s.close);

  let statusCode;
  let body = "";
  const req = new EventEmitter();
  req.method = "POST";
  req.url = "/talkback/CAM1";
  req.headers = { host: "127.0.0.1:3000" };
  req.socket = { remoteAddress: "192.168.1.50" };
  const res = {
    writeHead(code) {
      statusCode = code;
    },
    end(chunk) {
      if (chunk) body += chunk;
    },
  };
  await s.handler(req, res);
  assert.equal(statusCode, 403);
  assert.match(body, /loopback/);
  assert.equal(s.talks.length, 0);
});

test("POST /talkback/:sn forwards chunks, calls end() on request end, and responds 200 on finished", async (t) => {
  const s = await setup({ hasTalkback: true });
  t.after(s.close);

  const { status, body } = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: "/talkback/CAM1", method: "POST" }, (res) => {
      let data = "";
      res.on("data", (d) => (data += d));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.write(Buffer.from("chunk1"));
    req.write(Buffer.from("chunk2"));
    req.end();

    void until(() => s.talks[0]?.ended === true, "talk.end() called").then(() => {
      s.talks[0].emit("finished");
    });
  });

  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(body), { ok: true });
  assert.equal(Buffer.concat(s.talks[0].chunks).toString(), "chunk1chunk2");
  assert.equal(s.talks[0].stops, 1);
  assert.deepEqual(s.dropped, ["CAM1"]);
});

test("POST /talkback/:sn stops talkback and drops the lease on an early client close", async (t) => {
  const s = await setup({ hasTalkback: true });
  t.after(s.close);

  const req = http.request({ host: "127.0.0.1", port: s.port, path: "/talkback/CAM1", method: "POST" });
  req.on("error", () => {});
  req.write(Buffer.from("partial"));
  await until(() => s.talks.length === 1 && s.talks[0].chunks.length > 0, "talkback opened and chunk received");

  req.destroy();
  await until(() => s.talks[0].stops === 1 && s.dropped.includes("CAM1"), "talkback stopped and lease dropped");
  assert.equal(s.talks[0].ended, false);
});

test("POST /talkback/:sn rejects non-aac-lc codecs with 415, stops talkback, and drops the lease", async (t) => {
  const s = await setup({ hasTalkback: true, codec: "aac-eld" });
  t.after(s.close);

  const res = await fetch(`http://127.0.0.1:${s.port}/talkback/CAM1`, { method: "POST", body: "abc" });
  assert.equal(res.status, 415);
  const body = await res.json();
  assert.match(body.error, /aac-eld/);
  assert.deepEqual(s.events, ["/talkback CAM1 refused: the camera plays aac-eld, the bridge sends aac-lc"]);
  assert.equal(s.talks.length, 1);
  assert.equal(s.talks[0].stops, 1);
  assert.deepEqual(s.dropped, ["CAM1"]);
});

test("POST /talkback/:sn pipes through talk.writable() so backpressure pauses the request until drained", async (t) => {
  const callbacks = [];
  const s = await setup({
    hasTalkback: true,
    writeImpl: (_chunk, cb) => {
      callbacks.push(cb);
    },
  });
  t.after(s.close);

  const req = new PassThrough({ highWaterMark: 8 });
  req.method = "POST";
  req.url = "/talkback/CAM1";
  req.headers = { host: "127.0.0.1:3000" };
  req.socket = { remoteAddress: "127.0.0.1" };
  const res = {
    headersSent: false,
    writeHead() {
      this.headersSent = true;
    },
    end() {},
  };

  await s.handler(req, res);
  assert.equal(s.talks.length, 1);

  // First chunk exceeds highWaterMark (8) while its callback is held, so pipe() pauses req.
  req.write(Buffer.from("1234567890"));
  req.write(Buffer.from("abcdefghij"));
  await until(() => callbacks.length === 1, "first chunk reached writable()");
  assert.equal(req.readableFlowing, false);

  // Releasing the held callback drains the Writable and resumes req for the queued second chunk.
  callbacks.shift()();
  await until(() => callbacks.length === 1 && s.talks[0].chunks.length === 2, "second chunk flowed after drain");
  callbacks.shift()();

  req.end();
  await until(() => s.talks[0].ended === true, "writable() final ended talkback");
  s.talks[0].emit("finished");
});
