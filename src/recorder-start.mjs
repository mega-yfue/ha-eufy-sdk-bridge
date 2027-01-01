// Start a `<sn>_live` recording on the camera's first keyframe.
//
// go2rtc answers a recorder's DESCRIBE once the live video flows, but drops every frame until the recorder has
// also sent PLAY. The first keyframe falls in that gap, so the recording had no picture until the next one: ~4 s
// on a battery doorbell. So the first keyframe is repeated until go2rtc sends to a viewer, and then the live video
// follows from its latest keyframe on.
import { keyframeCodec } from "./live-still.mjs";
import { startPrimer } from "./stream-primer.mjs";

/** Whether one of go2rtc's `consumers` takes video and has been sent something, so is playing. */
export const deliversVideo = (consumers) =>
  (consumers ?? []).some((c) => c?.bytes_send > 0 && c.senders?.some((s) => s?.codec?.codec_type === "video"));

/**
 * Write `first`, the feed's first keyframe, to `res`, and pipe `feed` after it once `isDelivering()` answers true.
 * Null (go2rtc can't be asked) or `maxMs` ends the wait too. Returns a stop() for a response that ended.
 */
export function startOnKeyframe(res, feed, first, { isDelivering, pollMs = 50, maxMs = 5000, now = Date.now }) {
  const until = now() + maxMs;
  let held = [first];
  let timer;
  let done = false;
  const hold = (chunk) => {
    if (keyframeCodec(chunk)) held = [];
    held.push(chunk);
  };
  const stopPrimer = startPrimer(res, first);
  feed.on("data", hold);
  const stop = () => {
    done = true;
    clearTimeout(timer);
    stopPrimer();
    feed.off("data", hold);
    feed.off("end", release);
  };
  function release() {
    if (done) return;
    stop();
    for (const chunk of held) res.write(chunk);
    if (feed.readableEnded) res.end();
    else feed.pipe(res);
  }
  feed.once("end", release);
  const poll = async () => {
    const delivering = await isDelivering();
    if (done) return;
    if (delivering !== false || now() >= until) return release();
    timer = setTimeout(poll, pollMs);
  };
  void poll();
  return stop;
}
