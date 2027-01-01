// POST /talkback/<sn>: pipes the request body (AAC-LC) to the camera's speaker.
import { json, isUnreachable } from "../http-util.mjs";

/**
 * The SDK's error for an audio frame over the speaker's length limit. It skips that frame (64 ms) and plays on.
 * FFmpeg's AAC encoder makes one now and then at any bitrate, so it must not end the talk.
 */
const isSkippedFrame = (e) => /^talkback: frame of \d+ B exceeds/.test(e?.message ?? "");

export function createTalkbackRoute(ctx, shared) {
  const { cfg } = ctx;
  const { openStreamClient, dropClient, openFeeds, dropWhenIdle } = shared;
  // The camera's /stream and /audio run on the same client, so a talk that ends or is refused leaves it alone, as
  // they do. One that failed drops it, once no feed is streaming on it.
  const dropFailed = (sn, lease) => {
    if ([...(openFeeds.get(sn) ?? [])].some((feed) => feed.lease === lease)) dropWhenIdle.add(lease);
    else dropClient(sn, lease);
  };
  return async function talkback(req, res, { sn }) {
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
      if (!cam?.talkback) return json(res, 404, { error: "talkback not supported on this device" });
      talk = await cam.talkback();
      if (req.destroyed) {
        void talk.stop().catch(() => {});
        return;
      }
      if (talk.codec !== "aac-lc") {
        void talk.stop().catch(() => {});
        // The camera plays another codec than the AAC-LC the backchannel sends; say so in the event log too, since
        // go2rtc only sees its POST closed and logs a broken pipe.
        ctx.eventLog?.(
          `/talkback ${sn} refused: the camera plays ${talk.codec ?? "an unknown codec"}, the bridge sends aac-lc`,
        );
        return json(res, 415, { error: `unsupported talkback codec: ${talk.codec ?? "unknown"}` });
      }
      ctx.eventLog?.(`/talkback ${sn} opened`);
      const sink = talk.writable();
      let closed = false;
      let ended = false;
      let bytes = 0;
      let skipped = 0;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        req.unpipe(sink);
        ctx.eventLog?.(`/talkback ${sn} closed (${bytes}B${skipped ? `, ${skipped} oversized frames skipped` : ""})`);
        void talk.stop().catch(() => {});
      };
      const onTalkError = (e) => {
        if (isSkippedFrame(e)) return void skipped++;
        ctx.eventLog?.(`/talkback ${sn} error: ${e?.message ?? e}`);
        if (!closed) dropFailed(sn, lease);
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
      if (lease) dropFailed(sn, lease);
      ctx.eventLog?.(`/talkback ${sn} open failed: ${e?.message ?? e}`);
      if (!res.headersSent) json(res, isUnreachable(e) ? 504 : 500, { error: String(e?.message ?? e) });
    }
    return;
  };
}
