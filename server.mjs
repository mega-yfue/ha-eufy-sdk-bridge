// ha-eufy-sdk bridge — one process that logs into eufy ONCE and exposes the SDK to a frontend.
//
//   WS    :PORT/ws             control, state, events, AUTH   (the frontend talks to this)
//   HTTP  :PORT/stream/<sn>    live video (Annex-B)           (go2rtc pulls this)
//   HTTP  :PORT/audio/<sn>     live audio (ADTS AAC)          (go2rtc pulls this too)
//   HTTP  :PORT/snapshot/<sn>  a JPEG still
//   HTTP  :PORT/clip/<sn>      the latest detection's recording, as an mp4 (HomeBase 2)
//   HTTP  :PORT/recordings/<sn>          a camera's recordings today, or on ?day=YYYY-MM-DD (HomeBase 3)
//   HTTP  :PORT/recording/<sn>/<name>    one stored recording, as an mp4
//   HTTP  :PORT/healthz        liveness + auth state + which cameras are streaming
//
// This file is just the WIRING. Each concern lives in src/: config, the SDK client, the shared runtime
// state, auth/session, the liveness watchdog, startup warm-ups, boot, the device view, stream idle-off,
// and the HTTP + WS servers. A single `ctx` object carries config + client + state + each module's
// public functions; modules read their cross-module dependencies off `ctx` at call time, so wiring
// order here does not matter as long as `ctx` is whole before login begins.
import http from "node:http";
import fs from "node:fs";
import { loadConfig, selfHostWarning } from "./src/config.mjs";
import { checkWebRtcLibrary } from "./src/webrtc-check.mjs";
import { installConsoleRedaction } from "./src/redact.mjs";
import { installConsoleTimestamps } from "./src/log-time.mjs";
import { loadBridgeId } from "./src/bridge-id.mjs";
import { createState } from "./src/state.mjs";
import { createActivity } from "./src/activity.mjs";
import { createAvailability } from "./src/availability.mjs";
import { createEufy } from "./src/client.mjs";
import { createFaces } from "./src/faces.mjs";
import { createDeviceView } from "./src/device-view.mjs";
import { createWarmup } from "./src/warmup.mjs";
import { createStreamIdle } from "./src/stream-idle.mjs";
import { createWatchdog } from "./src/watchdog.mjs";
import { createAuth } from "./src/auth.mjs";
import { createBoot } from "./src/boot.mjs";
import { createGo2rtcRegistry } from "./src/go2rtc-registry.mjs";
import { createLockActivity } from "./src/lock-activity.mjs";
import { createSolix } from "./src/solix.mjs";
import { createClips } from "./src/clip.mjs";
import { createRecordings } from "./src/recordings.mjs";
import { createRecordingArchive } from "./src/recording-archive.mjs";
import { createPersonHistory } from "./src/nvr-person-history.mjs";
import { createMotionHistory } from "./src/motion-history.mjs";
import { createLegacyPush } from "./src/legacy-push.mjs";
import { createStationStorage } from "./src/station-storage.mjs";
import { createHttpHandler } from "./src/http-routes.mjs";
import { createWsServer } from "./src/ws-server.mjs";
import { closeStreamClients } from "./streams.mjs";

// Before anything logs: no echoed credential reaches the console (see redact.mjs).
installConsoleRedaction();
if (/^(1|true|yes|on)$/i.test(process.env.LOG_TIMESTAMPS ?? "")) installConsoleTimestamps();
const config = loadConfig();
const { cfg, DEBUG, DEBUG_P2P, EVENT_LOG, eventImageDir } = config;
if (config.invalidMotionHistoryPollMs)
  console.warn(
    "[bridge] EUFY_MOTION_HISTORY_POLL_MS must be an integer from 30000 to 2147483647 ms; motion history disabled",
  );

// last-event thumbnails live in the (mounted) data dir alongside the session file.
fs.mkdirSync(eventImageDir, { recursive: true });
if (DEBUG) console.log(`[bridge] BRIDGE_DEBUG on — verbose logging (p2p-firehose ${DEBUG_P2P ? "on" : "off"})`);
if (EVENT_LOG)
  console.log(
    '[bridge] event log ON — "[bridge:event]" lines trace each push event + "Last event" image fetch (set BRIDGE_EVENT_LOG=0 to silence)',
  );
// Say up front whether the T9000's WebRTC library loads on this platform (see webrtc-check.mjs).
void checkWebRtcLibrary().then(({ ok, line }) => (ok ? console.log(line) : console.warn(line)));
if (!cfg.email || !cfg.password) {
  console.error("[bridge] EUFY_EMAIL and EUFY_PASSWORD are required");
  process.exit(1);
}

// ── assemble ctx ────────────────────────────────────────────────────────────────────────────────────
const state = createState();
const eufy = createEufy(config);
const ctx = { ...config, eufy, state, bridgeId: loadBridgeId(cfg.bridgeIdFile) };

// Per-device "last heard locally" clock: any inbound event stamps the device alive, so liveness can trust
// local activity over the cloud `lastSeen` (which lies for devices that report locally, not to the cloud).
// Hearing from a device re-checks its reachability (availability.mjs).
const activity = createActivity({ onNote: (sn) => ctx.checkAvailability?.(sn) });
ctx.noteActivity = activity.noteActivity;
ctx.heardMs = activity.heardMs;

// Each factory reads its cross-module deps off ctx lazily, so this single merge is enough — nothing here
// is called until login/handlers run, by which point ctx is complete.
Object.assign(
  ctx,
  createFaces(ctx),
  createDeviceView(ctx),
  createAvailability(ctx),
  createWarmup(ctx),
  createStreamIdle(ctx),
  createWatchdog(ctx),
  createAuth(ctx),
  createGo2rtcRegistry(ctx),
  createBoot(ctx),
  createLockActivity(ctx),
  createSolix(ctx),
  createClips(ctx),
  createRecordings(ctx),
  createRecordingArchive(ctx),
  createPersonHistory(ctx),
  createStationStorage(ctx),
  createMotionHistory(ctx),
  createLegacyPush(ctx),
);

const httpServer = http.createServer(createHttpHandler(ctx));
Object.assign(ctx, createWsServer(ctx, httpServer)); // adds send / broadcast / handleMessage

// ── SDK event wiring ──────────────────────────────────────────────────────────────────────────────────
eufy.on("error", (e) => console.error(`[bridge] sdk error: ${e?.message ?? e}`));
// A kicked/invalid cloud token: the SDK has already cleared the session and reports it on `sessionExpired`.
ctx.listenForSessionExpiry();
// Push (FCM) liveness uses explicit transport connect/disconnect events.
eufy.on("pushConnect", () => {
  state.flags.pushConnected = true;
  state.flags.pushSince = Date.now();
  void ctx.registerLegacyPush();
});
eufy.on("pushDisconnect", () => {
  state.flags.pushConnected = false;
  state.flags.pushSince = Date.now();
});

// eufy answers a wrong country with the same `200/26108 Email address or password incorrect`
// it uses for a genuinely wrong password, which sends people to debug the one thing that isn't
// wrong (#60). The upstream code doesn't separate the two cases, so don't pretend to — just
// name the other candidate, since it is the one nobody thinks of.
const COUNTRY_HINT =
  " (if the credentials are definitely right, check EUFY_COUNTRY: it must be the country the" +
  " account was registered in)";

function loginFailureHint(e) {
  const msg = String(e?.message ?? e);
  return /26108|password incorrect/i.test(msg) ? msg + COUNTRY_HINT : msg;
}

// ── boot ───────────────────────────────────────────────────────────────────────────────────────────
async function main() {
  // Serve FIRST — the WS must be reachable so a client can drive 2FA/captcha before we're authed.
  httpServer.listen(cfg.port, cfg.host, () => console.log(`[bridge] listening on ${cfg.host}:${cfg.port}`));
  const unreachable = selfHostWarning(cfg);
  if (unreachable) console.warn(`[bridge] WARNING: ${unreachable}`);
  try {
    await ctx.applyLogin(await eufy.login());
  } catch (e) {
    console.error(`[bridge] login attempt failed: ${loginFailureHint(e)} — retry via WS 'auth.retrigger'`);
  }
  if (state.flags.ready) console.log("[bridge] logged in from a stored session");
  else
    console.log(`[bridge] auth required: ${ctx.authStatus().state} — drive it over WS /ws (auth.status / auth.submit)`);

  // Anker Solix is a separate account on a separate backend, so start it independently of the eufy
  // login above — its outcome never gates eufy devices. No-op unless SOLIX_* is configured.
  if (cfg.solix) void ctx.startSolix?.();
}

async function shutdown() {
  const { timers, flags } = state;
  if (timers.watchdog) clearInterval(timers.watchdog);
  if (timers.streamIdle) clearInterval(timers.streamIdle);
  if (timers.rtspIdle) clearInterval(timers.rtspIdle);
  if (timers.go2rtcRegistry) clearInterval(timers.go2rtcRegistry);
  clearInterval(timers.recordings);
  clearTimeout(timers.recordingsMidnight);
  timers.recordings = timers.recordingsMidnight = null; // a sweep still finishing plans no further read
  clearInterval(timers.stationStorage);
  clearTimeout(timers.stationStorageRetry);
  timers.stationStorage = null; // a read still finishing plans no retry
  ctx.stopMotionHistory();
  flags.go2rtcProc?.kill();
  await ctx.stopLockActivity();
  await closeStreamClients();
  await ctx.stopSolix?.();
  await eufy.disconnect?.();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((e) => {
  console.error("[bridge] fatal:", e);
  process.exit(1);
});
