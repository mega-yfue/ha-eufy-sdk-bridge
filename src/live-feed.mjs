// How /stream opens a camera's live video as a raw Annex-B Readable.
//
// The SDK offers `openReadable` only on devices whose codec is "camera". A camera-capable device with
// another codec (the T8530 Video Smart Lock is codec "lock") still has the ungated `live()`, which attaches
// to the same shared live source and hands back a consumer emitting one access unit per `video` event.
// For those, wrap the consumer the way the SDK's own readable egress does.
//
// The same wrapper serves a caller that wants the battery-budget notice. The SDK bounds a battery camera's
// stream to a budget (45 s by default), then emits `budget` on each consumer with an `extend()` handle and a
// 10 s grace before it stops the stream. openReadable() drops that event, so a watched battery stream would
// always end after ~55 s: the viewer froze and only reopening the view brought the picture back.
import { Readable } from "node:stream";
import { paced } from "./live-clock.mjs";

// A large keyframe can arrive with several following frames. FFmpeg stamps the raw bytes by
// wall clock, so it would give those pictures the same time. Start at once and space the burst
// by camera time, never scheduling a frame past 400 ms from its SDK arrival.
function pacedVideo(source) {
  let previous, due;
  return paced(source, ({ frame, timestampMs }) => {
    const now = Date.now();
    const stamp = frame.sourceTimestamp;
    const current = Number.isSafeInteger(stamp) && stamp > 0 ? stamp : undefined;
    const delta = current - previous;
    previous = current;
    const valid = delta >= 10 && delta <= 125 && Number.isSafeInteger(timestampMs) && timestampMs <= now;
    return (due = valid ? Math.max(now, Math.min(due + delta, timestampMs + 400)) : now);
  });
}

/**
 * The function that opens this camera's live feed, or undefined when it has no live video at all.
 * Prefers the SDK's `openReadable`; falls back to `live()`. `onBudget(notice)` is called for each
 * battery-budget notice (`notice.extend(ms?)` keeps the stream going), which only `live()` can report, so
 * passing it prefers `live()` instead.
 *
 * `onFirstAudio(frame)` runs for the first `audio` frame when this opener uses `live()`, then the listener
 * detaches. The `openReadable` path never calls it. The callback must not pause or resume the consumer.
 *
 * `pace` spaces the frames of an `openReadable` feed by camera time; with `clock` they follow that live-clock.mjs
 * clock, which the view's /audio shares.
 */
export function liveFeedOpener(cam, { onBudget, onFirstAudio, pace, clock } = {}) {
  if (cam?.live && (onBudget || !cam.openReadable))
    return async (opts) => {
      const feed = readableFromLive(await cam.live(opts), { onFirstAudio });
      if (onBudget) feed.on("budget", onBudget);
      return feed;
    };
  if (pace && cam?.openReadable)
    return async (opts) => {
      const source = await cam.openReadable({ ...opts, objectMode: true, arrivalTime: true, highWaterMark: 8 });
      if (!clock) return pacedVideo(source);
      return paced(source, ({ frame, timestampMs }) => clock.due("video", frame.sourceTimestamp, timestampMs));
    };
  if (cam?.openReadable) return (opts) => cam.openReadable(opts);
  return undefined;
}

/**
 * A raw Annex-B Readable over a `live()` consumer. Backpressure pauses the consumer, so a slow reader
 * drops to the next keyframe inside the SDK instead of buffering here. Destroying the Readable stops the
 * consumer, which detaches it from the shared source.
 *
 * `onFirstAudio` hears one `audio` frame and is removed before it runs, so it cannot see a second frame and
 * must not pause the consumer. Audio is not pushed into this Readable.
 */
export function readableFromLive(consumer, { onFirstAudio } = {}) {
  const onAudio = onFirstAudio
    ? (frame) => {
        consumer.off("audio", onAudio);
        onFirstAudio(frame);
      }
    : undefined;
  if (onAudio) consumer.on("audio", onAudio);
  const readable = new Readable({
    read() {
      consumer.resume?.();
    },
    destroy(err, cb) {
      if (onAudio) consumer.off("audio", onAudio);
      consumer.stop();
      cb(err);
    },
  });
  consumer.on("video", (frame) => {
    if (!readable.push(frame.data)) consumer.pause?.();
  });
  consumer.on("budget", (notice) => readable.emit("budget", notice));
  consumer.on("stop", () => readable.push(null));
  consumer.on("error", (err) => readable.destroy(err));
  return readable;
}
