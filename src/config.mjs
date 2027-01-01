// Environment → the immutable config + constants the whole bridge reads. Side-effect free (no mkdir,
// no process.exit) so it can be imported from tests; server.mjs owns the startup guards.
import path from "node:path";

export const SCHEMA_VERSION = 1; // bump on any breaking protocol change so an old frontend fails loudly

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? ""));
/** A positive whole number from an env value, else undefined (so the caller's default applies). */
const positiveInt = (v) => {
  const n = Number(v);
  return v != null && v !== "" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
};
/** A comma- or space-separated env value as a list of its non-empty entries. */
const list = (v) =>
  String(v ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);

/**
 * A warning when the bundled go2rtc can't fetch video from this bridge, else undefined: BRIDGE_HOST names one address,
 * while go2rtc asks for it on loopback (BRIDGE_SELF_HOST's default), which that bind refuses.
 */
export function selfHostWarning({ host, selfHost, go2rtcEnable }) {
  const loopback = (h) => h === "localhost" || h.startsWith("127.");
  if (!go2rtcEnable || !loopback(selfHost) || loopback(host) || host === "0.0.0.0" || host === "::") return undefined;
  return (
    `BRIDGE_HOST is ${host}, so the bridge doesn't answer on ${selfHost}, where go2rtc fetches the video: ` +
    "live view will fail with 'Connection refused'. Set BRIDGE_HOST to 0.0.0.0"
  );
}

/** The SDK event names broadcast to every connected WS client. */
export const FORWARDED_EVENTS = [
  "propertyChanged",
  "motion",
  "personDetected",
  "strangerDetected",
  "doorbellPress",
  "petDetection",
  "packageDelivered",
  "packageTaken",
  "packageStranded",
  "soundDetected",
  "cryingDetected",
  "vehicleDetected",
  "dogDetected",
  "armingModeChanged",
  "alarm",
  "lockState",
  "lockAlarm",
  "contactState",
  "batteryAlert",
  "ptzNotify",
  "smartLightState",
];

// The "something happened" pushes (not battery/arming/state changes) — these keep a camera's live
// feed warm and reset the battery rtspStream idle clock (see stream-idle.mjs).
export const DETECTION_EVENTS = new Set([
  "motion",
  "personDetected",
  "strangerDetected",
  "petDetection",
  "vehicleDetected",
  "dogDetected",
  "doorbellPress",
  "packageDelivered",
  "packageTaken",
  "packageStranded",
  "soundDetected",
  "cryingDetected",
]);

// HomeBase 3 `history_record_info.trigger_type`: 2 = motion recording, 4 = person recording (bridge #35,
// confirmed against a person-only vs all-motion camera pair). Drives the opt-in night-vision upgrade.
export const RECORD_TRIGGER_PERSON = 4;

export const PUSH_STALL_MS = 5 * 60_000; // push down (or never up) this long ⇒ events are dead ⇒ recover
export const SUSPEND_RELEASE_MS = 30_000; // no /stream pull this long while suspended ⇒ nobody's watching
export const STREAM_FAIL_BACKOFF_MAX_MS = 5 * 60_000; // cap on the exponential backoff after failed opens

/**
 * Parse the environment into the config + derived constants. `dbg` is a no-op unless BRIDGE_DEBUG is on.
 * BRIDGE_DEBUG=1 logs each WS command + control timing + P2P lifecycle; BRIDGE_DEBUG_P2P=1 additionally
 * routes the SDK's raw per-frame ConsoleLogger (very noisy).
 */
export function loadConfig(env = process.env) {
  const motionHistoryValue = env.EUFY_MOTION_HISTORY_POLL_MS?.trim();
  const interval = positiveInt(motionHistoryValue);
  const motionHistoryPollMs = interval >= 30_000 && interval <= 2_147_483_647 ? interval : undefined;
  const invalidMotionHistoryPollMs = !!motionHistoryValue && motionHistoryValue !== "0" && !motionHistoryPollMs;
  const cfg = {
    email: env.EUFY_EMAIL,
    password: env.EUFY_PASSWORD,
    country: env.EUFY_COUNTRY || "GB",
    host: env.BRIDGE_HOST || "0.0.0.0",
    port: Number(env.BRIDGE_PORT || 3000),
    session: env.EUFY_SESSION || "./data/.eufy-session.json",
    // Distinct per-install device identity. Unset → the SDK derives one from the account email, which is
    // STABLE but IDENTICAL for every client on the account — so a second client (a second bridge, or the
    // phone app under some conditions) presents the same identity and the two displace each other's
    // session / split push delivery. Set a unique value per bridge when you run more than one on an account.
    openudid: env.BRIDGE_OPENUDID || undefined,
    // For push that connects but stays silent (see legacy-push.mjs). The code is that sign-in's 2FA code.
    legacyPush: truthy(env.EUFY_LEGACY_PUSH),
    legacyPushCode: env.EUFY_LEGACY_PUSH_CODE?.trim() || undefined,
    go2rtcConfig: env.GO2RTC_CONFIG || "./go2rtc.yaml",
    // Toggle for the bundled go2rtc process. Useful when running go2rtc as a separate container/service
    // instead of the one bundled here. Default ON to match existing behavior; set GO2RTC_ENABLE=0 to skip
    // spawning it.
    go2rtcEnable: env.GO2RTC_ENABLE == null ? true : truthy(env.GO2RTC_ENABLE),
    // The ports go2rtc listens on. The generated go2rtc.yaml, the `stream.start` RTSP URL and the
    // consumer probe all read these, so moving go2rtc off a port another go2rtc already holds (Frigate's,
    // or the go2rtc add-on beside a host-networked bridge) is one variable, not a hand-edited YAML.
    go2rtcApiPort: positiveInt(env.GO2RTC_API_PORT) ?? 1984,
    go2rtcRtspPort: positiveInt(env.GO2RTC_RTSP_PORT) ?? 8554,
    go2rtcWebrtcPort: positiveInt(env.GO2RTC_WEBRTC_PORT) ?? 8555,
    selfHost: env.BRIDGE_SELF_HOST || "127.0.0.1",
    // Cloud poll interval (ms). Unset → the SDK default (600000 = 10 min). Changeable live via the
    // config.set WS command. 0 disables polling.
    pollMs: env.EUFY_POLL_MS ? Number(env.EUFY_POLL_MS) : undefined,
    // Auto-off a BATTERY camera's live stream after this many ms with no detection event. It bleeds power
    // while its P2P live session is up, and go2rtc holds /stream open as long as anything consumes it —
    // so keep the feed only while detections are recent. Mains cameras are exempt. Default 5 min; 0 disables.
    streamIdleMs: env.STREAM_IDLE_MS != null ? Number(env.STREAM_IDLE_MS) : 300_000,
    // Battery-saver: a BATTERY camera left with the device's native `rtspStream` publish ON encodes
    // continuously and drains, even when nobody consumes it. If a battery device has rtspStream=true and
    // has been idle this long, turn rtspStream OFF on the device. Default 5 min; 0 disables.
    rtspIdleOffMs: env.RTSP_IDLE_OFF_MS != null ? Number(env.RTSP_IDLE_OFF_MS) : 300_000,
    // Battery-saver: when a /stream open FAILS (P2P connect timeout, no p2p_did, connection closed), go2rtc's
    // ffmpeg source keeps retrying into /stream every ~30s — and each retry opens a fresh P2P session,
    // waking the camera radio for nothing on a camera that can't connect. After a failure, refuse reopening
    // for this base window (doubling per consecutive failure, capped at STREAM_FAIL_BACKOFF_MAX_MS) so a
    // hammering consumer gets a fast 503 instead of a radio wake. Cleared on a successful open or a
    // detection. Default 30s (≈ one ffmpeg retry cycle); 0 disables.
    streamFailBackoffMs: env.STREAM_FAIL_BACKOFF_MS != null ? Number(env.STREAM_FAIL_BACKOFF_MS) : 30_000,
    // A live snapshot burst wakes a battery camera's radio for EVERY caller — and HA fetches a still per
    // camera whenever a dashboard renders or the HomeKit tiles refresh. On an account whose pushes carry
    // no thumbnail, `snapshotStored()` is always empty, so the burst is the only path and every tile costs
    // a wake (and a ~10-20s stall, past HA's 10s still timeout). Set SNAPSHOT_LIVE=0 to skip the burst and
    // answer from the retained/persisted thumbnail only. Default on — unchanged behaviour.
    // "auto" (default): wake the camera for a still only when it is MAINS-POWERED. A mains camera
    // answers a live burst for free; a battery one pays a radio wake for every fetch, and a host fetches
    // stills on a timer (HA re-pulls each camera tile), so the cost is continuous. `1` forces the burst
    // everywhere, `0` never — both remain available for hosts that want the old behaviour.
    snapshotLive: env.SNAPSHOT_LIVE == null || env.SNAPSHOT_LIVE === "auto" ? "auto" : truthy(env.SNAPSHOT_LIVE),
    // How long a BATTERY camera may stream continuously before the bridge is asked whether it is still
    // watched, handed to the SDK when /stream opens the session. The SDK bounds a battery stream to a budget
    // (default 45s) plus a 10s grace, then stops it unless the caller extends it. /stream extends it while
    // go2rtc still lists a consumer (see live-feed.mjs), and each extension lasts this long again. Unset
    // keeps the SDK default. Mains cameras ignore it, and closing the last viewer still ends the session at
    // once. Positive whole ms; anything else → default.
    streamBatteryBudgetMs: positiveInt(env.STREAM_BATTERY_BUDGET_MS),
    // The cap on those extensions: one battery stream is not kept going past this, watched or not — a
    // forgotten dashboard or a preloading card would otherwise hold a battery camera awake for good.
    // Default 10 min; 0 = no cap.
    streamBatteryMaxMs:
      env.STREAM_BATTERY_MAX_MS?.trim() === "0" ? 0 : (positiveInt(env.STREAM_BATTERY_MAX_MS) ?? 600_000),
    // Answer /stream at once with the camera's last live keyframe, repeated every STREAM_PRIMER_MS until the
    // live feed takes over (see stream-primer.mjs). Without it a sleeping battery camera answers too late for
    // Home Assistant's go2rtc, which waits a fixed 5 s for the RTSP DESCRIBE reply. Default on; 0 disables.
    streamInstantStart: env.STREAM_INSTANT_START == null ? true : truthy(env.STREAM_INSTANT_START),
    streamPrimerMs: positiveInt(env.STREAM_PRIMER_MS) ?? 500,
    // A kept keyframe older than this (by its file's mtime) is not used to answer /stream at once: it would
    // show a scene from days ago. The request then starts as if none were kept (the stand-in picture, or
    // waiting for live video). Default 24 h; 0 = no limit.
    streamPrimerMaxAgeMs:
      env.STREAM_PRIMER_MAX_AGE_MS?.trim() === "0" ? 0 : (positiveInt(env.STREAM_PRIMER_MAX_AGE_MS) ?? 86_400_000),
    // A camera with no kept keyframe yet (never watched through this bridge) starts with a stand-in picture
    // instead (stream-placeholder.mjs), so its first live view does not time out either. Default on; 0 = off.
    streamPlaceholder: env.STREAM_PLACEHOLDER == null ? true : truthy(env.STREAM_PLACEHOLDER),
    // How many times one /stream request tries to open the camera before it fails. A failed first attempt
    // has usually woken the camera, so a second one right after connects in a few seconds — instead of the
    // consumer giving up and the failure backoff refusing its retry. Default 3; 1 = the old behaviour.
    streamOpenAttempts: positiveInt(env.STREAM_OPEN_ATTEMPTS) ?? 3,
    // A request already answered with the kept keyframe (instant start) goes on retrying past
    // STREAM_OPEN_ATTEMPTS until this long after it started: a 4G camera can need over a minute to wake, and
    // the consumer keeps watching the kept picture meanwhile. Default 90s; 1 = attempts only.
    streamOpenBudgetMs: positiveInt(env.STREAM_OPEN_BUDGET_MS) ?? 90_000,
    streamOpenRetryPauseMs: positiveInt(env.STREAM_OPEN_RETRY_PAUSE_MS) ?? 1000, // between budget retries
    // The most live calls the bridge holds open to one station (an NVR or HomeBase) at once: /stream and /audio
    // feeds, and /snapshot live bursts. Such a station serves only a few (a T8N00 four); past that its calls fail
    // or decode corrupted. At the cap a /snapshot answers from disk, and a /stream waits STATION_LIVE_CALL_WAIT_MS
    // for a slot, then 503s (see station-calls.mjs). Default 0 = no cap.
    stationLiveCallMax: positiveInt(env.STATION_LIVE_CALL_MAX) ?? 0,
    // How long a /stream at the cap waits for a slot. Short: the consumer waits only 5 s for DESCRIBE, and the
    // primer that answers it starts after the wait. Default 2 s; 0 = refuse at once.
    stationLiveCallWaitMs:
      env.STATION_LIVE_CALL_WAIT_MS?.trim() === "0" ? 0 : (positiveInt(env.STATION_LIVE_CALL_WAIT_MS) ?? 2000),
    // Cameras whose live feed go2rtc converts to H.264 instead of passing through, by serial. For an
    // H.265 camera (a SoloCam S340; a camera with "High compression encoding" on) watched where H.265
    // does not play: over WebRTC, desktop Chrome receives the stream and decodes no frame, and a Raspberry
    // Pi's Chromium has no H.265 decoder at all. The feed itself is fine (it decodes cleanly in ffmpeg), so
    // converting it is the whole fix. It costs a software encode for as long as someone watches. Empty:
    // every camera is copied, as before.
    transcodeH264: list(env.TRANSCODE_H264),
    // Cameras served as video only, by serial: go2rtc gets no audio source for them. For a camera whose
    // sound the bridge cannot serve — /audio answers 404 because it sends aac-eld or g711a, or its microphone
    // is off. go2rtc dials a stream's audio sources before it answers any consumer that asks for audio, and
    // that failed dial (a live start, then the Opus loopback) took about 5 s on a mains T8410: as long as
    // Home Assistant's RTSP client waits, so its live view never opened. Empty: every camera keeps audio.
    noAudio: list(env.NO_AUDIO),
    // The width a converted feed is scaled to, its height following. Encoding is the cost, and it grows with
    // the picture: a 2880x1616 S340 converted at 1280 wide took about half a desktop core in real time.
    // Unset or empty: 1280, so a launcher that exports the variable empty gets the default too. Positive
    // whole pixels; anything else (0) keeps the camera's own size.
    transcodeWidth: positiveInt(env.TRANSCODE_WIDTH || 1280),
    // The bitrate cap of a converted feed, in kbit/s (ffmpeg's -maxrate; the buffer is two thirds of it).
    // Unset, empty or not a positive whole number: 1500, near what the cameras send themselves.
    transcodeMaxrateKbps: positiveInt(env.TRANSCODE_MAXRATE_KBPS) ?? 1500,
    // How long after the push /clip waits before downloading a HomeBase 2 recording, so the station has
    // finished writing it. Set it at least to the camera's clip length. Default 30s.
    clipSettleMs: env.CLIP_SETTLE_MS != null ? Number(env.CLIP_SETTLE_MS) : 30_000,
    // Save every recording a HomeBase 3 lists to this folder, as `<camera serial>/<YYYYMMDDTHHMMSSZ>.mp4`
    // (UTC start time); see recording-archive.mjs. Unset: nothing is saved. The station lists only the
    // current day's recordings, so recordings made while the bridge is down are saved only if it is back
    // before the station's midnight.
    recordingsDir: env.RECORDINGS_DIR || undefined,
    // How often the station's list is read for new recordings. Default 2 min.
    recordingsPollMs: positiveInt(env.RECORDINGS_POLL_MS) ?? 120_000,
    // How long after a recording ends it is downloaded, so the station has finished writing it. Default 10 s.
    recordingsSettleMs:
      env.RECORDINGS_SETTLE_MS?.trim() === "0" ? 0 : (positiveInt(env.RECORDINGS_SETTLE_MS) ?? 10_000),
    // Move saved recordings older than RECORDINGS_OLD_DAYS (default 30) from RECORDINGS_DIR to this folder,
    // keeping each one's path inside it. Unset: recordings stay in RECORDINGS_DIR.
    recordingsOldDir: env.RECORDINGS_OLD_DIR || undefined,
    recordingsOldDays: positiveInt(env.RECORDINGS_OLD_DAYS) ?? 30,
    // How often each HomeBase 3's storage figures are read (see station-storage.mjs). Default 30 min. 0 turns
    // the read off, and a HomeBase 3 then declares no storage properties.
    stationStoragePollMs:
      env.STATION_STORAGE_POLL_MS?.trim() === "0" ? 0 : (positiveInt(env.STATION_STORAGE_POLL_MS) ?? 1_800_000),
    // T8910 motion history recovery, opt-in. Avoid monopolising the shared P2P database lock.
    motionHistoryPollMs,
    // Event pre-warm: the SDK can speculatively open a camera's P2P session on a high-intent event
    // (doorbell/person/pet/package) so a following live view starts instantly. OFF by default here — it
    // holds a battery camera's radio open for ~28s per event. Set BRIDGE_PREWARM=1 to pre-warm on the four
    // events named in client.mjs (the SDK pre-warms on none unless the caller lists them).
    prewarm: truthy(env.BRIDGE_PREWARM),
    // "Last event" local-cover refresh over P2P. On every detection the bridge queries the HomeBase's
    // history DB + local cover (and warms the face roster + last-event images at startup, and auto-heals
    // /event-image). On a camera with no readable local storage (e.g. a standalone mains T8423, no
    // HomeBase) those queries return nothing yet still fire ~26 P2P requests over ~4.5 min per detection —
    // which can hammer the camera into going offline. Set EUFY_LOCAL_EVENT_REFRESH=0 to skip them all
    // (the push-thumbnail path and live streaming are unaffected). Default ON. See bridge #139.
    localEventRefresh: env.EUFY_LOCAL_EVENT_REFRESH == null ? true : truthy(env.EUFY_LOCAL_EVENT_REFRESH),
    // Night-vision person-vs-motion: a camera unsure at trigger time pushes `motion` (3101) and only tags
    // the clip "person" after it analyses the recording — so HA shows motion for what the app calls a
    // person. When on, a `motion` push triggers a read of the freshest `history_record_info` record and,
    // if its `trigger_type` says person, the bridge re-emits `personDetected` (name "Unknown" — HB3 records
    // carry no person_id). Confirmed on HomeBase 3 (trigger_type 2=motion, 4=person); HB2's values are
    // unverified, so this is OFF by default. See bridge #35.
    personFromRecord: truthy(env.EUFY_PERSON_FROM_RECORD),
    // Offer `device.personHistory`: the names a station recognised in its recordings, to every client.
    nvrPersonHistory: truthy(env.EUFY_NVR_PERSON_HISTORY),
    // The owner's Local Advanced Encryption (vault) password. Lets a v8 (`v8_eufysecurity:`) "Last event"
    // cover be decoded with the account's vault key. Unset → v8 covers stay undecoded. Never logged.
    vaultPassword: env.EUFY_VAULT_PASSWORD || undefined,
    // Optional Anker Solix support — a SEPARATE Anker account (its own login + device backend), enabled
    // only when both SOLIX_EMAIL and SOLIX_PASSWORD are set. Independent of the eufy client; its own
    // persisted session file. Country falls back to the eufy country.
    solix:
      env.SOLIX_EMAIL && env.SOLIX_PASSWORD
        ? {
            email: env.SOLIX_EMAIL,
            password: env.SOLIX_PASSWORD,
            country: env.SOLIX_COUNTRY || env.EUFY_COUNTRY || "GB",
            session: env.SOLIX_SESSION || "./data/.solix-session.json",
            // Cadence of the scene backstop poll — the slow authed read that fills the gap fields
            // (battery temperature + a SOC cross-check) the MQTT push doesn't carry. Deliberately slow:
            // Anker throttles frequent reads, and realtime already comes from the push. Default 90s.
            scenePollMs: Number(env.SOLIX_SCENE_POLL_MS) || 90_000,
            // Login self-heal backoff: after a failed login the bridge retries on an escalating delay
            // (doubling from base, capped at max) rather than tight-looping — Anker throttles frequent
            // logins ("too frequent") and can escalate to a captcha. Base 15 min (past the throttle
            // window), cap 1 h. Raise if you still see throttling; there is rarely a reason to lower.
            retryBaseMs: Number(env.SOLIX_RETRY_BASE_MS) || 15 * 60 * 1000,
            retryMaxMs: Number(env.SOLIX_RETRY_MAX_MS) || 60 * 60 * 1000,
          }
        : undefined,
  };
  // Where the FCM push registration (token + seen-ids) is persisted, beside the session file. Without a
  // pushStore the SDK falls back to MemoryFcmStore and re-registers a fresh token on every restart —
  // wasted work, and it's what makes a same-identity collision bite rather than self-correct (issue #30).
  cfg.pushSession = path.join(path.dirname(cfg.session), ".eufy-fcm.json");
  cfg.legacyPushSession = path.join(path.dirname(cfg.session), ".eufy-legacy.json");
  // This install's stable identity (see bridge-id.mjs), in the same data dir.
  cfg.bridgeIdFile = path.join(path.dirname(cfg.session), ".bridge-id");

  const DEBUG = truthy(env.BRIDGE_DEBUG);
  const DEBUG_P2P = truthy(env.BRIDGE_DEBUG_P2P);
  // Also handed to the per-camera stream clients (streams.mjs), which otherwise log nothing.
  cfg.debugP2p = DEBUG_P2P;
  const dbg = (...a) => {
    if (DEBUG) console.log("[bridge:dbg]", ...a);
  };

  // Event log — a NARROW, always-on-by-default trace of just the realtime-event path: a push/semantic
  // event arriving, how many frontend (WS) clients it was broadcast to, and each "Last event" image
  // fetch. This is NOT the BRIDGE_DEBUG firehose — it fires only on real events, so it's quiet on an idle
  // system and is what a "why isn't Last event updating" report needs. Set BRIDGE_EVENT_LOG=0 to silence.
  const EVENT_LOG = env.BRIDGE_EVENT_LOG == null ? true : truthy(env.BRIDGE_EVENT_LOG);
  const eventLog = (...a) => {
    if (EVENT_LOG) console.log("[bridge:event]", ...a);
  };

  return {
    cfg,
    invalidMotionHistoryPollMs,
    SCHEMA_VERSION,
    DEBUG,
    DEBUG_P2P,
    dbg,
    EVENT_LOG,
    eventLog,
    eventImageDir: path.dirname(cfg.session), // last-event thumbnails live beside the session file
    FORWARDED_EVENTS,
    DETECTION_EVENTS,
    PUSH_STALL_MS,
    SUSPEND_RELEASE_MS,
    STREAM_FAIL_BACKOFF_MAX_MS,
  };
}
