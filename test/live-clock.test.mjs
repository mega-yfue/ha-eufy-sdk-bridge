// Sound and picture of a T8N00 camera, sent by the camera's clock (src/live-clock.mjs).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { openAdts } from "../src/live-audio.mjs";
import { silentAdtsFrame } from "../src/audio-primer.mjs";
import { createLiveClock } from "../src/live-clock.mjs";
import { liveFeedOpener } from "../src/live-feed.mjs";

// Five seconds of one live view, measured on a wired T8E00 behind a T8N00 (SDK 0.9.0-beta.25, 30 December 2026):
// for each frame "<ms since the frame before arrived>/<ms its camera time is after that frame's>". Every two
// seconds a keyframe holds up the picture and the sound.
const AUDIO =
  "61/64 101/64 21/64 91/64 40/64 81/64 81/64 41/64 61/64 60/64 60/64 92/64 240/64 18/64 4/64 59/64 78/64 14/64 " +
  "67/64 1/64 140/64 41/64 60/64 41/64 40/64 80/64 82/64 40/64 82/64 40/64 70/64 81/64 41/64 101/64 20/64 81/64 " +
  "111/64 20/64 61/64 60/64 62/64 80/64 40/64 309/64 24/64 80/64 1/64 86/64 1/64 71/64 71/64 1/64 79/64 81/64 1/64 " +
  "80/64 81/64 1/64 80/64 40/64 82/64 80/64 41/64 71/64 41/64 80/64 81/64 41/64 80/64 41/64 91/64 60/64 41/64 81/64 " +
  "40/64 326/64";
const VIDEO =
  "49/50 51/50 51/50 50/50 51/50 51/50 50/50 51/50 40/50 51/50 50/50 51/50 321/50 9/50 1/50 0/50 1/50 0/50 17/50 " +
  "52/50 49/50 50/50 51/50 50/50 52/50 49/50 50/50 52/50 49/50 51/50 51/50 50/50 51/50 50/50 51/50 42/50 50/50 " +
  "50/50 50/50 51/50 50/50 51/50 51/50 50/50 50/50 50/50 51/50 51/50 50/50 51/50 50/50 52/50 322/50 3/50 1/50 0/50 " +
  "1/50 0/50 21/50 50/50 52/50 50/50 50/50 42/50 49/50 51/50 50/50 51/50 51/50 50/50 51/50 50/50 51/50 50/50 51/50 " +
  "51/50 50/50 51/50 50/50 51/50 50/50 41/50 50/50 52/50 49/50 51/50 51/50 50/50 51/50 50/50 51/50 50/50 330/50 " +
  "4/50 0/50 0/50 1/50 0/50 12/50 50/50 51/50";

/** The frames of a recording as `{ at, stamp }`, starting with one that arrived at `at` with camera time `stamp`. */
function frames(steps, at, stamp) {
  const out = [{ at, stamp }];
  for (const step of steps.split(" ")) {
    const [arrival, camera] = step.split("/").map(Number);
    out.push({ at: (at += arrival), stamp: (stamp += camera) });
  }
  return out;
}
const audio = frames(AUDIO, 1017, 1000);
const video = frames(VIDEO, 1292, 1237);

const longestGap = (times) => Math.max(...times.slice(1).map((at, i) => at - times[i]));

/** When each frame is sent, with the frames of both kinds reaching one clock in the order they arrived. */
function send(clock) {
  const sent = { audio: [], video: [] };
  const all = [...audio.map((f) => ({ ...f, kind: "audio" })), ...video.map((f) => ({ ...f, kind: "video" }))];
  for (const { kind, at, stamp } of all.sort((a, b) => a.at - b.at))
    sent[kind].push({ stamp, at: Math.max(at, clock.due(kind, stamp, at), sent[kind].at(-1)?.at ?? 0) });
  return sent;
}

test("measured sound and picture that stop at every keyframe go out evenly spaced and in sync", () => {
  assert.equal(longestGap(audio.map((f) => f.at)), 326);
  assert.equal(longestGap(video.map((f) => f.at)), 330);
  const sent = send(createLiveClock());
  assert.ok(longestGap(sent.audio.slice(5).map((f) => f.at)) <= 70, "sound");
  assert.ok(longestGap(sent.video.slice(5).map((f) => f.at)) <= 60, "picture");
  const delay = (f) => f.at - f.stamp;
  assert.ok(Math.abs(delay(sent.audio.at(-1)) - delay(sent.video.at(-1))) <= 5, "in sync");
});

test("a frame waits for the reserve over the fastest one, and one without a camera time for all of it", () => {
  const clock = createLiveClock();
  assert.equal(clock.due("audio", 1000, 5000), 5400);
  assert.equal(clock.due("audio", 1064, 5200), 5464, "late by 136 ms: held that much less");
  assert.ok(clock.due("audio", 1128, 5700) < 5700, "later than the reserve: sent at once");
  for (const stamp of [undefined, 0, NaN]) assert.equal(clock.due("audio", stamp, 6000), 6400);
});

test("sound whose clock is far from the picture's is paced by itself", () => {
  const clock = createLiveClock();
  clock.due("video", 5000, 5000);
  assert.equal(clock.due("audio", 1000, 5010), 5410);
  assert.equal(clock.due("video", 5050, 5050), 5450);
});

/** Feed `clock` a frame of `kind` every 50 ms from `from` to `to`; how long each one is held. */
function holds(clock, kind, from, to, stampOf) {
  const out = [];
  for (let t = from; t < to; t += 50) out.push(clock.due(kind, stampOf(t), t) - t);
  return out;
}

test("a camera clock that steps, back or ahead, is followed again after half a second", () => {
  for (const step of [-40_000, 40_000]) {
    const clock = createLiveClock();
    holds(clock, "video", 100_000, 101_000, (t) => t);
    const after = holds(clock, "video", 101_000, 103_000, (t) => t + step);
    // Until then a frame stamped ahead waits for the reserve, and one stamped back counts as late.
    assert.ok(after.slice(0, 10).every((held) => (step > 0 ? held === 400 : held <= 0)));
    assert.ok(after.slice(10).every((held) => held === 400));
  }
});

test("a single bad stamp changes nothing for the frames after it", () => {
  for (const bad of [-40_000, 40_000]) {
    const clock = createLiveClock();
    const held = holds(clock, "video", 100_000, 105_000, (t) => (t % 1000 === 500 ? t + bad : t));
    assert.ok(held.every((ms, i) => ms === 400 || (bad < 0 && i % 20 === 10)));
  }
});

test("a stall that catches up is no clock step", () => {
  const clock = createLiveClock();
  holds(clock, "video", 100_000, 101_000, (t) => t);
  // Two seconds of frames arrive together, then the camera goes on as before.
  for (let stamp = 101_000; stamp < 103_000; stamp += 50) clock.due("video", stamp, 103_000);
  assert.ok(holds(clock, "video", 103_000, 104_000, (t) => t).every((held) => held === 400));
});

test("a skew around the limit does not flip the sound's delay", () => {
  const clock = createLiveClock();
  const held = [];
  for (let t = 100_000; t < 200_000; t += 50) {
    clock.due("video", t - 1000, t);
    // Every 25 s the sound's skew to the picture changes between 280 and 320 ms.
    const skew = Math.floor(t / 25_000) % 2 ? 320 : 280;
    held.push(clock.due("audio", t - 1000 + skew, t) - t);
  }
  assert.ok(Math.min(...held) >= 660 && Math.max(...held) <= 720, `${Math.min(...held)}-${Math.max(...held)} ms`);
});

test("/audio frames are held to their time, in order, and leaving cancels the one waiting", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const handle = new EventEmitter();
  let stops = 0;
  handle.stop = () => void stops++;
  const opening = openAdts(handle, { clock: createLiveClock() });
  const data = silentAdtsFrame({ mpeg2: 0, profile: 1, rateIndex: 8, channels: 1 });
  const push = (stamp) => handle.emit("audio", { codec: "aac-lc", data, sourceTimestamp: stamp });
  push(1000);
  push(1064); // a burst: both arrive at once
  push(1128);
  const out = await opening;
  const sent = [];
  out.on("data", (d) => {
    assert.deepEqual(d, data);
    sent.push(Date.now());
  });
  for (let i = 0; i < 530; i++) {
    t.mock.timers.tick(1);
    await turn();
  }
  // The burst's last frame is the fastest one, so the clock is set by it.
  assert.equal(sent.length, 3);
  assert.ok(sent.every((at, i) => i === 0 || at >= sent[i - 1]) && sent[2] <= 10_401);
  push(1700);
  await turn();
  out.destroy();
  await turn();
  assert.equal(stops, 1);
  t.mock.timers.tick(1000);
  assert.equal(sent.length, 3);
});

test("/stream follows the clock it is given", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const source = new Readable({ objectMode: true, read() {} });
  const open = liveFeedOpener({ openReadable: async () => source }, { pace: true, clock: createLiveClock() });
  const feed = await open();
  const sent = [];
  feed.on("data", () => sent.push(Date.now()));
  source.push({ frame: { data: Buffer.from("a"), sourceTimestamp: 1000 }, timestampMs: 10_000 });
  await turn();
  t.mock.timers.tick(399);
  await turn();
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(sent, [10_400]);
  feed.destroy();
  await turn();
  assert.equal(source.destroyed, true);
});
