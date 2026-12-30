// /clip/<sn> serves the recording a HomeBase 2 stored for a camera's latest detection. Drives the real
// handler and clip module against a fake SDK camera and a fake muxer, so neither a station nor ffmpeg is
// needed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createHttpHandler } from "../src/http-routes.mjs";
import { createClips, labelHvc1, muxArgs, muxMp4 } from "../src/clip.mjs";

const PUSH = { deviceSn: "CAM1", cipher: 241, payload: { p: "20260101120000" } };

/** A handler over one camera; `download` stands in for the SDK's `downloadRecording`. */
function setup({ download = async () => ({ video: Buffer.from("V"), frames: 10 }), settleMs = "0" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-"));
  const calls = { download: [], mux: 0 };
  const cam = {};
  if (download)
    cam.downloadRecording = async (opts) => {
      calls.download.push(opts);
      return download(opts);
    };
  const config = loadConfig({ EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw", CLIP_SETTLE_MS: settleMs });
  const state = createState();
  state.flags.ready = true;
  const ctx = {
    ...config,
    state,
    eventImageDir: dir,
    eventLog: () => {},
    authStatus: () => ({ status: "ok" }),
    eufy: { getDevice: async () => ({ camera: () => cam }) },
    muxClip: async (clip, out) => {
      calls.mux += 1;
      await fs.promises.writeFile(out, Buffer.concat([Buffer.from("MP4:"), clip.video]));
    },
  };
  Object.assign(ctx, createClips(ctx));
  return { handler: createHttpHandler(ctx), ctx, calls, dir };
}

async function get(handler, url = "/clip/CAM1") {
  const out = {};
  const res = {
    writeHead(code, headers) {
      out.code = code;
      out.headers = headers;
    },
    end(body) {
      out.body = body;
    },
  };
  await handler({ url, headers: { host: "localhost" }, on() {} }, res);
  return out;
}

test("clip: 404 on a camera whose SDK offers no stored recordings", async () => {
  const { handler, ctx } = setup({ download: null });
  ctx.noteRecording(PUSH);
  const out = await get(handler);
  assert.equal(out.code, 404);
  assert.match(JSON.parse(out.body).error, /no stored recordings/);
});

test("clip: 409 until a push names a recording", async () => {
  const { handler, ctx, calls } = setup();
  ctx.noteRecording({ deviceSn: "CAM1", payload: {} }); // no recording, no cipher
  const out = await get(handler);
  assert.equal(out.code, 409);
  assert.equal(calls.download.length, 0);
});

test("clip: downloads the pushed recording under its cipher and serves the mp4", async () => {
  const { handler, ctx, calls, dir } = setup();
  ctx.noteRecording(PUSH);
  const out = await get(handler);
  assert.equal(out.code, 200);
  assert.equal(out.headers["content-type"], "video/mp4");
  assert.equal(out.body.toString(), "MP4:V");
  assert.deepEqual(calls.download, [{ recording: "20260101120000", cipherId: 241 }]);
  assert.deepEqual(fs.readdirSync(dir), ["last-clip-CAM1.mp4"]); // no leftover temp file
});

test("clip: a doorbell's push names its recording in file_path, kept with its codec prefix", async () => {
  const { handler, ctx, calls } = setup();
  // A T8214 on a HomeBase 2 sends no `p` (#156).
  ctx.noteRecording({ deviceSn: "CAM1", cipher: 45, payload: { file_path: "h264_20261026220441" } });
  const out = await get(handler);
  assert.equal(out.code, 200);
  assert.deepEqual(calls.download, [{ recording: "h264_20261026220441", cipherId: 45 }]);
});

test("clip: a push carrying both names uses `p`", async () => {
  const { handler, ctx, calls } = setup();
  ctx.noteRecording({ ...PUSH, payload: { p: "20260101120000", file_path: "h264_20260101120000" } });
  await get(handler);
  assert.deepEqual(calls.download, [{ recording: "20260101120000", cipherId: 241 }]);
});

test("clip: waits until the settle time has passed since the push", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { handler, ctx, calls } = setup({ settleMs: "30000" });
  ctx.noteRecording(PUSH);
  const pending = get(handler);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(29_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.download.length, 0); // the station may still be writing it
  t.mock.timers.tick(1_000);
  assert.equal((await pending).code, 200);
  assert.equal(calls.download.length, 1);
});

test("clip: the same recording is served again without a second download, a new one is fetched", async () => {
  const { handler, ctx, calls } = setup({ download: async (o) => ({ video: Buffer.from(o.recording) }) });
  ctx.noteRecording(PUSH);
  const [a, b] = await Promise.all([get(handler), get(handler)]);
  assert.equal((await get(handler)).body.toString(), "MP4:20260101120000");
  assert.deepEqual([a.code, b.code], [200, 200]);
  assert.equal(calls.download.length, 1); // two concurrent callers and a later one share one download
  ctx.noteRecording({ ...PUSH, payload: { p: "20260101120500" } });
  assert.equal((await get(handler)).body.toString(), "MP4:20260101120500");
  assert.equal(calls.download.length, 2);
});

test("clip: a failed download answers 502 with the SDK's reason, and the next request tries again", async () => {
  let fail = true;
  const { handler, ctx, calls } = setup({
    download: async () => {
      if (fail) throw Object.assign(new Error("transfer ended early"), { reason: "incomplete" });
      return { video: Buffer.from("V") };
    },
  });
  ctx.noteRecording(PUSH);
  const out = await get(handler);
  assert.equal(out.code, 502);
  assert.equal(JSON.parse(out.body).reason, "incomplete");
  fail = false;
  assert.equal((await get(handler)).code, 200);
  assert.equal(calls.download.length, 2);
});

test("muxArgs: H.265 is read as hevc and tagged hev1, and the camera's rate is set with -r", () => {
  const h265 = muxArgs({ codec: "h265", fps: 15, audio: Buffer.from("A") }, "v", "a", "out");
  assert.deepEqual(h265.slice(h265.indexOf("-r"), h265.indexOf("-r") + 6), ["-r", "15", "-f", "hevc", "-i", "v"]);
  assert.deepEqual(h265.slice(h265.indexOf("-tag:v"), h265.indexOf("-tag:v") + 2), ["-tag:v", "hev1"]);
  const h264 = muxArgs({ codec: "h264", fps: 0 }, "v", "a", "out");
  assert.ok(h264.includes("h264") && !h264.includes("-tag:v") && !h264.includes("-r") && !h264.includes("aac"));
  assert.ok(!muxArgs({ fps: 15 }, "v", "a", "out").includes("hevc")); // a HomeBase 2 clip names no codec
});

test("muxArgs: with pictures missing, the rest are spread over the recording's span", () => {
  const args = muxArgs({ fps: 15, frames: 445, missingFrames: 13, durationMs: 30_700 }, "v", "a", "out");
  assert.equal(args[args.indexOf("-r") + 1], "14.463"); // 444 intervals over 30.7 s, not 15
  const whole = muxArgs({ fps: 15, frames: 445, missingFrames: 0, durationMs: 29_600 }, "v", "a", "out");
  assert.equal(whole[whole.indexOf("-r") + 1], "15");
});

test("labelHvc1: renames the H.265 sample entry, and nothing else in the file", async () => {
  const box = (type, ...parts) => {
    const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
    const head = Buffer.alloc(8, type, "latin1");
    head.writeUInt32BE(body.length + 8, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const mp4 = (video) => {
    const stsd = (entry) => box("stsd", [0, 0, 0, 0, 0, 0, 0, 1], box(entry, "settings"));
    const large = Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from("mdat"), Buffer.alloc(8), Buffer.from("hev1")]);
    large.writeBigUInt64BE(BigInt(large.length), 8); // a 64-bit size
    const moov = box("moov", box("udta", "hev1"), box("trak", stsd("mp4a")), box("trak", stsd(video)));
    return [Buffer.concat([box("ftyp", "isom"), moov, large]), Buffer.concat([box("ftyp", "isom"), large, moov])];
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hvc1-"));
  const file = path.join(dir, "clip.mp4");
  try {
    for (const [from, to] of [
      ["hev1", "hvc1"],
      ["avc1", "avc1"],
    ])
      for (const i of [0, 1]) {
        fs.writeFileSync(file, mp4(from)[i]);
        await labelHvc1(file);
        assert.deepEqual(fs.readFileSync(file), mp4(to)[i]);
      }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("muxMp4: a failed write leaves no stream file behind", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-"));
  const out = path.join(dir, "clip.mp4");
  fs.mkdirSync(`${out}.aac`); // the audio cannot be written
  await assert.rejects(muxMp4({ video: Buffer.from("V"), audio: Buffer.from("A") }, out));
  assert.deepEqual(fs.readdirSync(dir), ["clip.mp4.aac"]); // the video's temp file is gone
});
