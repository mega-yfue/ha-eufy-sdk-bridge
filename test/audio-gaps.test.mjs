import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createGapFiller } from "../src/audio-gaps.mjs";
import { openAdts } from "../src/live-audio.mjs";
import { createLiveClock } from "../src/live-clock.mjs";
import { adtsFormat, silentAdtsFrame } from "../src/audio-primer.mjs";

const DATA = Buffer.from("fff16040017ffc00000007", "hex"); // AAC-LC 16 kHz mono: 64 ms a frame
const T0 = 1_767_000_000_000;
const frame = (stamp) => ({ codec: "aac-lc", data: DATA, sourceTimestamp: stamp });

/** Runs frames of [stamp, arrival] through a filler; answers how many silent frames went before each. */
function run(frames) {
  let at = 0;
  const gaps = createGapFiller({ now: () => at });
  const fills = frames.map(([stamp, arrival = stamp]) => ((at = arrival), gaps.before(frame(stamp)).length));
  return { fills, gaps };
}

test("lost audio is filled, so the samples sent keep up with the camera's clock", () => {
  const kept = Array.from({ length: 400 }, (_, i) => i).filter((i) => (i * 64) % 2500 >= 500);
  const { fills, gaps } = run(kept.map((i) => [T0 + i * 64]));
  const sent = kept.length + fills.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sent - (kept.at(-1) - kept[0] + 1)) < 3, `${sent} frames sent`);
  assert.equal(gaps.filledMs, fills.reduce((a, b) => a + b, 0) * 64);
});

test("audio that is only late, or unevenly stamped, is not filled", () => {
  const late = Array.from({ length: 60 }, (_, i) => [T0 + i * 64, T0 + (i >= 20 && i < 35 ? 35 : i) * 64]);
  assert.ok(run(late).fills.every((n) => n === 0));
  const uneven = Array.from({ length: 60 }, (_, i) => [T0 + i * 64 + (i % 2 ? 60 : 0)]);
  assert.ok(run(uneven).fills.every((n) => n === 0));
});

test("a jump of the camera's clock is not lost audio, and a frame without a stamp is passed on", () => {
  assert.deepEqual(run([[T0], [T0 + 3_600_000, T0 + 64], [T0 + 3_600_064, T0 + 128]]).fills, [0, 0, 0]);
  assert.deepEqual(run([[T0], [T0 - 5000, T0 + 64], [T0 - 4936, T0 + 128]]).fills, [0, 0, 0]);
  assert.deepEqual(run([[T0], [undefined, T0 + 640], [T0 + 1280]]).fills, [0, 0, 0]);
});

test("openAdts sends the silence in the camera's format and reports how much", async () => {
  const silence = silentAdtsFrame(adtsFormat(DATA)).toString("hex");
  for (const clock of [undefined, createLiveClock()]) {
    const handle = Object.assign(new EventEmitter(), { stop() {} });
    let at = T0;
    let filled;
    const opening = openAdts(handle, {
      clock,
      gaps: createGapFiller({ now: () => at }),
      onEnd: (ms) => (filled = ms),
    });
    handle.emit("audio", frame(at));
    const out = await opening;
    at += 5 * 64;
    handle.emit("audio", frame(at));
    handle.emit("stop");
    const sent = [];
    for await (const chunk of out) sent.push(chunk);
    assert.equal(Buffer.concat(sent).toString("hex"), DATA.toString("hex") + silence.repeat(4) + DATA.toString("hex"));
    assert.equal(filled, 4 * 64);
  }
});
