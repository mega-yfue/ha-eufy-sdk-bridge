// Silence for live audio that never arrived.
//
// go2rtc times an ADTS stream by counting samples, and its video by the clock. Every audio frame lost on the way from
// the camera therefore moved the sound ahead of the picture, more the longer the stream ran. The camera stamps each
// frame, so the time missing between the stamps and the samples received is filled with silence.
import { adtsFormat, canPrime, frameDurationMs, silentAdtsFrame } from "./audio-primer.mjs";

const MIN_MISSING = 3; // frames (~190 ms at 16 kHz): below this it can be jitter in the stamps
const AHEAD_MS = 2000; // stamps that run this far ahead of real time are a clock jump, not lost audio
const BEHIND_MS = 1000; // and so is this far behind the samples received

/** Answers, for each frame in turn, the silent frames to send before it. `filledMs` is the total so far. */
export function createGapFiller({ now = Date.now } = {}) {
  let base; // { stamp, at, frames }: the first frame's stamp and arrival, and the frames sent since
  let filledMs = 0;
  return {
    get filledMs() {
      return filledMs;
    },
    before({ data, sourceTimestamp: stamp }) {
      const format = adtsFormat(data);
      if (!canPrime(format) || !Number.isSafeInteger(stamp) || stamp <= 0) {
        base = undefined;
        return [];
      }
      const frameMs = frameDurationMs(format);
      const at = now();
      const elapsed = base ? stamp - base.stamp : 0;
      const sent = base ? base.frames * frameMs : 0;
      if (!base || elapsed > at - base.at + AHEAD_MS || elapsed < sent - BEHIND_MS) {
        base = { stamp, at, frames: 1 };
        return [];
      }
      const missing = Math.round((elapsed - sent) / frameMs);
      const fill = missing >= MIN_MISSING ? missing : 0;
      base.frames += fill + 1;
      filledMs += fill * frameMs;
      const silence = fill ? silentAdtsFrame(format) : undefined;
      return Array.from({ length: fill }, (_, i) => ({
        codec: "aac-lc",
        data: silence,
        sourceTimestamp: Math.round(stamp - (fill - i) * frameMs),
      }));
    },
  };
}
