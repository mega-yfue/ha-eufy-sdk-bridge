// When to send each frame of a live view, by the camera's own clock.
//
// An NVR T8N00 sends sound and picture over one path, so a large keyframe holds up both: measured on a T8E00, the
// sound stops for 200-370 ms every two seconds and then arrives in a burst, which is heard as stutter. Sending each
// frame at its camera time plus a fixed reserve gives back the even spacing. /stream and /audio of a view use the
// same clock, so both wait equally long and stay in sync.
import { pipeline, Transform } from "node:stream";

const RESERVE_MS = 400; // the longest delay a frame can have over the fastest one and still be sent on time
const WINDOW_MS = 10_000; // how long the fastest frame counts, so a stepped or drifting camera clock is followed
const MAX_SKEW_MS = 300; // sound can start seconds behind the picture's clock; past this it is paced by itself
const KEEP_SKEW_MS = 500; // ...and once paced together they stay so up to this, or a skew near the limit would flip it
const JUMP_MS = 1000; // an offset this far from the fastest frame's is a bad stamp or a stepped clock...
const SETTLE_MS = 500; // ...and a stepped clock once it has lasted this long

const isStamp = (ms) => Number.isSafeInteger(ms) && ms > 0;

/**
 * The camera clock as one kind of frame shows it: `observe(offset, now)` takes a frame's arrival-minus-stamp offset,
 * `low(now)` is the fastest frame's within the last one to two windows. Offsets that jump count only once they last.
 */
function createOffsets() {
  let window; // the smallest offset of this window and of the one before it
  let jump; // offsets that jumped, until they settle or one follows that did not jump
  const isFar = (a, b) => Math.abs(a - b) > JUMP_MS;
  const low = (now) => (window && now - window.at < 2 * WINDOW_MS ? Math.min(window.low, window.before) : undefined);
  return {
    low,
    /** False for a frame whose offset jumped and is not counted (yet). */
    observe(offset, now) {
      const before = low(now);
      if (before !== undefined && isFar(offset, before)) {
        if (!jump || isFar(offset, jump.low)) jump = { since: now, low: offset };
        jump.low = Math.min(jump.low, offset);
        if (now - jump.since < SETTLE_MS) return false;
        window = { at: now, low: jump.low, before: Infinity };
      } else if (!window || now - window.at >= WINDOW_MS) {
        window = { at: now, low: offset, before: before === undefined ? Infinity : window.low };
      } else window.low = Math.min(window.low, offset);
      jump = undefined;
      return true;
    },
  };
}

/**
 * The clock of one live view. `due(kind, stamp, arrivedMs)` is the wall-clock time to send a frame of `kind`
 * ("video" or "audio") that carries camera time `stamp`; it is in the past for a frame later than the reserve.
 * A frame without a camera time, or stamped far ahead, waits for the reserve, like the rest of the view.
 */
export function createLiveClock() {
  const offsets = { video: createOffsets(), audio: createOffsets() };
  let together = false; // sound and picture are close enough to share one delay
  return {
    due(kind, stamp, arrivedMs) {
      const unstamped = arrivedMs + RESERVE_MS;
      if (!isStamp(stamp)) return unstamped;
      const counted = offsets[kind].observe(arrivedMs - stamp, arrivedMs);
      const own = offsets[kind].low(arrivedMs);
      if (!counted && arrivedMs - stamp < own) return unstamped;
      const other = offsets[kind === "video" ? "audio" : "video"].low(arrivedMs) ?? own;
      together = Math.abs(other - own) <= (together ? KEEP_SKEW_MS : MAX_SKEW_MS);
      return stamp + (together ? Math.max(own, other) : own) + RESERVE_MS;
    },
  };
}

/**
 * The bytes of `source`, an object-mode Readable of `{ frame, timestampMs }`, each frame held until `dueAt(item)`.
 * Frames keep their order, and closing either side closes the other.
 */
export function paced(source, dueAt) {
  let timer;
  const bytes = new Transform({
    writableObjectMode: true,
    writableHighWaterMark: 1,
    transform(item, encoding, done) {
      const wait = dueAt(item) - Date.now();
      if (wait > 0) timer = setTimeout(done, wait, null, item.frame.data);
      else done(null, item.frame.data);
    },
    destroy(error, done) {
      clearTimeout(timer);
      done(error);
    },
  });
  // Closing either side must detach the SDK reader. The route listens for errors on the output.
  return pipeline(source, bytes, () => {});
}
