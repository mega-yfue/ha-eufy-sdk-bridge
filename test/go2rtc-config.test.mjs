// The generated go2rtc config is what every consumer ends up pulling, so its source lines carry the
// flags that decide whether a stream is usable. `#async` re-stamps frames from the wall clock: without
// it the eufy feed's own timestamps (dts 0, then a jump) make Home Assistant abort a picture that is
// already flowing — "Timestamp discontinuity detected: last dts = 0, dts = 4219155056". Audio is read by
// go2rtc itself: `ffmpeg:…#audio=copy` cannot write raw ADTS to RTSP ("AAC with no global headers"), and
// a failed audio source takes the whole audio track with it.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";

import { restreamCarriesLiveAudio, writeGo2rtcConfig } from "../go2rtc-config.mjs";
import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createWsServer } from "../src/ws-server.mjs";

const cams = [
  { sn: "CAM1", stream: "/stream/CAM1" },
  { sn: "CAM2", stream: "/stream/CAM2" },
  { sn: "SENSOR1" }, // no stream path → not a camera, must not appear
];

async function generate(extra = {}, devices = cams) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "go2rtc-"));
  const file = path.join(dir, "go2rtc.yaml");
  const sns = await writeGo2rtcConfig({ selfHost: "127.0.0.1", port: 3000, ...extra, go2rtcConfig: file }, devices);
  return { yaml: fs.readFileSync(file, "utf8"), sns };
}

function savedConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "go2rtc-discovery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { selfHost: "127.0.0.1", port: 3000, go2rtcConfig: path.join(dir, "go2rtc.yaml") };
}

test("partial discovery preserves the saved camera's complete audio and optical-view sources", async (t) => {
  const cfg = savedConfig(t);
  await writeGo2rtcConfig(cfg, [
    {
      sn: "SAVED",
      model: "T8410",
      stream: "/stream/SAVED",
      views: [{ id: "SAVED_view_1", stream: "/stream/SAVED?view=1" }],
    },
  ]);
  const before = parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams.SAVED_view_1;

  await writeGo2rtcConfig(cfg, [{ sn: "LATE", stream: "/stream/LATE" }]);

  const after = parse(fs.readFileSync(cfg.go2rtcConfig, "utf8"));
  assert.deepEqual(after.streams.SAVED_view_1, before);
  assert.equal(after.streams.LATE.length, 3);
});

test("an empty discovery preserves previously generated streams", async (t) => {
  const cfg = savedConfig(t);
  await writeGo2rtcConfig(cfg, cams);
  const before = parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams;

  await writeGo2rtcConfig(cfg, []);

  assert.deepEqual(parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams, before);
});

test("legacy inline streams survive discovery of a different camera", async (t) => {
  const cfg = savedConfig(t);
  const legacy = "ffmpeg:http://127.0.0.1:3000/stream/LEGACY#video=copy";
  fs.writeFileSync(cfg.go2rtcConfig, `streams:\n  LEGACY: ${legacy}\n`);

  await writeGo2rtcConfig(cfg, [{ sn: "LATE", stream: "/stream/LATE" }]);

  assert.equal(parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams.LEGACY, legacy);
});

test("an unreadable saved registry is reported without overwriting its contents", async (t) => {
  const cfg = savedConfig(t);
  const broken = "streams: [unterminated\n";
  fs.writeFileSync(cfg.go2rtcConfig, broken);

  await assert.rejects(writeGo2rtcConfig(cfg, cams));

  assert.equal(fs.readFileSync(cfg.go2rtcConfig, "utf8"), broken);
});

test("every camera stream is generated with #async", async () => {
  const { yaml, sns } = await generate();
  assert.deepEqual(sns, ["CAM1", "CAM2"]);
  assert.match(
    yaml,
    /\n {2}CAM1:\n {4}- ffmpeg:http:\/\/127\.0\.0\.1:3000\/stream\/CAM1#video=copy#async#input=eufy_probe\n/,
  );
});

test("each camera's audio is read by go2rtc itself, with an Opus loopback for WebRTC", async () => {
  const { yaml } = await generate();
  assert.ok(
    yaml.includes(
      "#async#input=eufy_probe\n    - http://127.0.0.1:3000/audio/CAM1\n    - ffmpeg:CAM1#audio=opus#raw=eufy_audio_timestamps\n",
    ),
  );
  assert.equal(parse(yaml).ffmpeg.eufy_audio_timestamps, "-af asetpts=N/SR/TB");
  assert.ok(!yaml.includes("audio=copy"), "an ffmpeg copy of raw ADTS fails on RTSP and loses the audio track");
});

test("a camera listed in NO_AUDIO gets no audio source and no Opus loopback, others keep theirs", async () => {
  const { yaml } = await generate({ noAudio: ["CAM1"] });
  const { streams } = parse(yaml);
  assert.deepEqual(streams.CAM1, ["ffmpeg:http://127.0.0.1:3000/stream/CAM1#video=copy#async#input=eufy_probe"]);
  assert.ok(streams.CAM2.includes("http://127.0.0.1:3000/audio/CAM2"));
  assert.equal(restreamCarriesLiveAudio({ noAudio: ["CAM1"] }, "CAM1"), false);
  assert.equal(restreamCarriesLiveAudio({ noAudio: ["CAM1"] }, "CAM2"), true);
});

test("secondary NVR audio and Opus loopback retain the advertised optical source", async () => {
  const { yaml } = await generate({}, [
    {
      sn: "CAMERA_S4",
      model: "T8E00",
      name: "Driveway PoE S4",
      deviceClass: "other",
      stream: "/stream/CAMERA_S4",
      views: [
        { view: 1, id: "CAMERA_S4_view_1", stream: "/stream/CAMERA_S4?view=1", snapshot: "/snapshot/CAMERA_S4?view=1" },
      ],
    },
  ]);
  assert.ok(
    yaml.includes(
      "CAMERA_S4_view_1:\n    - ffmpeg:http://127.0.0.1:3000/stream/CAMERA_S4?view=1#video=copy#async#input=eufy_probe\n    - http://127.0.0.1:3000/audio/CAMERA_S4?view=1\n    - ffmpeg:CAMERA_S4_view_1#audio=opus#raw=eufy_audio_timestamps\n",
    ),
  );
});

// An H.265 camera plays nowhere that lacks an H.265 decoder (a Pi's Chromium, WebRTC in desktop Chrome),
// so a listed camera is converted to H.264, scaled, with an even height, and rate-capped (go2rtc-config.mjs
// says why: uncapped, the live view froze); the rest are still copied.
const CAP = "#raw=-maxrate 1500k -bufsize 1000k";

test("a camera listed for transcoding is converted to H.264 at the set width, rate-capped", async () => {
  const { yaml } = await generate({ transcodeH264: ["CAM2"], transcodeWidth: 1280 });
  assert.ok(
    yaml.includes(
      `    - ffmpeg:http://127.0.0.1:3000/stream/CAM2#video=h264#width=1280#height=-2${CAP}#async#input=eufy_probe\n`,
    ),
  );
  assert.ok(yaml.includes("    - ffmpeg:http://127.0.0.1:3000/stream/CAM1#video=copy#async#input=eufy_probe\n"));
});

test("a converted camera takes the configured bitrate cap, its buffer two thirds of it", async () => {
  const { yaml } = await generate({ transcodeH264: ["CAM2"], transcodeMaxrateKbps: 3000 });
  assert.ok(
    yaml.includes(
      "    - ffmpeg:http://127.0.0.1:3000/stream/CAM2#video=h264#raw=-maxrate 3000k -bufsize 2000k#async#input=eufy_probe\n",
    ),
  );
});

test("a camera listed for transcoding keeps its own size when no width is set, still rate-capped", async () => {
  const { yaml } = await generate({ transcodeH264: ["CAM2"] });
  assert.ok(yaml.includes(`    - ffmpeg:http://127.0.0.1:3000/stream/CAM2#video=h264${CAP}#async#input=eufy_probe\n`));
});

test("a device without a stream path is left out", async () => {
  const { yaml } = await generate();
  assert.ok(!yaml.includes("SENSOR1"), "non-camera devices must not become go2rtc streams");
});

test("go2rtc listens on 1984/8554/8555 by default", async () => {
  const { yaml } = await generate();
  assert.match(yaml, /api:\n  listen: ":1984"\nrtsp:\n  listen: ":8554"\nwebrtc:\n  listen: ":8555"\n/);
});

test("moved go2rtc ports reach both the YAML and the stream.start RTSP URL", async () => {
  const ctx = loadConfig({
    EUFY_EMAIL: "x@y.z",
    EUFY_PASSWORD: "pw",
    GO2RTC_API_PORT: "11984",
    GO2RTC_RTSP_PORT: "18554",
    GO2RTC_WEBRTC_PORT: "18555",
  });
  const { yaml } = await generate(ctx.cfg);
  assert.match(yaml, /api:\n  listen: ":11984"\nrtsp:\n  listen: ":18554"\nwebrtc:\n  listen: ":18555"\n/);

  ctx.state = createState();
  ctx.state.flags.ready = true; // stream.start needs an authenticated session
  ctx.eufy = {};
  Object.assign(ctx, createWsServer(ctx, http.createServer()));
  const sent = [];
  const ws = { readyState: 1, OPEN: 1, send: (s) => sent.push(JSON.parse(s)) };
  await ctx.handleMessage(ws, Buffer.from(JSON.stringify({ id: 1, cmd: "stream.start", sn: "CAM1" })));
  assert.equal(sent[0].rtsp, "rtsp://127.0.0.1:18554/CAM1");
});

test("known indoor H.264 feeds bypass format probing without transcoding or losing #async", async () => {
  const { yaml, sns } = await generate({}, [
    { sn: "INDOOR1", model: "T8400", stream: "/stream/INDOOR1" },
    { sn: "INDOOR2", model: "T8410", stream: "/stream/INDOOR2" },
    { sn: "OTHER", model: "T8416", stream: "/stream/OTHER" },
    { sn: "UNKNOWN", stream: "/stream/UNKNOWN" },
  ]);
  assert.deepEqual(sns, ["INDOOR1", "INDOOR2", "OTHER", "UNKNOWN"]);
  assert.ok(
    yaml.includes(
      'ffmpeg:\n  eufy_h264: "-thread_type slice -analyzeduration 0 -probesize 32768 -f h264 -i {input}"\n',
    ),
  );
  for (const sn of ["INDOOR1", "INDOOR2"]) {
    assert.ok(
      yaml.includes(`${sn}:\n    - ffmpeg:http://127.0.0.1:3000/stream/${sn}#video=copy#async#input=eufy_h264\n`),
    );
  }
  for (const sn of ["OTHER", "UNKNOWN"]) {
    assert.ok(
      yaml.includes(`${sn}:\n    - ffmpeg:http://127.0.0.1:3000/stream/${sn}#video=copy#async#input=eufy_probe\n`),
    );
  }
});

test("a known H.265 feed bypasses format probing with the eufy_hevc template", async () => {
  const { yaml } = await generate({}, [
    { sn: "SOLO", model: "T8170", stream: "/stream/SOLO" },
    { sn: "LOCK", model: "T8530", stream: "/stream/LOCK" },
    { sn: "INDOOR", model: "T8410", stream: "/stream/INDOOR" },
  ]);
  assert.ok(
    yaml.includes('  eufy_hevc: "-thread_type slice -analyzeduration 0 -probesize 32768 -f hevc -i {input}"\n'),
  );
  // A model that is not listed is probed for its codec, but not for its frame rate (~3 s per start).
  assert.ok(yaml.includes('  eufy_probe: "-thread_type slice -analyzeduration 0 -probesize 32768 -i {input}"\n'));
  assert.ok(yaml.includes("SOLO:\n    - ffmpeg:http://127.0.0.1:3000/stream/SOLO#video=copy#async#input=eufy_hevc\n"));
  // The T8530 has sent both H.264 and H.265 depending on how its live view starts: keep the probe.
  assert.ok(yaml.includes("LOCK:\n    - ffmpeg:http://127.0.0.1:3000/stream/LOCK#video=copy#async#input=eufy_probe\n"));
  assert.ok(
    yaml.includes("INDOOR:\n    - ffmpeg:http://127.0.0.1:3000/stream/INDOOR#video=copy#async#input=eufy_h264\n"),
  );
});

test("the input selection also preserves advertised optical-view paths", async () => {
  const { yaml } = await generate({}, [
    {
      sn: "INDOOR",
      model: "T8410",
      stream: "/stream/INDOOR",
      views: [{ id: "INDOOR_MAIN", stream: "/stream/INDOOR?view=main" }],
    },
  ]);
  assert.ok(
    yaml.includes(
      "INDOOR_MAIN:\n    - ffmpeg:http://127.0.0.1:3000/stream/INDOOR?view=main#video=copy#async#input=eufy_h264\n",
    ),
  );
});

// TRANSCODE_H264 lists physical cameras, so a dual-lens camera (an S4) has both of its views converted,
// each keeping its own id and query. Shape from fubo08's S4/E40 inventory on #151.
test("a camera listed for transcoding has every optical view converted", async () => {
  const { yaml } = await generate({ transcodeH264: ["DUAL"], transcodeWidth: 1920 }, [
    {
      sn: "DUAL",
      model: "T8E00",
      stream: "/stream/DUAL",
      views: [
        { view: 0, id: "DUAL", stream: "/stream/DUAL" },
        { view: 1, id: "DUAL_view_1", stream: "/stream/DUAL?view=1" },
      ],
    },
    { sn: "SINGLE", model: "T8P00", stream: "/stream/SINGLE" },
  ]);
  assert.ok(
    yaml.includes(
      `    - ffmpeg:http://127.0.0.1:3000/stream/DUAL#video=h264#width=1920#height=-2${CAP}#async#input=eufy_probe\n`,
    ),
  );
  assert.ok(
    yaml.includes(
      `    - ffmpeg:http://127.0.0.1:3000/stream/DUAL?view=1#video=h264#width=1920#height=-2${CAP}#async#input=eufy_probe\n`,
    ),
  );
  assert.ok(yaml.includes("    - ffmpeg:http://127.0.0.1:3000/stream/SINGLE#video=copy#async#input=eufy_probe\n"));
});

test("go2rtc config includes the backchannel source only for talkback-capable cameras (primary view)", async () => {
  const { yaml } = await generate({}, [
    {
      sn: "TALKCAM",
      model: "T8200",
      stream: "/stream/TALKCAM",
      canTalk: true,
      views: [
        { view: 0, id: "TALKCAM", stream: "/stream/TALKCAM" },
        { view: 1, id: "TALKCAM_view_1", stream: "/stream/TALKCAM?view=1" },
      ],
    },
    { sn: "SILENTCAM", model: "T8500", stream: "/stream/SILENTCAM", canTalk: false },
  ]);
  const streams = parse(yaml).streams;
  assert.ok(streams.TALKCAM.some((s) => s.includes("/talkback/TALKCAM#backchannel=1")));
  assert.ok(!streams.TALKCAM_view_1.some((s) => s.includes("#backchannel=1")));
  assert.ok(!streams.SILENTCAM.some((s) => s.includes("#backchannel=1")));
});

// The SDK's talkback takes mono AAC-LC 16 kHz except on the T8200/T8201 (stereo), and go2rtc 1.11 sends an
// exec backchannel NUT unless the source names its format; the command reads raw A-law at 8 kHz.
test("the backchannel encodes mono except on a T8200/T8201, and asks go2rtc for raw A-law", async () => {
  const { yaml } = await generate({}, [
    { sn: "MONO", model: "T8214", stream: "/stream/MONO", canTalk: true },
    { sn: "STEREO", model: "T8201", stream: "/stream/STEREO", canTalk: true },
  ]);
  const { streams } = parse(yaml);
  const talk = (sn) => streams[sn].find((s) => s.includes("#backchannel=1"));
  assert.match(talk("MONO"), / -c:a aac -ar 16000 -ac 1 /);
  assert.match(talk("STEREO"), / -c:a aac -ar 16000 -ac 2 /);
  for (const sn of ["MONO", "STEREO"]) assert.ok(talk(sn).endsWith("#backchannel=1#format=pcm#audio=alaw/8000"));
});

// `<sn>_live` is for recorders: the same video and audio as `<sn>`, but `/stream?instant=0` waits for live
// video, so a clip does not start with seconds of the kept keyframe or the "waking up" stand-in.
test("each camera gets a <sn>_live recorder stream: same input hints and audio, ?instant=0, no backchannel", async () => {
  const { yaml } = await generate({}, [
    {
      sn: "DOOR",
      model: "T8170",
      stream: "/stream/DOOR",
      canTalk: true,
      views: [
        { view: 0, id: "DOOR", stream: "/stream/DOOR" },
        { view: 1, id: "DOOR_view_1", stream: "/stream/DOOR?view=1" },
      ],
    },
  ]);
  const { streams } = parse(yaml);
  assert.deepEqual(streams.DOOR_live, [
    "ffmpeg:http://127.0.0.1:3000/stream/DOOR?instant=0#video=copy#async#input=eufy_hevc",
    "http://127.0.0.1:3000/audio/DOOR",
    "ffmpeg:DOOR_live#audio=opus#raw=eufy_audio_timestamps",
  ]);
  // The primary stream is unchanged, talk backchannel included.
  assert.equal(streams.DOOR[0], "ffmpeg:http://127.0.0.1:3000/stream/DOOR#video=copy#async#input=eufy_hevc");
  assert.equal(streams.DOOR.length, 4);
  assert.ok(streams.DOOR[3].includes("/talkback/DOOR#backchannel=1"));
  // Instant start applies to the primary view only, so a secondary view gets no variant.
  assert.deepEqual(
    Object.keys(streams).filter((name) => name.endsWith("_live")),
    ["DOOR_live"],
  );
});

test("the recorder stream follows transcoding and NO_AUDIO like the primary stream", async () => {
  const { streams } = parse(
    (await generate({ transcodeH264: ["CAM1"], transcodeWidth: 1280, noAudio: ["CAM1"] })).yaml,
  );
  assert.deepEqual(streams.CAM1_live, [
    `ffmpeg:http://127.0.0.1:3000/stream/CAM1?instant=0#video=h264#width=1280#height=-2${CAP}#async#input=eufy_probe`,
  ]);
  assert.equal(streams.CAM2_live.length, 3);
  assert.equal(
    streams.CAM2_live[0],
    "ffmpeg:http://127.0.0.1:3000/stream/CAM2?instant=0#video=copy#async#input=eufy_probe",
  );
});
