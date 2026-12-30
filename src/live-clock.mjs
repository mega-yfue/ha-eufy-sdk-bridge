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
const REJOIN_SKEW_MS = 200; // and until it is back within this, so a skew around the limit does not flip the delay
const JUMP_MS = 1000; // an offset this far from the fastest frame's is a jump of the camera clock, or a bad stamp
const JUMP_CONFIRM_MS = 500; // a jump that lasts this long is the new clock; a bad stamp or a late burst is over sooner

const isStamp = (ms) => Number.isSafeInteger(ms) && ms > 0;

/**
 * The clock of one live view. `due(kind, stamp, arrivedMs)` is the wall-clock time to send a frame of `kind`
 * ("video" or "audio") that carries camera time `stamp`; it is in the past for a frame later than the reserve.
 * A frame without a camera time waits for the reserve, like the rest of the view, and so does one stamped far ahead.
 */
export function createLiveClock() {
  const windows = {}; // kind -> the smallest arrival-minus-stamp offset of this window and of the one before it
  const jumps = {}; // kind -> since when every frame has been a jump away, and their smallest offset
  let apart = false; // sound and picture are paced each by its own clock
  const offsetOf = (kind, now) => {
    const w = windows[kind];
    return w && now - w.at < 2 * WINDOW_MS ? Math.min(w.low, w.before) : undefined;
  };
  const observe = (kind, offset, now) => {
    let w = windows[kind];
    if (!w || now - w.at >= WINDOW_MS) {
      const before = w && now - w.at < 2 * WINDOW_MS ? w.low : Infinity;
      w = windows[kind] = { at: now, low: Infinity, before };
    }
    w.low = Math.min(w.low, offset);
  };
  /** Whether the frame is a jump away from the clock. A jump that lasts becomes the clock. */
  const isJump = (kind, offset, now) => {
    const base = offsetOf(kind, now);
    if (base === undefined || Math.abs(offset - base) <= JUMP_MS) {
      delete jumps[kind];
      return false;
    }
    const jump = (jumps[kind] ??= { since: now, low: Infinity });
    jump.low = Math.min(jump.low, offset);
    if (now - jump.since < JUMP_CONFIRM_MS) return true;
    windows[kind] = { at: now, low: jump.low, before: Infinity };
    delete jumps[kind];
    return false;
  };
  return {
    due(kind, stamp, arrivedMs) {
      if (!isStamp(stamp)) return arrivedMs + RESERVE_MS;
      const offset = arrivedMs - stamp;
      // Not counted: far ahead it waits for the reserve, far behind it is late and goes out at once.
      if (isJump(kind, offset, arrivedMs))
        return offset < offsetOf(kind, arrivedMs) ? arrivedMs + RESERVE_MS : arrivedMs;
      observe(kind, offset, arrivedMs);
      const own = offsetOf(kind, arrivedMs);
      const other = offsetOf(kind === "video" ? "audio" : "video", arrivedMs);
      if (other === undefined) return stamp + own + RESERVE_MS;
      apart = Math.abs(other - own) > (apart ? REJOIN_SKEW_MS : MAX_SKEW_MS);
      return stamp + (apart ? own : Math.max(own, other)) + RESERVE_MS;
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
