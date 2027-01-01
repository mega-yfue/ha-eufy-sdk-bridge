// HTTP surface: live video (go2rtc pulls /stream/<sn>), a snapshot still, the persisted last-event
// thumbnail, the latest detection's stored clip, and /healthz. Video is deliberately OFF the WS — connecting to /stream is what opens the
// camera, disconnecting is what stops it, so there's no "is it streaming" flag to drift. Returns the
// request handler; server.mjs wraps it in http.createServer.
// The routes themselves live in routes/; this module parses the URL once and dispatches.
import { cameraView, requestedView, requestedOutputResolution, requestedInstant } from "./camera-views.mjs";
import { json, html, statusPage } from "./http-util.mjs";
import { createStreamClients } from "./routes/stream-clients.mjs";
import { createTalkbackRoute } from "./routes/talkback.mjs";
import { createSnapshotRoute } from "./routes/snapshot.mjs";
import { createStoredMediaRoutes } from "./routes/stored-media.mjs";
import { createStreamRoute } from "./routes/stream.mjs";
import { createStationCalls } from "./station-calls.mjs";

export function createHttpHandler(ctx) {
  const { cfg, SCHEMA_VERSION } = ctx;
  const { openStreamClient, dropClient, deviceModel, mustSignInFirst, usesControlClient } = createStreamClients(ctx);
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
  // The live calls /stream and /snapshot hold open per station, capped by STATION_LIVE_CALL_MAX.
  const stationCalls = createStationCalls({
    max: cfg?.stationLiveCallMax,
    stationOf: (sn) => ctx.eufy?.deviceState?.(sn)?.stationSn,
  });
  // Created once here and handed to the routes that share it.
  const shared = {
    stationCalls,
    openStreamClient,
    dropClient,
    deviceModel,
    mustSignInFirst,
    usesControlClient,
    streaming,
    idleSuspended,
    activeStreams,
    lastPullAttempt,
    rtspLastActive,
    openFeeds,
    failedLeases,
    dropWhenIdle,
  };
  const talkback = createTalkbackRoute(ctx, shared);
  const snapshot = createSnapshotRoute(ctx, shared);
  const media = createStoredMediaRoutes(ctx);
  const stream = createStreamRoute(ctx, shared);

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
        // Push data messages since boot, and seconds since the last (null before the first): a connected channel
        // with 0 messages carries nothing; messages without events point at decoding instead (see `push undecoded:`).
        pushMessages: flags.pushMessages ?? 0,
        lastPushAgoSec: flags.lastPushAt ? Math.round((Date.now() - flags.lastPushAt) / 1000) : null,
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

    if (kind === "talkback" && sn && req.method === "POST") return talkback(req, res, { sn });

    let view = 0;
    let outputResolution;
    let instant = true;
    if ((kind === "stream" || kind === "snapshot" || kind === "audio" || kind === "last-screen") && sn) {
      try {
        view = requestedView(url.searchParams);
        outputResolution = requestedOutputResolution(url.searchParams);
        if (kind === "stream") instant = requestedInstant(url.searchParams);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    const source = cameraView(sn, view, outputResolution);
    const route = { url, kind, sn, view, outputResolution, source, instant };

    if (kind === "snapshot" && sn) return snapshot(req, res, route);
    if (kind === "last-screen" && sn) return media.lastScreen(req, res, route);
    if (kind === "event-image" && sn) return media.eventImage(req, res, route);
    if (kind === "clip" && sn) return media.clip(req, res, route);
    if (kind === "recordings" && sn) return media.recordings(req, res, route);
    if (kind === "recording" && sn) return media.recording(req, res, route);
    if ((kind === "stream" || kind === "audio") && sn) return stream(req, res, route);

    return json(res, 404, { error: "not found" });
  };
}
