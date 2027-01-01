// restreamAudio on a device summary: true only when that view's RTSP restream carries
// live audio and both primers will answer RTSP DESCRIBE immediately.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { writeGo2rtcConfig } from "../go2rtc-config.mjs";
import { forgetAudioFormat, saveAudioFormat } from "../src/audio-primer.mjs";
import { createDeviceView } from "../src/device-view.mjs";
import { lastLiveKeyframeFile } from "../src/live-still.mjs";

// A primeable AAC-LC format (16 kHz stereo), the shape last-audio-<id>.json stores.
const FORMAT = { mpeg2: 0, profile: 1, rateIndex: 8, channels: 2 };
// Annex-B access unit whose first NALU is an H.264 SPS, so loadPrimer accepts it.
const KEYFRAME = Buffer.from([0x00, 0x00, 0x01, 0x67, 0x42, 0x00]);

function cameraDevice(sn, { views = [0], model = "T8170" } = {}) {
  return {
    describe: () => ({
      sn,
      name: sn,
      model,
      modelName: "SoloCam S340",
      codec: "camera",
      capabilities: ["camera", "video", "battery", "audio"],
    }),
    getProperties: () => ({}),
    camera: () => ({ views: () => views }),
  };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "restream-audio-"));
}

/** Device view over a temp data dir. Instant start and the stand-in picture default on. */
function viewOf(dir, device, cfg = {}) {
  return createDeviceView({
    eufy: { getDevice: async () => device, getP2pSessions: () => new Map() },
    state: { streaming: new Set() },
    eventImageDir: dir,
    cfg: { streamInstantStart: true, streamPlaceholder: true, ...cfg },
  });
}

test("restreamAudio is false when instant start is off", async () => {
  const dir = tmpDir();
  try {
    await saveAudioFormat(dir, "CAM1", FORMAT);
    const rec = await viewOf(dir, cameraDevice("CAM1"), { streamInstantStart: false }).describeDevice("CAM1");
    assert.equal(rec.restreamAudio, false);
    assert.equal(rec.views[0].restreamAudio, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restreamAudio is false when the restream does not carry live audio", async () => {
  const dir = tmpDir();
  try {
    await saveAudioFormat(dir, "CAM1", FORMAT);
    const rec = await viewOf(dir, cameraDevice("CAM1"), { liveAudio: false }).describeDevice("CAM1");
    assert.equal(rec.restreamAudio, false);
    assert.equal(rec.views[0].restreamAudio, false);

    const file = path.join(dir, "go2rtc.yaml");
    await writeGo2rtcConfig({ selfHost: "127.0.0.1", port: 3000, liveAudio: false, go2rtcConfig: file }, [
      { sn: "CAM1", stream: "/stream/CAM1" },
    ]);
    const yaml = fs.readFileSync(file, "utf8");
    assert.equal(yaml.includes("/audio/"), false);
    assert.match(yaml, /ffmpeg:http:\/\/127\.0\.0\.1:3000\/stream\/CAM1#video=copy#async#input=eufy_probe\n/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restreamAudio is false on a view the primers do not cover", async () => {
  const dir = tmpDir();
  try {
    await saveAudioFormat(dir, "CAM1", FORMAT);
    await saveAudioFormat(dir, "CAM1_view_1", FORMAT);
    const rec = await viewOf(dir, cameraDevice("CAM1", { views: [0, 1] })).describeDevice("CAM1");
    assert.equal(rec.restreamAudio, true);
    assert.equal(rec.views[0].restreamAudio, true);
    assert.equal(rec.views[1].restreamAudio, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restreamAudio is false before an audio format has been saved", async () => {
  const dir = tmpDir();
  try {
    const rec = await viewOf(dir, cameraDevice("CAM1")).describeDevice("CAM1");
    assert.equal(rec.restreamAudio, false);
    assert.equal(rec.views[0].restreamAudio, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restreamAudio is true when the primary restream carries audio and both primers answer at once", async () => {
  const dir = tmpDir();
  try {
    await saveAudioFormat(dir, "CAM1", FORMAT);
    const rec = await viewOf(dir, cameraDevice("CAM1")).describeDevice("CAM1");
    assert.equal(rec.restreamAudio, true);
    assert.deepEqual(rec.views, [
      {
        view: 0,
        id: "CAM1",
        stream: "/stream/CAM1",
        snapshot: "/snapshot/CAM1",
        lastScreen: "/last-screen/CAM1",
        restreamAudio: true,
      },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the next device summary carries restreamAudio once a format is saved, and drops it when forgotten", async () => {
  const dir = tmpDir();
  try {
    const { describeDevice } = viewOf(dir, cameraDevice("CAM1"));
    assert.equal((await describeDevice("CAM1")).restreamAudio, false);
    await saveAudioFormat(dir, "CAM1", FORMAT);
    assert.equal((await describeDevice("CAM1")).restreamAudio, true);
    await forgetAudioFormat(dir, "CAM1");
    assert.equal((await describeDevice("CAM1")).restreamAudio, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restreamAudio stays false when instant start has no picture to send yet", async () => {
  const dir = tmpDir();
  try {
    await saveAudioFormat(dir, "CAM1", FORMAT);
    const off = await viewOf(dir, cameraDevice("CAM1"), { streamPlaceholder: false }).describeDevice("CAM1");
    assert.equal(off.restreamAudio, false);
    await fs.promises.writeFile(lastLiveKeyframeFile(dir, "CAM1"), KEYFRAME);
    const on = await viewOf(dir, cameraDevice("CAM1"), { streamPlaceholder: false }).describeDevice("CAM1");
    assert.equal(on.restreamAudio, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restreamAudio stays false for a never-watched model with no known codec, which gets no stand-in", async () => {
  const dir = tmpDir();
  try {
    await saveAudioFormat(dir, "CAM1", FORMAT);
    const unknown = await viewOf(dir, cameraDevice("CAM1", { model: "T8999" })).describeDevice("CAM1");
    assert.equal(unknown.restreamAudio, false);
    await fs.promises.writeFile(lastLiveKeyframeFile(dir, "CAM1"), KEYFRAME);
    const kept = await viewOf(dir, cameraDevice("CAM1", { model: "T8999" })).describeDevice("CAM1");
    assert.equal(kept.restreamAudio, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restreamAudio counts a kept keyframe past STREAM_PRIMER_MAX_AGE_MS as none, as /stream does", async () => {
  const dir = tmpDir();
  try {
    await saveAudioFormat(dir, "CAM1", FORMAT);
    const file = lastLiveKeyframeFile(dir, "CAM1");
    await fs.promises.writeFile(file, KEYFRAME);
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(file, twoDaysAgo, twoDaysAgo);
    const cfg = { streamPlaceholder: false, streamPrimerMaxAgeMs: 86_400_000 };
    const stale = await viewOf(dir, cameraDevice("CAM1"), cfg).describeDevice("CAM1");
    assert.equal(stale.restreamAudio, false);
    const unlimited = await viewOf(dir, cameraDevice("CAM1"), { ...cfg, streamPrimerMaxAgeMs: 0 }).describeDevice(
      "CAM1",
    );
    assert.equal(unlimited.restreamAudio, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a device with no live video omits restreamAudio", async () => {
  const dir = tmpDir();
  try {
    const sensor = {
      describe: () => ({
        sn: "S1",
        name: "S1",
        model: "T8900",
        modelName: "Sensor",
        codec: "sensor",
        capabilities: ["contact"],
      }),
      getProperties: () => ({}),
    };
    const rec = await viewOf(dir, sensor).describeDevice("S1");
    assert.equal(rec.restreamAudio, undefined);
    assert.equal(rec.views, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
