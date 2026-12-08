// The one-time post-login boot: wire the SDK event handlers, publish the go2rtc config, start go2rtc, arm
// the periodic sweeps, and flip `ready`. Guarded so it runs exactly once — a later re-auth calls it again
// but returns immediately, so listeners and timers are never double-wired. Non-critical warm-ups are
// kicked off after `ready` so they don't hold up serving.
import { spawn } from "node:child_process";
import { writeGo2rtcConfig } from "../go2rtc-config.mjs";
import { pushFieldSummary } from "./push-trace.mjs";
import { createArmingConfirm } from "./arming-confirm.mjs";
import { RECORD_TRIGGER_PERSON } from "./config.mjs";
import { withArmingMode } from "./arming-mode.mjs";
import { isSockSerial, sockPropertySpecs, sockReportTime } from "./smart-sock.mjs";

// #35 night-vision upgrade timings. The person classification of a recording lands a few seconds after
// the motion push, so wait before reading the record; dedup a real person push for the same device.
const PERSON_UPGRADE_DELAY_MS = Number(process.env.EUFY_PERSON_FROM_RECORD_DELAY_MS) || 4000;
const PERSON_DEDUP_MS = 20_000;

/**
 * One-shot boot diagnostic: print each camera's station + P2P channel so a same-model collision is
 * visible in the log. Two cameras on ONE HomeBase that share a raw `device_channel` (or both omit it) is
 * the signature of the bug where only one of a same-model pair streams and updates detections — the SDK
 * addresses live video + inbound frames by (station, channel), so a shared channel collapses both onto
 * the first. `resolvedChannel` is the SDK's own disambiguated `EufyDevice.channel` (present once the
 * channel-disambiguation build is installed); when it differs from `raw` per camera, the fix is active.
 * Best-effort; never throws.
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
        channel: typeof d.channel === "number" ? d.channel : "—",
        p2p: d.p2pDid ? "yes" : "no",
      };
    });
  if (!rows.length) return;
  console.log("[bridge] camera channel map (station  raw=device_channel → resolvedChannel  sn  model):");
  for (const r of [...rows].sort(
    (a, b) => a.station.localeCompare(b.station) || String(a.raw).localeCompare(String(b.raw)),
  ))
    console.log(`  ${r.station}  raw=${r.raw} → ch=${r.channel}  ${r.sn}  ${r.model}  p2p=${r.p2p}`);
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
      `  ⚠ CHANNEL COLLISION on ${station} raw device_channel=${raw}: ${sns.join(", ")} — only one streams/detects until the SDK channel-disambiguation fix is deployed`,
    );
  }
}

export function createBoot(ctx) {
  const { cfg, eufy, DEBUG, SCHEMA_VERSION, dbg, DETECTION_EVENTS, FORWARDED_EVENTS } = ctx;
  const { flags, timers } = ctx.state;

  /** Spawn the bundled go2rtc against the generated config. Non-fatal if the binary isn't present (dev). */
  function startGo2rtc() {
    if (!cfg.go2rtcEnable) return;
    if (flags.go2rtcProc) return;
    try {
      flags.go2rtcProc = spawn("go2rtc", ["-config", cfg.go2rtcConfig], { stdio: "inherit" });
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
        eufy.on("push", (ev) => dbg(pushFieldSummary(ev)));
      }
      eufy.on("push", (ev) => {
        ctx.noteActivity?.(ev?.deviceSn); // a push = the device is alive right now (cloud lastSeen may lie)
        ctx.noteRecording?.(ev); // the recording a detection named, for /clip
      });
      // A command ack = the device/station answered the bridge, so it is reachable. The ack info carries
      // the acked device's serial as `sn` (ff09/mqtt-dp/aiot routers all stamp it); skip if absent.
      eufy.on("commandAck", (info) => ctx.noteActivity?.(info?.sn));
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
      if (ctx.receiveSockFrame) eufy.on("p2p", ctx.receiveSockFrame);
      const sockReportTimes = new Map();
      const publishSockProperty = (deviceSn, property, value) =>
        ctx.broadcast({ event: "propertyChanged", deviceSn, property, value });
      eufy.on("deviceState", (report) => {
        if (!isSockSerial(report?.sn) || !(report.lastSeenMs > (sockReportTimes.get(report.sn) ?? 0))) return;
        const time = sockReportTime(report.lastSeenMs);
        if (!time) return;
        sockReportTimes.set(report.sn, report.lastSeenMs);
        publishSockProperty(report.sn, "lastSeen", time);
      });
      for (const [event, on] of [
        ["p2pConnect", true],
        ["p2pClose", false],
      ]) {
        eufy.on(event, (sn) => {
          if (typeof sn !== "string" || !sn.startsWith("T8351")) return;
          publishSockProperty(sn, "localBridgeLink", on);
          if (!on) ctx.sockBaseClosed?.(sn);
        });
      }
      for (const e of FORWARDED_EVENTS)
        eufy.on(e, (payload) => {
          const serial = payload?.deviceSn ?? payload?.sn;
          if (isSockSerial(serial)) {
            if (e !== "propertyChanged") return;
            const isBase = serial.startsWith("T8351");
            if (payload.property === (isBase ? "hubUpgrade" : "devUpgrade") && typeof payload.value === "boolean") {
              publishSockProperty(serial, "firmwareUpdating", payload.value);
              return;
            }
            if (!isBase && Object.hasOwn(ctx.sockTelemetry?.(serial) ?? {}, payload.property)) return;
            const profile = sockPropertySpecs(serial.slice(0, 5));
            if (!profile.some(({ name }) => name === payload.property)) return;
          }
          ctx.noteActivity?.(payload?.deviceSn); // any inbound event = the device is alive right now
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
      ctx.setSockDevices?.(summaries);
      const cams = await writeGo2rtcConfig(cfg, summaries);
      startGo2rtc();
      flags.ready = true;
      timers.watchdog ??= setInterval(() => void ctx.watchdogTick(), 2 * 60_000);
      if (cfg.streamIdleMs) timers.streamIdle ??= setInterval(() => ctx.streamIdleTick(), 30_000);
      if (cfg.rtspIdleOffMs) timers.rtspIdle ??= setInterval(() => void ctx.rtspIdleSweep(), 60_000);
      console.log(`[bridge] ready — ${summaries.length} devices, ${cams.length} camera stream(s)`);
      await logCameraChannelMap(eufy, cams).catch(() => {});
      ctx.broadcast({ event: "ready", schemaVersion: SCHEMA_VERSION });
      // Both read the P2P DB via a shared `dbChunk` stream — run sequentially so their accumulators don't
      // cross-contaminate. Non-blocking so `ready` isn't held up.
      void (async () => {
        await ctx.warmFaceRoster(); // resolve person_id -> name for face-recognition events
        await ctx.warmLastEventImages(); // populate "Last event" from local HomeBase storage on first load
        ctx.startRecordingArchive?.(); // after the warm-ups, which read the same table
      })();
    } finally {
      flags.booting = false;
    }
  }

  return { completeBoot, startGo2rtc };
}
