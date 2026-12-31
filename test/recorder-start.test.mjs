import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { deliversVideo, startOnKeyframe } from "../src/recorder-start.mjs";

const nal = (...bytes) => Buffer.from([0, 0, 0, 1, ...bytes]);
const key = (n) => Buffer.concat([nal(0x67, 1), nal(0x68, 1), nal(0x65, n)]);
const delta = (n) => nal(0x41, n);

/** A feed whose first keyframe was already read, and a response that keeps what it is sent. */
function setup(isDelivering, opts) {
  const feed = new PassThrough({ objectMode: true });
  const res = new PassThrough({ objectMode: true });
  const sent = [];
  res.on("data", (chunk) => sent.push(chunk.toString("hex")));
  const stop = startOnKeyframe(res, feed, key(1), { isDelivering, pollMs: 5, ...opts });
  return { feed, res, sent, stop };
}
const hex = (...chunks) => chunks.map((c) => c.toString("hex"));

test("holds the live video until go2rtc sends to the recorder, then continues from the first keyframe", async () => {
  let playing = false;
  const { feed, sent, stop } = setup(async () => playing);
  feed.write(delta(1));
  feed.write(delta(2));
  await sleep(150);
  assert.ok(sent.length >= 2, "the keyframe is repeated");
  assert.deepEqual(new Set(sent), new Set(hex(key(1))));
  playing = true;
  await sleep(40);
  feed.write(delta(3));
  await sleep(20);
  assert.deepEqual(sent.slice(-4), hex(key(1), delta(1), delta(2), delta(3)));
  stop();
});

test("continues from the newest keyframe when one arrives during the wait", async () => {
  let playing = false;
  const { feed, sent } = setup(async () => playing);
  feed.write(delta(1));
  feed.write(key(2));
  feed.write(delta(2));
  await sleep(20);
  playing = true;
  await sleep(40);
  assert.deepEqual(sent.slice(-2), hex(key(2), delta(2)));
  assert.ok(!sent.includes(delta(1).toString("hex")));
});

test("doesn't wait when go2rtc can't be asked, nor longer than the limit", async () => {
  for (const [answer, opts] of [
    [null, {}],
    [false, { maxMs: 30 }],
  ]) {
    const { feed, sent } = setup(async () => answer, opts);
    feed.write(delta(1));
    await sleep(80);
    assert.deepEqual(sent.slice(-2), hex(key(1), delta(1)));
  }
});

test("a feed that ends during the wait is still sent whole, and stop() ends the repeats", async () => {
  const ended = setup(async () => false);
  ended.feed.end(delta(1));
  await sleep(30);
  assert.deepEqual(ended.sent.slice(-2), hex(key(1), delta(1)));
  assert.ok(ended.res.writableEnded);

  const left = setup(async () => false);
  left.stop();
  const count = left.sent.length;
  await sleep(150);
  assert.equal(left.sent.length, count);
});

test("go2rtc's own Opus conversion, which takes only the sound, doesn't count as a playing recorder", () => {
  const consumer = (bytes, ...types) => ({
    ...(bytes ? { bytes_send: bytes } : {}),
    senders: types.map((codec_type) => ({ codec: { codec_type } })),
  });
  const opus = consumer(316, "audio");
  assert.equal(deliversVideo(undefined), false);
  assert.equal(deliversVideo([opus]), false);
  assert.equal(deliversVideo([opus, consumer(0, "video", "audio")]), false);
  assert.equal(deliversVideo([opus, consumer(622, "video", "audio")]), true);
});
