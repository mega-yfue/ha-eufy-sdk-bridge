// Write go2rtc.yaml from the live device list, so a camera appears with nobody editing YAML.
//
// go2rtc (bundled in the image) is the ONLY media-protocol code in this project: it pulls the bridge's
// one HTTP Annex-B feed per camera and turns it into RTSP / WebRTC / MSE / HLS. Each camera becomes a
// go2rtc stream sourced from `ffmpeg:<the bridge's /stream URL>#video=copy` — copy, not transcode, so
// go2rtc only remuxes.
//
// The file contains real serials, so it is gitignored and generated at startup.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { parse, stringify } from "yaml";

// A device that carries live video: a describeDevice() summary with a `stream` path (capabilities
// include camera/video). This matches what HA turns into a camera entity — using deviceClass here
// would miss a camera the SDK downgrades to "other" for sitting behind a HomeBase (not direct P2P).
const isCamera = (d) => Boolean(d.stream);

// Models whose raw feed codec is known, so ffmpeg is told the format instead of probing for it.
const H264_MODELS = ["T8400", "T8410"];
const HEVC_MODELS = ["T8170"]; // SoloCam S340 (verified HEVC Annex-B)

/**
 * Whether a generated go2rtc source includes this view's live audio (the `/audio` URL and the Opus
 * loopback). `cfg.liveAudio === false` is the off switch (tests), honoured here so a device summary
 * cannot advertise audio the YAML left out.
 *
 * A camera listed in NO_AUDIO (`cfg.noAudio`) is left video-only too. go2rtc dials every audio source of a
 * stream before it answers a consumer that asks for audio, so an /audio the bridge cannot serve (a camera
 * sending aac-eld, a microphone that is off) costs a live start plus the failed Opus loopback first: about
 * 5 s on a mains T8410, as long as Home Assistant's RTSP client waits, so its live view never opened.
 */
export const restreamCarriesLiveAudio = (cfg, sn) => cfg?.liveAudio !== false && !cfg?.noAudio?.includes(sn);

// A converted camera's keyframe is rate-capped near the size the eufy cameras send themselves —
// uncapped, x264 made ~1.8 Mbit/s of a dusk picture that reached WebRTC with holes and froze the view.
const RATE_CAP = "#raw=-maxrate 1500k -bufsize 1000k";
// How a camera's video reaches go2rtc: copied, or converted to H.264 for the cameras listed in
// TRANSCODE_H264 (for H.265 cameras that won't play in a Pi's Chromium / Chrome WebRTC). Height is -2
// (x264 needs even dimensions; -1 can come out odd).
function videoParams(cfg, sn) {
  if (!cfg.transcodeH264?.includes(sn)) return "#video=copy";
  const size = cfg.transcodeWidth ? `#width=${cfg.transcodeWidth}#height=-2` : "";
  return `#video=h264${size}${RATE_CAP}`;
}

/** The same video/audio sources for startup YAML and cameras discovered after boot. */
export function cameraStreams(cfg, devices, { includeBackchannel = true } = {}) {
  const streams = new Map();
  for (const d of devices.filter(isCamera)) {
    // A stream id per camera serial; the source is this bridge's own HTTP feed.
    // `#async` makes ffmpeg stamp frames from the wall clock (-use_wallclock_as_timestamps 1 -async 1)
    // instead of trusting the camera's. The eufy feed starts at dts 0 and then jumps, which a consumer
    // reads as a broken stream: Home Assistant aborts with "Timestamp discontinuity detected: last dts =
    // 0, dts = 4219155056" seconds after the picture starts flowing. Re-stamping costs nothing here —
    // the feed is remuxed, not transcoded, and a live view has no timeline to preserve.
    // These indoor models supply raw H.264; probing can mistake it for MPEG audio/TS.
    // This battery model supplies raw H.265 (HEVC); declaring it skips ffmpeg's format probe, which on a
    // cold battery camera cost ~3 s before the first frame (measured on a T8170: 9.6-10.2 s -> 6.3-7.3 s).
    // Use a named template: inline {input} is interpreted as a go2rtc source replacement.
    const input = H264_MODELS.includes(d.model)
      ? "#input=eufy_h264"
      : HEVC_MODELS.includes(d.model)
        ? "#input=eufy_hevc"
        : "";
    // TRANSCODE_H264 names the physical camera, so every optical view it advertises is converted alike.
    const video = videoParams(cfg, d.sn);
    for (const view of (d.views ?? [{ id: d.sn, stream: d.stream }]).flatMap((view) => [
      view,
      ...(view.outputs ?? []),
    ])) {
      const base = `http://${cfg.selfHost}:${cfg.port}`;
      // Live audio is a second/third source; without it the restream is video-only and the device
      // summary's `restreamAudio` stays false (see restream-audio.mjs). `#raw=eufy_audio_timestamps`
      // is the whitespace-free named template go2rtc's dynamic-source API needs.
      const audioPath = view.stream.replace(/^\/stream\//, "/audio/");
      const sources = restreamCarriesLiveAudio(cfg, d.sn)
        ? [
            `ffmpeg:${base}${view.stream}${video}#async${input}`,
            `${base}${audioPath}`,
            `ffmpeg:${view.id}#audio=opus#raw=eufy_audio_timestamps`,
          ]
        : [`ffmpeg:${base}${view.stream}${video}#async${input}`];
      if (includeBackchannel && d.canTalk && view.id === d.sn) {
        sources.push(
          `exec:ffmpeg -fflags nobuffer -f alaw -ar 8000 -ac 1 -i - -c:a aac -ar 16000 -ac 2 -b:a 32k -flush_packets 1 -f adts -method POST ${base}/talkback/${d.sn}#backchannel=1`,
        );
      }
      streams.set(view.id, sources);
    }
  }
  return streams;
}

async function readConfig(cfg) {
  let text;
  try {
    text = await readFile(cfg.go2rtcConfig, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  const config = parse(text) ?? {};
  if (typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid saved go2rtc config");
  if (config.streams != null && (typeof config.streams !== "object" || Array.isArray(config.streams))) {
    throw new Error("Invalid saved go2rtc stream registry");
  }
  return config;
}

/** Retain complete source lists, including the scalar format used by older bridge releases. */
export async function configuredStreams(cfg) {
  // go2rtc 1.9.9's dynamic-source API rejects whitespace. The named template expands to the exact
  // filter used by earlier generated files, including for a camera absent from this discovery.
  const normalize = (source) =>
    typeof source === "string"
      ? source.replace(/#raw=-af asetpts=N\/SR\/TB(?=#|$)/g, "#raw=eufy_audio_timestamps")
      : source;
  return new Map(
    Object.entries((await readConfig(cfg)).streams ?? {}).map(([name, value]) => [
      name,
      Array.isArray(value) ? value.map(normalize) : normalize(value),
    ]),
  );
}

/** Persist a discovered source already present in go2rtc without replacing its active runtime entry. */
export async function rememberConfiguredStreams(cfg, streams) {
  const config = await readConfig(cfg);
  const missing = [...streams].filter(([name]) => !Object.hasOwn(config.streams ?? {}, name));
  if (!missing.length) return;
  config.streams = { ...config.streams, ...Object.fromEntries(missing) };
  await writeFile(cfg.go2rtcConfig, stringify(config, { lineWidth: 0 }), "utf8");
}

/** Source names belonging to the SDK's default or numbered optical views of one device. */
export function isDeviceStream(name, sn) {
  return name === sn || (name.startsWith(sn) && /^_view_(0|[1-9]\d*)$/.test(name.slice(sn.length)));
}

/** Only an explicit SDK deviceRemoved event retires a camera; an absent discovery entry does not. */
export async function forgetConfiguredDevice(cfg, sn) {
  const config = await readConfig(cfg);
  const names = Object.keys(config.streams ?? {}).filter((name) => isDeviceStream(name, sn));
  if (!names.length) return;
  for (const name of names) delete config.streams[name];
  await writeFile(cfg.go2rtcConfig, stringify(config, { lineWidth: 0 }), "utf8");
}

export async function writeGo2rtcConfig(cfg, devices) {
  const streams = await configuredStreams(cfg);
  for (const [name, sources] of cameraStreams(cfg, devices)) streams.set(name, sources);
  const lines = [
    "# generated by ha-eufy-sdk-bridge at startup — do not edit (contains real serials)",
    "api:",
    `  listen: ":${cfg.go2rtcApiPort ?? 1984}"`,
    "rtsp:",
    `  listen: ":${cfg.go2rtcRtspPort ?? 8554}"`,
    "webrtc:",
    `  listen: ":${cfg.go2rtcWebrtcPort ?? 8555}"`,
    "ffmpeg:",
    '  eufy_h264: "-analyzeduration 0 -probesize 32768 -f h264 -i {input}"',
    '  eufy_hevc: "-analyzeduration 0 -probesize 32768 -f hevc -i {input}"',
    '  eufy_audio_timestamps: "-af asetpts=N/SR/TB"',
  ];
  const yaml = lines.join("\n") + "\n" + stringify({ streams: Object.fromEntries(streams) }, { lineWidth: 0 });
  await mkdir(dirname(cfg.go2rtcConfig), { recursive: true }).catch(() => {});
  await writeFile(cfg.go2rtcConfig, yaml, "utf8");
  return devices.filter(isCamera).map((d) => d.sn);
}
