// HTTP surface: live video (go2rtc pulls /stream/<sn>), a snapshot still, the persisted last-event
// thumbnail, the latest detection's stored clip, and /healthz. Video is deliberately OFF the WS — connecting to /stream is what opens the
// camera, disconnecting is what stops it, so there's no "is it streaming" flag to drift. Returns the
// request handler; server.mjs wraps it in http.createServer.
import fs from "node:fs";
import path from "node:path";
import { streamClientFor, dropStreamClient, isSupersededStreamClient } from "../streams.mjs";
import { createLiveStillTap, keyframeCodec, lastLiveKeyframeFile } from "./live-still.mjs";
import { liveFeedOpener } from "./live-feed.mjs";
import { loadPrimer, startPrimer } from "./stream-primer.mjs";
import { placeholderFor } from "./stream-placeholder.mjs";
import { modelVideoCodec } from "./camera-codecs.mjs";
import { openAdts, isNoLiveAudio, isNoAudioEvidence, ADTS_CONTENT_TYPE } from "./live-audio.mjs";
import {
  loadAudioFormat,
  rememberAudioFormat,
  forgetAudioFormat,
  startAudioPrimer,
  sameAdtsFormat,
  describeAdtsFormat,
} from "./audio-primer.mjs";
import { onBatteryPower } from "./power.mjs";
import { storedThumbnailSeenAt } from "./stored-thumbnail.mjs";
import { redactSecrets } from "./redact.mjs";
import { cameraViews, cameraView, requestedView, requestedOutputResolution } from "./camera-views.mjs";

function json(res, code, body) {
  const s = redactSecrets(JSON.stringify(body));
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

function html(res, code, body) {
  res.writeHead(code, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

const esc = (v) => String(v).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

/**
 * The `/` landing page. The bridge is a backend (WS control + HTTP video); it has no dashboard, so the
 * add-on's ingress "Open Web UI" used to hit the catch-all 404 ("error: not found"). This renders a small
 * self-contained status page instead — inline CSS and no absolute links, so it's safe behind HA ingress —
 * and points the user at the integration, which is where their cameras actually appear.
 */
function statusPage({ ready, auth, sessionLost, pushConnected, pushIdleSec, streaming, idleSuspended, bridgeId }) {
  const row = (label, value, cls = "") => `<div class="row"><span>${label}</span><b class="${cls}">${value}</b></div>`;
  const dot = (ok) => `<span class="dot ${ok ? "on" : "off"}"></span>`;
  const authLine = ready
    ? `${dot(true)}Ready`
    : `${dot(false)}Not authenticated${auth?.state ? ` — ${esc(auth.state)}` : ""}`;
  const push = pushConnected ? `${dot(true)}Connected` : `${dot(false)}Idle for ${pushIdleSec}s`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="10"><title>eufy-sdk bridge</title>
<style>
:root{color-scheme:light dark}
body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#0f1115;color:#e6e6e6}
@media(prefers-color-scheme:light){body{background:#f6f7f9;color:#1b1d22}}
.card{max-width:560px;margin:0 auto;background:#171a21;border:1px solid #262b35;border-radius:12px;padding:20px 22px}
@media(prefers-color-scheme:light){.card{background:#fff;border-color:#e3e6ea}}
h1{font-size:18px;margin:0 0 2px}.sub{opacity:.6;font-size:13px;margin:0 0 16px}
.row{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid #262b35}
@media(prefers-color-scheme:light){.row{border-color:#edeff2}}
.row span{opacity:.7}.row b{font-weight:600}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;vertical-align:middle}
.dot.on{background:#3fb950}.dot.off{background:#f85149}
.warn{color:#f0883e}
.note{margin-top:18px;padding-top:14px;border-top:1px solid #262b35;font-size:13px;opacity:.8}
code{background:#262b35;padding:1px 5px;border-radius:4px}
@media(prefers-color-scheme:light){code{background:#eef0f3}}
</style></head>
<body><div class="card">
<h1>eufy-sdk bridge</h1>
<p class="sub">backend service — WS control + HTTP video + go2rtc</p>
${row("Status", authLine)}
${sessionLost ? row("Session", `${dot(false)}Lost — re-auth needed`, "warn") : ""}
${row("Push channel", push)}
${row("Active streams", streaming.length)}
${row("Idle-suspended", idleSuspended.length)}
${row("Bridge ID", esc(bridgeId ?? "—"))}
<p class="note">This is the backend bridge — there's no dashboard here. Your eufy cameras and controls appear in
Home Assistant via the <b>eufy-sdk</b> integration (<b>Settings → Devices &amp; Services</b>). Machine-readable
status: <code>/healthz</code>.</p>
</div></body></html>`;
}

// Throttle the go2rtc consumer probe per device (a stream can be re-requested on a tight retry loop).
// `0` disables the probe; the immediate-requester line still logs on every request.
const STREAM_CONSUMER_LOG_MS = Number(process.env.BRIDGE_STREAM_CONSUMER_LOG_MS ?? 15000);

/** True for the SDK's "the station's P2P session never connected" (StationUnreachableError / session timeout). */
function isUnreachable(e) {
  return (
    e?.name === "StationUnreachableError" || /did not connect within|P2P connect timeout/.test(String(e?.message ?? e))
  );
}

/**
 * The feed's first chunk, with the feed paused so pipe() picks up from the next one. Resolves null when the
 * viewer (`res`) leaves first; rejects when the feed fails or ends before sending anything.
 */
function firstChunk(feed, res) {
  return new Promise((resolve, reject) => {
    const settle = (fn, value) => {
      feed.off("data", onData);
      feed.off("error", onError);
      feed.off("end", onEnd);
      feed.off("close", onEnd);
      res.off("close", onLeft);
      fn(value);
    };
    const onData = (chunk) => {
      feed.pause();
      settle(resolve, chunk);
    };
    const onError = (e) => settle(reject, e);
    const onEnd = () => settle(reject, new Error("the live feed ended before its first frame"));
    const onLeft = () => settle(resolve, null);
    feed.on("error", onError);
    feed.on("end", onEnd);
    feed.on("close", onEnd);
    res.on("close", onLeft);
    if (res.destroyed) return onLeft(); // left while the feed was opening
    feed.on("data", onData);
  });
}

export function createHttpHandler(ctx) {
  const { cfg, eufy, SCHEMA_VERSION, eventImageDir } = ctx;
  // Per-camera P2P client for /stream. Production uses the module cache in streams.mjs; ctx may
  // supply its own so the route can be driven without a login (tests).
  // A standalone camera is its own station (`stationSn === sn`), so no sibling camera shares its P2P
  // session. Opening a second client alongside the control client (`eufy`) creates a competing P2P
  // session that single-session standalone devices drop; reuse `eufy` for own-station devices and
  // never pass a control-client lease to `dropClient`.
  const dedicatedStreamClient = ctx.streamClientFor ?? streamClientFor;
  const dropDedicatedClient = ctx.dropStreamClient ?? dropStreamClient;
  const controlLeases = new WeakSet();
  const isOwnStation = (sn) => Boolean(eufy && sn && eufy.deviceState?.(sn)?.stationSn === sn);
  // The device's model T-code from the control client's device model, or undefined. getDevice is memoized
  // (client.mjs) and filled at boot; an uncached one takes 1-2 s, so the wait is capped at `waitMs` to keep
  // /stream's first answer inside the consumer's 5 s DESCRIBE wait. Past the cap the model counts as unknown.
  const deviceModel = async (sn, waitMs = 1000) => {
    let timer;
    try {
      const device = await Promise.race([
        eufy?.getDevice(sn),
        new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
      ]);
      return device?.describe?.()?.model || undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const openStreamClient = (sn, c) => {
    if (!isOwnStation(sn)) return dedicatedStreamClient(sn, c);
    const lease = Promise.resolve(eufy);
    controlLeases.add(lease);
    return lease;
  };
  const dropClient = (sn, lease) =>
    (lease && controlLeases.has(lease)) || isOwnStation(sn) ? false : dropDedicatedClient(sn, lease);
  const { flags } = ctx.state;
  const { streaming, idleSuspended, activeStreams, lastPullAttempt, rtspLastActive } = ctx.state;
  // Every /stream request owns its own entry. Requests for one camera overlap briefly when ffmpeg
  // reconnects before the old connection has closed, so each must release only its own; activeStreams
  // keeps showing one live entry per camera (the shape stream-idle.mjs reads) until the last one ends.
  const openFeeds = new Map(); // sn -> Set<{ feed, startedAt, lease, peers }>
  // Requests that waited on one shared login all fail with it, but the camera failed once: a lease
  // arms the failure backoff only the first time.
  const failedLeases = new WeakSet();
  // A failed session is never reused, but it is not dropped under a request still streaming on it:
  // such a lease is dropped once its last feed ends (see cleanup).
  const dropWhenIdle = new WeakSet();

  /** The persisted image when it was written after `since` and differs from `jpeg`, else undefined. */
  async function diskCopyNewerThan(file, since, jpeg) {
    try {
      if ((await fs.promises.stat(file)).mtimeMs <= since) return undefined;
      const disk = await fs.promises.readFile(file);
      return disk.equals(jpeg) ? undefined : disk;
    } catch {
      return undefined; // nothing persisted yet
    }
  }

  // Ask go2rtc who is CONSUMING a stream (its remote address / user-agent / protocol) and log each — so
  // a stream that keeps opening "by itself" can be traced to the real viewer (an HA card, a recording,
  // a WebRTC/HLS client) rather than the go2rtc ffmpeg the bridge sees. Best-effort: on any error (go2rtc
  // disabled / not ready) the immediate-requester line already logged is the fallback.
  const lastConsumerLog = new Map(); // sn -> ts of the last probe
  // go2rtc's HTTP API, which tracks each WebRTC/RTSP/HLS consumer; the bridge's `/stream` is always
  // pulled by go2rtc's OWN ffmpeg, so the bridge alone can't see the human behind it.
  const go2rtcApiPort = cfg?.go2rtcApiPort ?? 1984;
  async function logStreamConsumers(sn) {
    try {
      const r = await fetch(`http://127.0.0.1:${go2rtcApiPort}/api/streams?src=${encodeURIComponent(sn)}`);
      if (!r.ok) return;
      const data = await r.json();
      const consumers = (data?.consumers ?? data?.[sn]?.consumers ?? []).filter(Boolean);
      if (!consumers.length) {
        // go2rtc opens the source before it registers the viewer that asked for it, so a cold start
        // with a real viewer lands here too; only a request that never gains a consumer is a stray.
        ctx.eventLog?.(`/stream ${sn} — go2rtc lists no consumer yet (normal on a cold start)`);
        return;
      }
      for (const c of consumers) {
        const who = c?.remote_addr || c?.remoteAddr || "?";
        const ua = c?.user_agent || c?.userAgent || "";
        const type = c?.type || (Array.isArray(c?.medias) ? c.medias.join(",") : "") || "consumer";
        ctx.eventLog?.(`/stream ${sn} — go2rtc consumer: ${type} from ${who}${ua ? ` (UA: ${ua})` : ""}`);
      }
    } catch {
      /* go2rtc API unreachable — the immediate-requester line is the fallback */
    }
  }

  // How many consumers go2rtc lists for a stream, or null when go2rtc cannot be asked (disabled, not ready).
  async function go2rtcConsumerCount(sn) {
    if (ctx.go2rtcConsumerCount) return ctx.go2rtcConsumerCount(sn); // tests
    try {
      const r = await fetch(`http://127.0.0.1:${go2rtcApiPort}/api/streams?src=${encodeURIComponent(sn)}`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!r.ok) return null;
      const data = await r.json();
      return (data?.consumers ?? data?.[sn]?.consumers ?? []).filter(Boolean).length;
    } catch {
      return null;
    }
  }

  // A battery camera's stream reached its budget (see live-feed.mjs): keep it going while someone still
  // watches, up to STREAM_BATTERY_MAX_MS. Not extending lets the SDK stop the stream after its grace.
  async function onStreamBudget(sn, notice, res) {
    if (res.destroyed) return; // this viewer left; another request on the same camera may still extend
    const starts = [...(openFeeds.get(sn) ?? [])].map((e) => e.startedAt);
    const streamedMs = starts.length ? Date.now() - Math.min(...starts) : 0;
    const secs = (ms) => `${Math.round(ms / 1000)}s`;
    if (cfg.streamBatteryMaxMs > 0 && streamedMs >= cfg.streamBatteryMaxMs) {
      ctx.eventLog?.(
        `/stream ${sn} → battery budget not extended: streaming for ${secs(streamedMs)}, the cap is ${secs(cfg.streamBatteryMaxMs)} (STREAM_BATTERY_MAX_MS)`,
      );
      return;
    }
    const consumers = await go2rtcConsumerCount(sn);
    if (consumers === 0) {
      ctx.eventLog?.(`/stream ${sn} → battery budget not extended: go2rtc lists no viewer`);
      return;
    }
    if (res.destroyed) return;
    notice.extend(cfg.streamBatteryBudgetMs); // undefined → another full SDK budget
    ctx.eventLog?.(
      `/stream ${sn} → battery budget extended (${consumers == null ? "viewer unknown — go2rtc not asked" : `${consumers} viewer(s)`}, streaming for ${secs(streamedMs)})`,
    );
  }

  // Log every /stream request's IMMEDIATE requester (IP + UA). Normally that's go2rtc's own ffmpeg on
  // localhost; anything else means something is pulling the bridge feed directly — itself a finding.
  // Then (throttled) ask go2rtc who the real consumer is.
  function noteStreamRequest(sn, req) {
    const ip = req.socket?.remoteAddress ?? "?";
    const ua = req.headers["user-agent"] ?? "";
    ctx.eventLog?.(`/stream ${sn} requested by ${ip}${ua ? ` (UA: ${ua})` : ""}`);
    if (!STREAM_CONSUMER_LOG_MS) return;
    const now = Date.now();
    if (now - (lastConsumerLog.get(sn) ?? 0) < STREAM_CONSUMER_LOG_MS) return;
    lastConsumerLog.set(sn, now);
    void logStreamConsumers(sn);
  }

  return async function handleHttp(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const [, kind, sn] = url.pathname.split("/");

    if (url.pathname === "/healthz") {
      return json(res, 200, {
        ok: true,
        schemaVersion: SCHEMA_VERSION,
        bridgeId: ctx.bridgeId, // stable per install: the same bridge under another address has the same id
        auth: ctx.authStatus(),
        sessionLost: flags.sessionLost, // cloud token kicked/expired since boot → re-auth in progress/needed
        streaming: [...streaming],
        idleSuspended: [...idleSuspended], // cameras auto-off for no recent detection (awaiting next one)
        streamIdleMs: cfg.streamIdleMs, // 0 = idle auto-off disabled
        pushConnected: flags.pushConnected, // FCM push channel — events (motion/doorbell/…) ride this
        pushIdleSec: flags.pushConnected ? 0 : Math.round((Date.now() - flags.pushSince) / 1000),
        imageVault: flags.imageVault, // v8 "Last event" decode status; absent until a v8 cover is met
      });
    }
    // The landing page the add-on's ingress "Open Web UI" / sidebar panel opens. The bridge has no
    // dashboard, so without this `/` falls to the catch-all 404 and the panel shows "error: not found".
    // Render it before the auth gate so it also works while the bridge is still logging in.
    if (url.pathname === "/" || url.pathname === "") {
      return html(
        res,
        200,
        statusPage({
          ready: flags.ready,
          auth: ctx.authStatus(),
          sessionLost: flags.sessionLost,
          pushConnected: flags.pushConnected,
          pushIdleSec: flags.pushConnected ? 0 : Math.round((Date.now() - flags.pushSince) / 1000),
          streaming: [...streaming],
          idleSuspended: [...idleSuspended],
          bridgeId: ctx.bridgeId,
        }),
      );
    }

    if (!flags.ready) return json(res, 503, { error: "not authenticated", auth: ctx.authStatus() });

    if (kind === "talkback" && sn && req.method === "POST") {
      const remote = req.socket?.remoteAddress;
      if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
        return json(res, 403, { error: "talkback is only allowed from loopback" });
      }
      let lease;
      let talk;
      try {
        lease = openStreamClient(sn, cfg);
        const sc = await lease;
        const dev = await sc.getDevice(sn);
        const cam = dev?.camera?.();
        if (!cam?.talkback) {
          dropClient(sn, lease);
          return json(res, 404, { error: "talkback not supported on this device" });
        }
        talk = await cam.talkback();
        if (req.destroyed) {
          void talk.stop().catch(() => {});
          dropClient(sn, lease);
          return;
        }
        if (talk.codec !== "aac-lc") {
          void talk.stop().catch(() => {});
          dropClient(sn, lease);
          return json(res, 415, { error: `unsupported talkback codec: ${talk.codec ?? "unknown"}` });
        }
        ctx.eventLog?.(`/talkback ${sn} opened`);
        const sink = talk.writable();
        let closed = false;
        let ended = false;
        let bytes = 0;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          req.unpipe(sink);
          ctx.eventLog?.(`/talkback ${sn} closed (${bytes}B)`);
          void talk.stop().catch(() => {});
          dropClient(sn, lease);
        };
        const onTalkError = (e) => {
          ctx.eventLog?.(`/talkback ${sn} error: ${e?.message ?? e}`);
          cleanup();
          if (!res.headersSent) json(res, 502, { error: String(e?.message ?? e) });
        };
        talk.once("finished", () => {
          if (!res.headersSent) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          }
          cleanup();
        });
        req.on("data", (chunk) => {
          if (!closed) {
            if (bytes === 0) ctx.eventLog?.(`/talkback ${sn} receiving audio (${chunk.length}B)`);
            bytes += chunk.length;
          }
        });
        req.on("end", () => {
          ended = true;
        });
        req.on("close", () => {
          if (!ended) cleanup();
        });
        req.on("error", cleanup);
        sink.on("error", onTalkError);
        talk.on("error", onTalkError);
        req.pipe(sink);
      } catch (e) {
        if (talk) void talk.stop().catch(() => {});
        if (lease) dropClient(sn, lease);
        ctx.eventLog?.(`/talkback ${sn} open failed: ${e?.message ?? e}`);
        if (!res.headersSent) json(res, isUnreachable(e) ? 504 : 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    let view = 0;
    let outputResolution;
    if ((kind === "stream" || kind === "snapshot" || kind === "audio" || kind === "last-screen") && sn) {
      try {
        view = requestedView(url.searchParams);
        outputResolution = requestedOutputResolution(url.searchParams);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    const source = cameraView(sn, view, outputResolution);

    // A current still: a fresh live burst, falling back to the retained push thumbnail, and finally to
    // the copy /event-image persisted on disk. That last step matters on accounts whose pushes carry no
    // thumbnail: without it every still is a 502 after a 10-20s wake, and the caller (HA, HomeKit) then
    // falls back to pulling video — waking the camera again for a picture we already have on disk.
    if (kind === "snapshot" && sn) {
      const snapshotModes = url.searchParams.getAll("mode");
      if (snapshotModes.length > 1) {
        return json(res, 400, { error: "snapshot mode must be specified at most once" });
      }
      const snapshotMode = snapshotModes[0] ?? null;
      if (snapshotMode != null && !["auto", "stored", "live", "screen"].includes(snapshotMode)) {
        return json(res, 400, { error: "invalid snapshot mode", mode: snapshotMode });
      }

      // Two pictures can sit on disk: the last event's thumbnail, and the last frame of a stream someone
      // watched (live-still.mjs). Either may be the more recent one, so serve whichever is newer.
      const candidates = [
        { file: path.join(eventImageDir, `last-live-${source.id}.jpg`), label: "last live picture" },
        ...(outputResolution
          ? [
              {
                file: path.join(eventImageDir, `last-live-${cameraView(sn, view).id}.jpg`),
                label: "same optic's default-output picture",
              },
            ]
          : []),
        ...(view === 0
          ? [{ file: path.join(eventImageDir, `last-event-${sn}.jpg`), label: "last event thumbnail" }]
          : []),
      ];
      /** Serve the newest persisted picture. Instant, and it never touches the camera. */
      const servePersisted = async (why) => {
        try {
          const stats = await Promise.all(
            candidates.map((c) =>
              fs.promises.stat(c.file).then(
                (s) => ({ ...c, at: s.mtimeMs }),
                () => null,
              ),
            ),
          );
          const newest = stats.filter(Boolean).sort((a, b) => b.at - a.at)[0];
          if (!newest) return false;
          const cached = await fs.promises.readFile(newest.file);
          ctx.eventLog?.(`/snapshot ${sn} → 200 ${newest.label} (${cached.length}B, from disk; ${why})`);
          res.writeHead(200, { "content-type": "image/jpeg", "content-length": cached.length });
          res.end(cached);
          return true;
        } catch {
          return false;
        }
      };
      // mode=screen: the last picture someone WATCHED (last-live-<sn>.jpg, see /last-screen), never the last
      // event and never a wake. A camera that was never watched falls back to the usual newest-on-disk choice.
      if (snapshotMode === "screen") {
        try {
          const screen = await fs.promises.readFile(candidates[0].file);
          ctx.eventLog?.(`/snapshot ${sn} → 200 last screen (${screen.length}B, from disk; mode=screen)`);
          res.writeHead(200, { "content-type": "image/jpeg", "content-length": screen.length });
          return res.end(screen);
        } catch {
          if (await servePersisted("mode=screen but never watched — newest picture on disk")) return;
          return json(res, 404, { error: "no picture on disk yet", mode: snapshotMode });
        }
      }
      try {
        const device = await eufy.getDevice(sn);
        const cam = device.camera?.();
        if (!cam) return json(res, 404, { error: "no camera on this device" });
        if (!cameraViews(cam).includes(view)) return json(res, 404, { error: "unsupported camera view", view });
        if (outputResolution && !cam?.outputResolutions?.().includes(outputResolution))
          return json(res, 404, { error: "unsupported output resolution" });
        // A battery camera pays a radio wake for every still; a mains one does not. Same test the idle
        // watcher uses (see power.mjs), so "which cameras are expensive" is decided in one way.
        const desc = device.describe?.();
        const onBattery = onBatteryPower(eufy, sn, desc?.model, desc?.capabilities);
        let wantLive = cfg.snapshotLive === "auto" ? !onBattery : cfg.snapshotLive;
        switch (snapshotMode) {
          case "live":
            wantLive = true;
            break;
          case "stored":
            wantLive = false;
            break;
          case "auto":
            wantLive = !onBattery;
            break;
        }

        let why = "";
        if (!wantLive) {
          if (snapshotMode === "stored") {
            why = "live burst disabled (mode=stored)";
          } else if (snapshotMode === "auto") {
            why = "live burst disabled by explicit mode=auto for battery-capable camera";
          } else if (cfg.snapshotLive === "auto") {
            why = "battery-capable camera — no live burst (SNAPSHOT_LIVE=auto)";
          } else {
            why = "live burst disabled (SNAPSHOT_LIVE=0)";
          }
        }
        let jpeg;
        if (wantLive) {
          try {
            ({ jpeg } = await cam.snapshotLive(
              view === 0 && !outputResolution ? undefined : { view, ...(outputResolution ? { outputResolution } : {}) },
            ));
            if (!jpeg) {
              if (snapshotMode === "live") why = "live burst produced no usable image";
              else if (snapshotMode === "auto") why = "mode=auto live burst produced no usable image";
            }
          } catch (e) {
            why = `live burst failed: ${e?.message ?? e}`;
          }
        } else if (await servePersisted(why)) {
          // No live burst wanted, and the disk copy holds the same picture the retained thumbnail would:
          // answer from it straight away rather than paying a round-trip per fetch — on an account that
          // retains nothing that call costs ~0.85s and never succeeds, and HA re-fetches stills on a timer.
          return;
        }
        if (!jpeg && view === 0) {
          try {
            jpeg = await cam.snapshotStored?.(); // may throw when nothing is retained
          } catch (e) {
            const reason = `nothing retained: ${e?.reason ?? e?.message ?? e}`;
            why = why ? `${why}; ${reason}` : reason;
          }
        }
        if (jpeg) {
          if (view !== 0) {
            await fs.promises.writeFile(candidates[0].file, jpeg).catch(() => {});
          }
          res.writeHead(200, { "content-type": "image/jpeg", "content-length": jpeg.length });
          return res.end(jpeg);
        }
        if (await servePersisted(why || "no image from the camera")) return;
        return json(res, 404, { error: "no image available", reason: why });
      } catch (e) {
        if (await servePersisted(`snapshot failed: ${e?.message ?? e}`)) return;
        return json(res, 502, { error: String(e?.message ?? e) });
      }
    }

    // The latest detection thumbnail the SDK downloaded + retained (no live capture). The SDK's cache is
    // in-memory (cleared on restart / watchdog recovery), so we also persist each served thumbnail to disk
    // and fall back to it when nothing is retained — the "Last event" image then survives restarts.
    // "Last screen": the last picture someone WATCHED live (kept by live-still.mjs while a stream runs),
    // separate from "Last event" (/event-image). Never wakes the camera. 404 until it was watched once.
    // x-saved-at carries when the picture was taken, so a consumer can show its age.
    if (kind === "last-screen" && sn) {
      const file = path.join(eventImageDir, `last-live-${source.id}.jpg`);
      try {
        if (view !== 0) {
          const cam = (await eufy.getDevice(sn)).camera?.();
          if (!cameraViews(cam).includes(view)) return json(res, 404, { error: "unsupported camera view", view });
        }
        const [jpeg, st] = await Promise.all([fs.promises.readFile(file), fs.promises.stat(file)]);
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": jpeg.length,
          "x-saved-at": new Date(st.mtimeMs).toISOString(),
        });
        return res.end(jpeg);
      } catch {
        return json(res, 404, { error: "camera not watched yet — no last screen", deviceSn: sn });
      }
    }

    if (kind === "event-image" && sn) {
      // HA fetches this to render "Last event" (usually right after a detection event). Trace the
      // outcome so a "Last event never updates" report shows whether HA even asked and what it got back.
      const file = path.join(eventImageDir, `last-event-${sn}.jpg`);
      try {
        const cam = (await eufy.getDevice(sn)).camera?.();
        if (!cam?.snapshotStored) {
          ctx.eventLog(`/event-image ${sn} → 404 no camera on device`);
          return json(res, 404, { error: "no camera on this device" });
        }
        const jpeg = await cam.snapshotStored();
        // The retained thumbnail is the newest PUSHED one, not necessarily the newest picture: on a
        // local-storage account the cloud attaches a thumbnail to only some events, and the on-detection
        // HomeBase refresh writes each later event's cover to disk. So when the disk copy was written after
        // this thumbnail first appeared, it is the newer picture: serve it and leave it in place.
        const seenAt = storedThumbnailSeenAt(ctx.state.storedThumbSeen, sn, jpeg);
        const newer = await diskCopyNewerThan(file, seenAt, jpeg);
        if (newer) {
          ctx.eventLog(
            `/event-image ${sn} → 200 local cover (${newer.length}B, from disk; newer than the retained push thumbnail) — Last event served`,
          );
          res.writeHead(200, { "content-type": "image/jpeg", "content-length": newer.length });
          return res.end(newer);
        }
        fs.writeFile(file, jpeg, () => {}); // best-effort persist for restart survival
        ctx.eventLog(`/event-image ${sn} → 200 live thumbnail (${jpeg.length}B) — Last event updated`);
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": jpeg.length });
        return res.end(jpeg);
      } catch (e) {
        // Nothing retained live — serve the last persisted thumbnail if we have one.
        try {
          const cached = await fs.promises.readFile(file);
          // Include WHY the live cache was empty (not-observed / pending / download-failed / invalid-image)
          // even though we can still serve a disk copy — on a local-storage account this is expected to be
          // "not-observed" (no push thumbnail), and the on-detection local refresh is what advances it.
          ctx.eventLog(
            `/event-image ${sn} → 200 cached thumbnail (${cached.length}B, from disk; live unavailable: ${e?.reason ?? e?.message ?? e}) — Last event served`,
          );
          // Auto-heal: the disk copy can be stale if the on-detection retry gave up before the HomeBase
          // wrote the crop. Re-attempt the local cover in the background (throttled) so this fetch — and
          // HA's periodic image re-pulls — advance "Last event" once the crop lands, without the manual
          // "Refresh Last Event" button. Fire-and-forget: we serve the current copy right now regardless.
          ctx.autoHealEventImage?.(sn);
          res.writeHead(200, { "content-type": "image/jpeg", "content-length": cached.length });
          return res.end(cached);
        } catch {
          // No live and no persisted image. Surface the SDK reason (not-observed / pending /
          // download-failed / invalid-image) so a caller can tell "no event yet" from a failure.
          ctx.eventLog(
            `/event-image ${sn} → 404 no image (reason=${e?.reason ?? e?.message ?? e}) — Last event NOT updated`,
          );
          return json(res, 404, { error: String(e?.message ?? e), reason: e?.reason });
        }
      }
    }

    // The recording a HomeBase 2 stored for this camera's latest detection, as an mp4 (see clip.mjs).
    if (kind === "clip" && sn) {
      const clip = (await ctx.clipFor?.(sn)) ?? { status: 404, error: "clips unavailable" };
      if (!clip.mp4) {
        ctx.eventLog?.(`/clip ${sn} → ${clip.status} ${clip.reason ?? clip.error}`);
        return json(res, clip.status, { error: clip.error, reason: clip.reason });
      }
      res.writeHead(200, { "content-type": "video/mp4", "content-length": clip.mp4.length });
      return res.end(clip.mp4);
    }

    // A HomeBase 3 camera's stored recordings: today's list, and any one by name as an mp4 (recordings.mjs).
    if (kind === "recordings" && sn) {
      const out = (await ctx.listRecordings?.(sn)) ?? { status: 404, error: "recordings unavailable" };
      return json(
        res,
        out.recordings ? 200 : out.status,
        out.recordings ? { recordings: out.recordings } : { error: out.error },
      );
    }
    if (kind === "recording" && sn) {
      const name = url.pathname.split("/")[3]?.replace(/\.mp4$/, "") ?? "";
      const cipherId = Number(url.searchParams.get("cipher")) || 0;
      const out = (await ctx.recordingMp4?.(sn, name, { cipherId })) ?? {
        status: 404,
        error: "recordings unavailable",
      };
      if (!out.mp4) return json(res, out.status, { error: out.error, reason: out.reason });
      res.writeHead(200, { "content-type": "video/mp4", "content-length": out.mp4.length });
      return res.end(out.mp4);
    }

    if ((kind === "stream" || kind === "audio") && sn) {
      noteStreamRequest(sn, req); // trace who is pulling this stream (incl. go2rtc's real consumers)
      if (cfg.streamIdleMs) lastPullAttempt.set(sn, Date.now()); // consumer is asking (watched vs. gone)
      // Idle-suspended: no detection recently, so don't reopen the P2P session. go2rtc's ffmpeg source
      // retries into this until a detection or the consumer giving up lifts it (see streamIdleTick).
      if (cfg.streamIdleMs && idleSuspended.has(sn))
        return json(res, 503, {
          error: "stream idle-suspended — no recent detection, waiting for motion or a fresh viewer",
        });
      // Failure-backoff: a recent open failed, and go2rtc retries every ~30s. Serve a
      // fast 503 without opening a P2P session, so a camera that can't connect isn't woken on every retry.
      const backoff = ctx.streamBackoffMs?.(sn) ?? 0;
      if (backoff > 0)
        return json(res, 503, {
          error: `stream backing off after a failed open (${ctx.state.streamBackoff?.get(sn)?.reason ?? "unknown error"}) — retry in ${Math.ceil(backoff / 1000)}s`,
        });
      // The viewer can leave while the session is still opening (login, P2P connect, warm-up). Watch for
      // that from the start: a feed opened for nobody would hold the camera's live source open and report
      // it as streaming until the idle timeout.
      let gone = false;
      const onGone = () => (gone = true);
      res.once("close", onGone);
      // Instant start: answer now with the last live keyframe, repeated until the live feed takes over, so
      // the consumer's RTSP DESCRIBE does not time out while the camera wakes (see stream-primer.mjs).
      // A camera never watched here has no kept keyframe: it starts with the stand-in picture instead, in the
      // codec its model is listed with (camera-codecs.mjs). A model not listed there gets no stand-in and waits
      // for its live video: go2rtc does not move a consumer that fixed its codec on the stand-in to a live
      // track in another codec. Only where live keyframes are kept, so the next start has the real picture.
      // Only the primary view: whether a secondary one exists is known once the camera answers, and that
      // answer must stay a 404 rather than a primed response.
      const instant = kind === "stream" && cfg.streamInstantStart && view === 0 && !outputResolution;
      let primer = instant ? await loadPrimer(eventImageDir, sn) : null;
      if (!primer && instant && cfg.streamPlaceholder && eventImageDir) {
        const stand = placeholderFor(modelVideoCodec(await deviceModel(sn)));
        if (stand) primer = { ...stand, placeholder: true };
      }
      let stopPrimer;
      if (primer && !gone) {
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-cache" });
        stopPrimer = startPrimer(res, primer.au, { intervalMs: cfg.streamPrimerMs });
        ctx.eventLog?.(
          `/stream ${sn} → answered at once with ${primer.placeholder ? "a stand-in picture (no live picture kept yet)" : "the last live picture"} (${primer.au.length}B, ${primer.codec}) while the camera wakes`,
        );
      }
      // /audio answers at once too, with silence in the camera's last live audio format, so a waking camera
      // does not hold the consumer's DESCRIBE on the audio source (see audio-primer.mjs). A camera whose audio
      // was never heard here starts the old way: waiting for its first frame, or a 404 when it has none.
      // Primary view only, as above.
      const audioFormat =
        kind === "audio" && cfg.streamInstantStart && view === 0
          ? await loadAudioFormat(eventImageDir, source.id)
          : null;
      if (audioFormat && !gone) {
        res.writeHead(200, { "content-type": ADTS_CONTENT_TYPE, "cache-control": "no-cache" });
        stopPrimer = startAudioPrimer(res, audioFormat).stop;
        ctx.eventLog?.(
          `/audio ${sn} → answered at once with silence (${describeAdtsFormat(audioFormat)}, the last live format) while the camera wakes`,
        );
      }
      // An answer once the stream is primed can no longer be a status code: end the response instead, so
      // ffmpeg sees the stream end and go2rtc reconnects.
      const fail = (code, body) => {
        stopPrimer?.();
        res.off("close", onGone);
        if (res.headersSent) res.destroy();
        else json(res, code, body);
      };
      // Never reuse a session that just failed (see dropStreamClient in streams.mjs) — but don't pull it
      // from under another request still streaming on it; drop it when that one ends.
      const dropFailed = (lease) => {
        if (lease && [...(openFeeds.get(sn) ?? [])].some((other) => other.lease === lease)) dropWhenIdle.add(lease);
        else dropClient(sn, lease);
      };
      const attempts = Math.max(1, cfg.streamOpenAttempts ?? 1);
      // A primed request keeps its consumer fed, so it can afford to wait for a camera that takes a minute
      // to wake (4G): it keeps retrying until the open budget is spent, not only `attempts` times. Giving up
      // earlier would arm the failure backoff and refuse the consumer's reconnects while the camera is up.
      const openStartedAt = Date.now();
      const openUntil = openStartedAt + (cfg.streamOpenBudgetMs ?? 0);
      const mayRetry = (attempt) => attempt < attempts || (stopPrimer && Date.now() < openUntil);
      for (let attempt = 1; ; attempt++) {
        let lease;
        let feed;
        const attemptStartedAt = Date.now();
        try {
          lease = openStreamClient(sn, cfg); // its OWN P2P session — see streams.mjs
          const client = await lease;
          const dev = await client.getDevice(sn);
          // `battery` decides whether the idle sweep may auto-off this feed: a mains camera costs nothing to
          // keep streaming, so a continuous consumer (an NVR, say) must not lose it. Unknown → battery.
          // Only a battery stream has a budget to extend, so only it asks to hear about one.
          const desc = dev.describe?.();
          const battery = desc ? onBatteryPower(client, sn, desc.model, desc.capabilities) : true;
          const cam = dev.camera?.();
          // View 0 through live() — the path a battery camera takes, because of the budget notice — hears
          // the consumer's first audio frame and keeps its ADTS format. aac-lc `data` is already one ADTS
          // frame; any other codec is not, and is forgotten the way /audio forgets it. openReadable is
          // video-only, so this callback is never attached there. It must not pause the consumer: the video
          // Readable is the only backpressure, and the listener detaches after this one frame.
          const onFirstAudio =
            kind === "stream" && view === 0
              ? (frame) => {
                  const bytes = frame?.codec === "aac-lc" ? frame.data : null;
                  void rememberAudioFormat(eventImageDir, source.id, bytes);
                }
              : undefined;
          const openFeed =
            kind === "audio"
              ? cam?.live && (async (opts) => openAdts(await cam.live(opts)))
              : liveFeedOpener(cam, {
                  ...(battery ? { onBudget: (notice) => void onStreamBudget(sn, notice, res) } : {}),
                  ...(onFirstAudio ? { onFirstAudio } : {}),
                });
          if (!openFeed) return fail(404, { error: `no live ${kind === "audio" ? "audio" : "video"} on this device` });
          if (!cameraViews(cam).includes(view)) return fail(404, { error: "unsupported camera view", view });
          if (outputResolution && !cam?.outputResolutions?.().includes(outputResolution))
            return fail(404, { error: "unsupported output resolution" });
          if (gone) return stopPrimer?.(); // don't wake the camera for a viewer that already left
          // The battery budget only takes effect when this call opens the session, which it does: the stream
          // client is dedicated to /stream (stills go through the control client), so nothing opens it first.
          const budget = cfg.streamBatteryBudgetMs;
          const opts = {
            ...(budget ? { batteryBudgetMs: budget } : {}),
            ...(view === 0 ? {} : { view }),
            ...(outputResolution ? { outputResolution } : {}),
          };
          feed = await openFeed(Object.keys(opts).length ? opts : undefined); // Annex-B
          // An open feed is not a live one yet: on a reused session whose camera went back to sleep, the start
          // command can go unanswered for 20 s and then fail. Keep the primer going until the first live bytes,
          // and treat a feed that dies before them like a failed open (retried below).
          const first = await firstChunk(feed, res);
          stopPrimer?.();
          res.off("close", onGone);
          if (gone || !first) {
            feed.destroy(); // detaches from the shared live source, so it can stop
            return;
          }
          // The consumer's ffmpeg fixed its codec on the stand-in, so live video in another codec cannot follow
          // in this response. That happens only when camera-codecs.mjs lists the model under the wrong codec.
          // Keep the live keyframe and end the response, so the next request is primed with the right codec.
          // go2rtc 1.9.9 re-attaches an existing consumer only to a track of the same codec, so a viewer that
          // negotiated the stand-in's codec (WebRTC) can stay connected with no picture until it reconnects.
          const liveCodec = keyframeCodec(first);
          if (primer?.placeholder && liveCodec && liveCodec !== primer.codec) {
            if (eventImageDir)
              await fs.promises.writeFile(lastLiveKeyframeFile(eventImageDir, source.id), first).catch(() => {});
            console.warn(
              `[bridge] /stream ${sn} → live video is ${liveCodec}, not the stand-in's ${primer.codec}; model ${await deviceModel(sn)} is listed under the wrong codec in camera-codecs.mjs — ending the response so the consumer reconnects`,
            );
            feed.destroy();
            res.destroy();
            return;
          }
          // Keep the live audio's format for the next cold start. Silence in another format cannot be followed
          // in this response (go2rtc fixed its codec on it): end it, and go2rtc reconnects with the right one.
          if (kind === "audio") {
            const liveFormat = await rememberAudioFormat(eventImageDir, source.id, first);
            if (audioFormat && !sameAdtsFormat(audioFormat, liveFormat)) {
              ctx.eventLog?.(
                `/audio ${sn} → live audio is ${liveFormat ? describeAdtsFormat(liveFormat) : "not ADTS"}, not the silence's ${describeAdtsFormat(audioFormat)} — reconnecting with it`,
              );
              feed.destroy();
              res.destroy();
              return;
            }
          }
          ctx.noteStreamOpened?.(sn); // reachable again → clear any failure backoff
          let feeds = openFeeds.get(sn);
          if (!feeds) openFeeds.set(sn, (feeds = new Set()));
          // `peers` lets the idle sweep close every open request for this camera, not only this one.
          const entry = { feed, startedAt: Date.now(), lease, peers: feeds, battery };
          feeds.add(entry);
          if (!streaming.has(sn)) ctx.broadcast({ event: "streamState", deviceSn: sn, active: true });
          streaming.add(sn);
          activeStreams.set(sn, entry);
          rtspLastActive.set(sn, Date.now()); // a live stream counts as activity for the rtspStream auto-off
          if (!res.headersSent)
            res.writeHead(200, {
              "content-type": kind === "audio" ? ADTS_CONTENT_TYPE : "application/octet-stream",
              "cache-control": "no-cache",
            });
          res.write(first);
          feed.pipe(res);
          // Remember the stream's latest keyframe so the still can show what was last SEEN, not only the
          // last event — without ever waking the camera for it (see live-still.mjs).
          const still =
            kind === "stream"
              ? createLiveStillTap({
                  sn: source.id,
                  dir: eventImageDir,
                  log: ctx.eventLog ?? (() => {}),
                  onSaved: () =>
                    ctx.broadcast?.({ event: "lastScreenUpdated", deviceSn: sn, ...(view === 0 ? {} : { view }) }),
                })
              : null;
          still?.onChunk(first);
          if (still) feed.on("data", still.onChunk);
          let cleanedUp = false;
          const cleanup = () => {
            if (cleanedUp) return;
            cleanedUp = true;
            void still?.flush();
            feed.destroy();
            // pipe() ends the response only on a clean end. A feed that failed (P2P drop, warm-up timeout) or
            // closed early would leave ffmpeg on an open, silent socket until its own timeout — abort the
            // response instead, so go2rtc reconnects right away.
            if (!feed.readableEnded) res.destroy();
            feeds.delete(entry);
            if (dropWhenIdle.has(lease) && ![...feeds].some((other) => other.lease === lease)) {
              dropWhenIdle.delete(lease);
              dropClient(sn, lease); // the open that failed on this client earlier — now nobody uses it
            }
            if (activeStreams.get(sn) === entry) {
              const other = feeds.values().next().value; // an overlapping request still streaming this camera
              if (other) activeStreams.set(sn, other);
              else activeStreams.delete(sn);
            }
            if (feeds.size) return;
            openFeeds.delete(sn);
            if (streaming.delete(sn)) ctx.broadcast({ event: "streamState", deviceSn: sn, active: false });
          };
          req.on("close", cleanup);
          feed.on("error", cleanup);
          feed.on("close", cleanup);
          return;
        } catch (e) {
          feed?.destroy();
          if (isNoLiveAudio(e)) {
            // A camera shown to have no audio we serve starts unprimed next time, so it can answer 404.
            if (isNoAudioEvidence(e)) await forgetAudioFormat(eventImageDir, source.id);
            return fail(404, { error: e.message });
          }
          // Our client was dropped (or the bridge is shutting down) before its login finished: nothing was
          // opened and the camera did not fail, so neither arm the backoff nor drop the client that replaced it.
          if (isSupersededStreamClient(e)) return fail(503, { error: String(e?.message ?? e) });
          const reason = String(e?.message ?? e);
          // A failed attempt has usually woken a sleeping camera (it answers the cloud lookup only once it is
          // up), so try again at once — on a fresh session — before failing the request.
          // A session the camera has not answered yet. On 4G that is the normal wake: the camera is up after a
          // few seconds, but the cloud goes on handing out its address from before it slept for another ~30 s,
          // and the SDK gives each session 15 s to connect. It is waiting, not failing: say so, and start the
          // next session right away (this one has already closed itself).
          const waking = stopPrimer && isUnreachable(e);
          if (mayRetry(attempt) && !gone) {
            const of = attempt < attempts ? `${attempt}/${attempts}` : `${attempt}, primed`;
            if (waking) {
              const secs = Math.round((Date.now() - openStartedAt) / 1000);
              ctx.eventLog?.(
                `/stream ${sn} → camera not reachable yet after ${secs}s (attempt ${of}) — still waiting for it`,
              );
            } else ctx.eventLog?.(`/stream ${sn} → open attempt ${of} failed (${reason}) — trying again`);
            dropFailed(lease);
            // Past the attempts, pause between tries: a failure that comes back at once (cloud error) would
            // otherwise spin for the whole budget. One that took longer (a session that waited its 15 s) has
            // paused already.
            const rest = (cfg.streamOpenRetryPauseMs ?? 1000) - (Date.now() - attemptStartedAt);
            if (attempt >= attempts && rest > 0) await new Promise((r) => setTimeout(r, rest));
            continue;
          }
          // Arm backoff so the next go2rtc retry doesn't wake the radio again — once per lease.
          if (!lease || !failedLeases.has(lease)) {
            if (lease) failedLeases.add(lease);
            ctx.noteStreamFailure?.(sn, reason);
          }
          dropFailed(lease);
          return fail(502, { error: reason });
        }
      }
    }

    return json(res, 404, { error: "not found" });
  };
}
