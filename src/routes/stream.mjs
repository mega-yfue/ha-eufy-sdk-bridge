// /stream/<sn> (video) and /audio/<sn> (ADTS audio): live feeds go2rtc pulls. Connecting opens the camera,
// disconnecting stops it.
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isSignInNeeded, isSupersededStreamClient } from "../../streams.mjs";
import { createLiveStillTap, keyframeCodec, lastLiveKeyframeFile } from "../live-still.mjs";
import { restreamCarriesLiveAudio } from "../../go2rtc-config.mjs";
import { liveFeedOpener } from "../live-feed.mjs";
import { createLiveClock } from "../live-clock.mjs";
import { loadPrimer, startPrimer } from "../stream-primer.mjs";
import { deliversVideo, startOnKeyframe } from "../recorder-start.mjs";
import { placeholderFor } from "../stream-placeholder.mjs";
import { modelVideoCodec } from "../camera-codecs.mjs";
import { openAdts, isNoLiveAudio, isNoAudioEvidence, ADTS_CONTENT_TYPE } from "../live-audio.mjs";
import {
  loadAudioFormat,
  rememberAudioFormat,
  forgetAudioFormat,
  startAudioPrimer,
  sameAdtsFormat,
  describeAdtsFormat,
} from "../audio-primer.mjs";
import { onBatteryPower } from "../power.mjs";
import { COMBINED_VIEW, cameraViews, liveViewOptions, recorderStreamId, viewOutputs } from "../camera-views.mjs";
import { json, isUnreachable, firstChunk } from "../http-util.mjs";

// Throttle the go2rtc consumer probe per device (a stream can be re-requested on a tight retry loop).
// `0` disables the probe; the immediate-requester line still logs on every request.
const STREAM_CONSUMER_LOG_MS = Number(process.env.BRIDGE_STREAM_CONSUMER_LOG_MS ?? 15000);

export function createStreamRoute(ctx, shared) {
  const { cfg, eventImageDir } = ctx;
  const { openStreamClient, dropClient, deviceModel, mustSignInFirst } = shared;
  const { streaming, idleSuspended, activeStreams, lastPullAttempt, rtspLastActive } = shared;
  const { openFeeds, failedLeases, dropWhenIdle, stationCalls } = shared;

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

  // One clock per live view: its /stream and /audio send by the same one (see live-clock.mjs).
  const liveClocks = new Map(); // source id -> clock
  function liveClock(id) {
    if (!liveClocks.has(id)) liveClocks.set(id, createLiveClock());
    return liveClocks.get(id);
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

  // Whether go2rtc has started sending to a viewer of this stream's video, or null when it cannot be asked. Its own
  // Opus conversion is listed as a viewer too, but takes the sound only, and before the real viewer plays.
  async function go2rtcDelivers(name) {
    if (ctx.go2rtcDelivers) return ctx.go2rtcDelivers(name); // tests
    try {
      const r = await fetch(`http://127.0.0.1:${go2rtcApiPort}/api/streams?src=${encodeURIComponent(name)}`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!r.ok) return null;
      return deliversVideo((await r.json())?.consumers);
    } catch {
      return null;
    }
  }

  // A battery camera's stream reached its budget (see live-feed.mjs): keep it going while someone still
  // watches, up to STREAM_BATTERY_MAX_MS. Not extending lets the SDK stop the stream after its grace.
  // `name` is the go2rtc stream the request serves: `<sn>`, or `<sn>_live` for a request without instant start.
  async function onStreamBudget(sn, notice, res, name = sn) {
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
    const consumers = await go2rtcConsumerCount(name);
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
  function noteStreamRequest(sn, req, name = sn, kind = "stream") {
    const ip = req.socket?.remoteAddress ?? "?";
    const ua = req.headers["user-agent"] ?? "";
    const label = name === sn ? sn : `${sn} (${name})`;
    ctx.eventLog?.(`/${kind} ${label} requested by ${ip}${ua ? ` (UA: ${ua})` : ""}`);
    if (!STREAM_CONSUMER_LOG_MS) return;
    const now = Date.now();
    if (now - (lastConsumerLog.get(name) ?? 0) < STREAM_CONSUMER_LOG_MS) return;
    lastConsumerLog.set(name, now);
    void logStreamConsumers(name);
  }

  // The station live-call slot a request holds (see station-calls.mjs) lives in `call.release`. A request that
  // ends up streaming hands it to its feed's cleanup; on every other way out it is released here.
  return async function stream(req, res, route) {
    const call = { release: null };
    try {
      return await serve(req, res, route, call);
    } finally {
      call.release?.();
    }
  };

  async function serve(req, res, { kind, sn, view, outputResolution, source, instant: allowInstant = true }, call) {
    // `?instant=0` (the `<sn>_live` go2rtc stream, for recorders) waits for live video: no kept keyframe and no
    // stand-in, so a recording never starts on a frozen picture. go2rtc lists its consumers under `<sn>_live`.
    const go2rtcName = kind === "stream" && !allowInstant ? recorderStreamId(sn) : sn;
    noteStreamRequest(sn, req, go2rtcName, kind); // trace who is pulling this stream (incl. go2rtc's real consumers)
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
    // Refused before it is primed: go2rtc retries a source that fails to open ever more slowly, down to once a
    // minute, but reconnects every second to one that opened and ended.
    if (mustSignInFirst(sn)) return json(res, 503, { error: "not authenticated", auth: ctx.authStatus?.() });
    // The viewer can leave while the session is still opening (login, P2P connect, warm-up). Watch for
    // that from the start: a feed opened for nobody would hold the camera's live source open and report
    // it as streaming until the idle timeout.
    let gone = false;
    const onGone = () => (gone = true);
    res.once("close", onGone);
    // STATION_LIVE_CALL_MAX: a station at its cap gets no further call. Wait briefly for one to end, before
    // anything is sent, so a refusal is still a status code: go2rtc retries a source that fails to open ever
    // more slowly, instead of every second. Requests sharing this camera's live source share its slot.
    if (stationCalls) {
      const key = `live:${source.id}`;
      call.release = stationCalls.tryAcquire(sn, key);
      if (!call.release && cfg.stationLiveCallWaitMs > 0) {
        const { station, open, max } = stationCalls.usage(sn);
        ctx.eventLog?.(
          `/stream ${sn} → station ${station} has ${open}/${max} live calls open — waiting for one to end`,
        );
        call.release = await stationCalls.acquire(sn, key, cfg.stationLiveCallWaitMs);
      }
      if (!call.release) {
        const { station, open, max } = stationCalls.usage(sn);
        const error = `station ${station} is at its live-call cap (${open}/${max} open, STATION_LIVE_CALL_MAX) — retry when a stream ends`;
        ctx.eventLog?.(`/stream ${sn} → 503 ${error}`);
        res.off("close", onGone);
        return json(res, 503, { error });
      }
      if (gone) return; // left while waiting for a slot
    }
    // Instant start: answer now with the last live keyframe, repeated until the live feed takes over, so
    // the consumer's RTSP DESCRIBE does not time out while the camera wakes (see stream-primer.mjs).
    // A camera never watched here has no kept keyframe: it starts with the stand-in picture instead, in the
    // codec its model is listed with (camera-codecs.mjs). A model not listed there gets no stand-in and waits
    // for its live video: go2rtc does not move a consumer that fixed its codec on the stand-in to a live
    // track in another codec. Only where live keyframes are kept, so the next start has the real picture.
    // Only the primary view: whether a secondary one exists is known once the camera answers, and that
    // answer must stay a 404 rather than a primed response.
    const instant = kind === "stream" && allowInstant && cfg.streamInstantStart && view === 0 && !outputResolution;
    // A kept keyframe past STREAM_PRIMER_MAX_AGE_MS counts as none: an old scene is worse than the stand-in.
    const onStale = (ageMs) =>
      ctx.eventLog?.(
        `/stream ${sn} → last live picture not used: ${(ageMs / 3_600_000).toFixed(1)} h old, past STREAM_PRIMER_MAX_AGE_MS`,
      );
    let primer = instant ? await loadPrimer(eventImageDir, sn, { maxAgeMs: cfg.streamPrimerMaxAgeMs, onStale }) : null;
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
    // A secondary view has a format of its own, kept only once its audio was heard, so it is known to exist.
    const audioFormat =
      kind === "audio" && cfg.streamInstantStart ? await loadAudioFormat(eventImageDir, source.id) : null;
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
        // Only these wired NVR views have verified millisecond timestamps.
        const stamped =
          !outputResolution &&
          dev.stationSn?.startsWith("T8N00") &&
          ((desc?.model === "T8E00" && (view < 2 || view === COMBINED_VIEW)) ||
            (["T8P00", "T8P10"].includes(desc?.model) && view === 0)) &&
          client.powerTierOf?.(sn) === "wired";
        const clock = stamped && restreamCarriesLiveAudio(cfg, sn) ? liveClock(source.id) : undefined;
        const onAudioEnd = (filledMs) => {
          if (filledMs)
            ctx.eventLog?.(`/audio ${sn} → ${(filledMs / 1000).toFixed(1)} s of lost sound was sent as silence`);
        };
        const openFeed =
          kind === "audio"
            ? cam?.live &&
              (async (opts) =>
                openAdts(await cam.live(opts), { primed: Boolean(audioFormat), until: res, clock, onEnd: onAudioEnd }))
            : liveFeedOpener(cam, {
                pace: stamped,
                clock,
                ...(battery ? { onBudget: (notice) => void onStreamBudget(sn, notice, res, go2rtcName) } : {}),
                ...(onFirstAudio ? { onFirstAudio } : {}),
              });
        if (!openFeed) return fail(404, { error: `no live ${kind === "audio" ? "audio" : "video"} on this device` });
        const views = cameraViews(dev);
        if (!views.includes(view)) return fail(404, { error: "unsupported camera view", view });
        if (outputResolution && !viewOutputs(view, cam).includes(outputResolution))
          return fail(404, { error: "unsupported output resolution" });
        if (gone) return stopPrimer?.(); // don't wake the camera for a viewer that already left
        // The battery budget only takes effect when this call opens the session, which it does: the stream
        // client is dedicated to /stream (stills go through the control client), so nothing opens it first.
        const budget = cfg.streamBatteryBudgetMs;
        const opts = {
          ...(budget ? { batteryBudgetMs: budget } : {}),
          ...liveViewOptions(views, view),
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
        const releaseCall = call.release; // the slot now lives as long as this feed
        call.release = null;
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
        // A recorder's stream pulled by the bundled go2rtc waits for the recorder to play (see recorder-start.mjs).
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress);
        let stopStart;
        if (kind === "stream" && !allowInstant && local && cfg.go2rtcEnable !== false && liveCodec) {
          stopStart = startOnKeyframe(res, feed, first, { isDelivering: () => go2rtcDelivers(go2rtcName) });
        } else {
          res.write(first);
          feed.pipe(res);
        }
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
          stopStart?.();
          void still?.flush();
          feed.destroy();
          // pipe() ends the response only on a clean end. A feed that failed (P2P drop, warm-up timeout) or
          // closed early would leave ffmpeg on an open, silent socket until its own timeout — abort the
          // response instead, so go2rtc reconnects right away.
          if (!feed.readableEnded) res.destroy();
          feeds.delete(entry);
          releaseCall?.();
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
        // An incompatible viewer holds the source. Keep its session and let the next pull try as soon as it leaves.
        if (e?.name === "StationStreamBusyError")
          return fail(503, { error: "station is serving another camera or view" });
        // Our client was dropped (or the bridge is shutting down) before its login finished: nothing was
        // opened and the camera did not fail, so neither arm the backoff nor drop the client that replaced it.
        if (isSupersededStreamClient(e)) return fail(503, { error: String(e?.message ?? e) });
        // The user has to sign in first (see openStreamClient). The camera did not fail, so no backoff: its stream
        // opens again right after. And no retry, which would only have eufy send another code.
        if (isSignInNeeded(e)) {
          ctx.eventLog?.(`/stream ${sn} → not opened: eufy needs the user to sign in (${e.login?.status})`);
          return fail(503, { error: "not authenticated", auth: ctx.authStatus?.() });
        }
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
          if (attempt >= attempts && rest > 0) await sleep(rest);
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
}
