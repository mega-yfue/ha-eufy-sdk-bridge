// The one-time post-login boot: wire the SDK event handlers, publish the go2rtc config, start go2rtc, arm
// the periodic sweeps, and flip `ready`. Guarded so it runs exactly once — a later re-auth calls it again
// but returns immediately, so listeners and timers are never double-wired. Non-critical warm-ups are
// kicked off after `ready` so they don't hold up serving.
import { spawn } from "node:child_process";
import { writeGo2rtcConfig } from "../go2rtc-config.mjs";
import { p2pNoticeSummary, settingsAnswerSummary } from "./p2p-trace.mjs";
import { createUndecodedPushTrace, notePushMessage, pushFieldSummary, pushObjectsShape } from "./push-trace.mjs";
import { createArmingConfirm } from "./arming-confirm.mjs";
import { RECORD_TRIGGER_PERSON } from "./config.mjs";
import { withArmingMode } from "./arming-mode.mjs";

// #35 night-vision upgrade timings. The person classification of a recording lands a few seconds after
// the motion push, so wait before reading the record; dedup a real person push for the same device.
const PERSON_UPGRADE_DELAY_MS = Number(process.env.EUFY_PERSON_FROM_RECORD_DELAY_MS) || 4000;
const PERSON_DEDUP_MS = 20_000;

/**
 * One-shot boot diagnostic: print each camera's station + P2P channel so a channel collision is visible in
 * the log. The SDK addresses a HomeBase-attached camera by (station, channel); when two cameras on one
 * HomeBase share a `device_channel`, or one states none, it refuses their media and per-channel commands
 * (`DeviceChannelUnresolvedError`) rather than address the wrong camera. Best-effort; never throws.
 */
async function logCameraChannelMap(eufy, cams) {
  const camSns = new Set(cams.map((c) => c.sn));
  const rows = (await eufy.getDevices())
    .filter((d) => camSns.has(d.sn))
    .map((d) => {
      const raw = d.raw?.device_channel;
      return {
        sn: d.sn,
        model: d.raw?.device_model ?? "?",
        station: d.stationSn ?? d.sn,
        raw: typeof raw === "number" ? raw : "∅",
        p2p: d.p2pDid ? "yes" : "no",
      };
    });
  if (!rows.length) return;
  console.log("[bridge] camera channel map (station  device_channel  sn  model):");
  for (const r of [...rows].sort(
    (a, b) => a.station.localeCompare(b.station) || String(a.raw).localeCompare(String(b.raw)),
  ))
    console.log(`  ${r.station}  ch=${r.raw}  ${r.sn}  ${r.model}  p2p=${r.p2p}`);
  // Flag same-station cameras sharing a raw device_channel (both-missing counts) — the collision signature.
  const byStationChannel = new Map();
  for (const r of rows) {
    const key = `${r.station}|${r.raw}`;
    let list = byStationChannel.get(key);
    if (!list) byStationChannel.set(key, (list = []));
    list.push(r.sn);
  }
  for (const [key, sns] of byStationChannel) {
    if (sns.length < 2) continue;
    const [station, raw] = key.split("|");
    console.log(
      `  ⚠ CHANNEL COLLISION on ${station} device_channel=${raw}: ${sns.join(", ")} — the SDK refuses their live video and per-channel commands (DeviceChannelUnresolvedError)`,
    );
  }
}

export function createBoot(ctx, spawnProcess = spawn) {
  const { cfg, eufy, DEBUG, SCHEMA_VERSION, dbg, DETECTION_EVENTS, FORWARDED_EVENTS } = ctx;
  const { flags, timers } = ctx.state;

  /** Spawn the bundled go2rtc against the generated config. Non-fatal if the binary isn't present (dev). */
  function startGo2rtc() {
    if (!cfg.go2rtcEnable) return;
    if (flags.go2rtcProc) return;
    try {
      flags.go2rtcProc = spawnProcess("go2rtc", ["-config", cfg.go2rtcConfig], { stdio: "inherit" });
      flags.go2rtcProc.on("error", (e) =>
        console.error(`[bridge] go2rtc not started (${e.message}) — WS/control still up`),
      );
      flags.go2rtcProc.on("exit", (code) => {
        console.error(`[bridge] go2rtc exited (${code})`);
        flags.go2rtcProc = undefined;
      });
    } catch (e) {
      console.error(`[bridge] go2rtc spawn failed: ${e?.message ?? e}`);
    }
  }

  /** Runs once, after a successful login: wire events, write go2rtc.yaml, start go2rtc, go ready. */
  async function completeBoot() {
    if (flags.ready || flags.booting) return;
    flags.booting = true;
    try {
      if (DEBUG) {
        eufy.on("p2pConnect", (sn) => dbg(`p2pConnect station=${sn}`));
        eufy.on("p2pClose", (sn) => dbg(`p2pClose station=${sn}`));
        eufy.on("commandAck", (info) => dbg(`commandAck ${JSON.stringify(info)}`));
        eufy.on("push", (ev) => {
          dbg(pushFieldSummary(ev));
          const objects = pushObjectsShape(ev);
          if (objects) dbg(objects);
        });
        const undecoded = createUndecodedPushTrace(dbg);
        eufy.on("pushRaw", (raw) => undecoded.onRaw(raw));
        eufy.on("push", () => undecoded.onPush());
        eufy.on("p2p", (frame) => {
          const notice = p2pNoticeSummary(frame, { all: cfg.debugP2p });
          if (notice) dbg(notice);
          if (!settingsAnswerSummary(frame)) return;
          // The held device list (client.mjs), so naming the cameras asks the cloud for nothing.
          void eufy
            .getDevices()
            .catch(() => [])
            .then((devices) => dbg(settingsAnswerSummary(frame, devices)));
        });
      }
      eufy.on("pushRaw", () => notePushMessage(flags));
      eufy.on("push", (ev) => {
        ctx.noteActivity?.(ev?.deviceSn); // a push = the device is alive right now (cloud lastSeen may lie)
        ctx.noteRecording?.(ev); // the recording a detection named, for /clip
      });
      // A command ack = the device/station answered the bridge, so it is reachable. The ack info carries
      // the acked device's serial as `sn` (ff09/mqtt-dp/aiot routers all stamp it); skip if absent.
      eufy.on("commandAck", (info) => ctx.noteActivity?.(info?.sn));
      // Reachability inputs that change without local activity: a station session opening or closing (re-read
      // on the next turn, after the SDK has updated its session map), a cloud report, an explicit availability
      // observation. Each re-check reads held state only (availability.mjs).
      const checkAllSoon = () => setImmediate(() => ctx.checkAllAvailability?.());
      eufy.on("p2pConnect", checkAllSoon);
      eufy.on("p2pClose", checkAllSoon);
      eufy.on("deviceState", (s) => ctx.checkAvailability?.(s?.sn));
      eufy.on("availability", (o) => ctx.checkAvailability?.(o?.entity?.sn));
      const registryError = (error) => console.error(`[bridge] go2rtc registry: ${error.message}`);
      eufy.on("deviceAdded", (device) => {
        void ctx.rememberGo2rtcDevice?.(device?.sn).catch(registryError);
      });
      // The SDK emits removal only after a complete account poll; discovery subsets are preserved.
      eufy.on("deviceRemoved", (device) => {
        void ctx.forgetGo2rtcDevice?.(device?.sn).catch(registryError);
        ctx.forgetAvailability?.(device?.sn);
      });
      // A guard-mode write the station never confirmed is re-sent (see arming-confirm.mjs).
      ctx.armingConfirm = createArmingConfirm({ eufy, log: (l) => console.log(`[bridge] ${l}`) });
      // #35 night-vision upgrade: a camera unsure at trigger time pushes `motion`, then the recording is
      // classified person. When EUFY_PERSON_FROM_RECORD is on, a `motion` push schedules a read of the
      // freshest record; if its trigger_type is the person value, re-emit `personDetected`. `recentPerson`
      // dedups against a real person push for the same device (so a genuine person event isn't doubled).
      const recentPerson = new Map();
      const upgradeMotionToPerson = async (sn) => {
        if (!sn || Date.now() - (recentPerson.get(sn) ?? 0) < PERSON_DEDUP_MS) return;
        const trigger = await ctx.latestTriggerType?.(sn);
        if (trigger !== RECORD_TRIGGER_PERSON) return;
        if (Date.now() - (recentPerson.get(sn) ?? 0) < PERSON_DEDUP_MS) return; // re-check after the await
        recentPerson.set(sn, Date.now());
        ctx.eventLog(`person-from-record: ${sn} recording trigger_type=${trigger} (person) → emitting personDetected`);
        ctx.broadcast({
          event: "personDetected",
          ...ctx.enrichPersonName("personDetected", { deviceSn: sn, person_id: -1, source: "record-upgrade" }),
        });
      };
      for (const e of FORWARDED_EVENTS)
        eufy.on(e, (payload) => {
          ctx.noteActivity?.(payload?.deviceSn); // any inbound event = the device is alive right now
          if (e === "motion" && ctx.forwardMotionPush?.(payload) === false) {
            ctx.eventLog(`push in: motion sn=…${payload.deviceSn.slice(-4)} → suppressed (matched local history)`);
            return;
          }
          const detection = DETECTION_EVENTS.has(e);
          if (e === "personDetected" && payload?.deviceSn) recentPerson.set(payload.deviceSn, Date.now());
          if (detection) {
            ctx.noteDetection(payload?.deviceSn);
            // Local-storage accounts get no push thumbnail, so pull the fresh event cover from HomeBase
            // storage and (if it changed) nudge HA to re-fetch — otherwise "Last event" stays frozen.
            ctx.onDetectionRefresh?.(payload?.deviceSn);
          }
          if (e === "motion" && cfg.personFromRecord && payload?.deviceSn)
            setTimeout(() => void upgradeMotionToPerson(payload.deviceSn), PERSON_UPGRADE_DELAY_MS);
          // Narrow event trace (on by default): a push/semantic event arrived — say what it is, which
          // device, whether it's a detection (which is what makes HA refresh "Last event"), and how many
          // frontend clients it reaches. 0 clients means HA is not connected, so nothing updates there.
          if (e !== "propertyChanged") {
            const clients = ctx.state.clients.size;
            ctx.eventLog(
              `push in: ${e} sn=${payload?.deviceSn ?? "?"}` +
                `${detection ? " [detection → HA refreshes Last event]" : ""}` +
                ` → broadcast to ${clients} frontend client(s)` +
                `${clients === 0 ? " (NONE CONNECTED — HA will not update)" : ""}`,
            );
          }
          if (e === "armingModeChanged")
            void withArmingMode(eufy, payload).then((p) => ctx.broadcast({ event: e, ...p }));
          else ctx.broadcast({ event: e, ...ctx.enrichPersonName(e, payload) });
        });
      // Use the same capability-based view the WS/HA side uses: a camera is a device describeDevice gave
      // a `stream`, NOT deviceClass==="camera" (the SDK downgrades a camera behind a HomeBase to "other"),
      // so go2rtc registers exactly the cameras HA shows.
      const summaries = await ctx.deviceList();
      const cams = await writeGo2rtcConfig(cfg, summaries);
      startGo2rtc();
      flags.ready = true;
      if (cfg.go2rtcEnable && ctx.syncGo2rtcRegistry) {
        timers.go2rtcRegistry ??= setInterval(() => void ctx.syncGo2rtcRegistry().catch(registryError), 30_000);
      }
      try {
        ctx.startLockActivity?.(summaries);
      } catch {
        console.warn("[bridge] could not start C220 activity subscription");
      }
      // The same tick re-checks reachability, so a local-activity window that lapses with nothing else
      // happening still flips `p2pReachable` within two minutes.
      timers.watchdog ??= setInterval(() => {
        void ctx.watchdogTick();
        ctx.checkAllAvailability?.();
      }, 2 * 60_000);
      if (cfg.streamIdleMs) timers.streamIdle ??= setInterval(() => ctx.streamIdleTick(), 30_000);
      if (cfg.rtspIdleOffMs) timers.rtspIdle ??= setInterval(() => void ctx.rtspIdleSweep(), 60_000);
      console.log(`[bridge] ready — ${summaries.length} devices, ${cams.length} camera stream(s)`);
      await logCameraChannelMap(eufy, cams).catch(() => {});
      ctx.broadcast({ event: "ready", schemaVersion: SCHEMA_VERSION });
      void ctx.startStationStorage?.(); // a HomeBase 3's storage figures (station-storage.mjs)

      // Both read the P2P DB via a shared `dbChunk` stream — run sequentially so their accumulators don't
      // cross-contaminate. Non-blocking so `ready` isn't held up.
      void (async () => {
        await ctx.warmFaceRoster(); // resolve person_id -> name for face-recognition events
        await ctx.warmLastEventImages(); // populate "Last event" from local HomeBase storage on first load
        ctx.startRecordingArchive?.(); // after the warm-ups, which read the same table
        ctx.startMotionHistory?.(); // same DB lock; disabled unless configured
      })();
    } finally {
      flags.booting = false;
    }
  }

  return { completeBoot, startGo2rtc };
}
