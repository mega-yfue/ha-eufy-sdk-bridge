import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { liveFeedOpener } from "../src/live-feed.mjs";

async function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let source;
  const open = liveFeedOpener(
    {
      openReadable: async (opts) => {
        assert.equal(opts.view, 1);
        assert.ok(opts.objectMode && opts.arrivalTime);
        source = new Readable({ ...opts, read() {} });
        return source;
      },
    },
    { pace: true },
  );
  const feed = await open({ view: 1 });
  t.after(() => feed.destroy());
  const sent = [];
  feed.on("data", (data) => sent.push([Date.now(), data.toString()]));
  const push = (text, stamp, timestampMs = Date.now()) =>
    source.push({ frame: { data: Buffer.from(text), sourceTimestamp: stamp }, timestampMs });
  return { source, feed, push, sent };
}

test("a video burst starts immediately and keeps the camera spacing and byte order", async (t) => {
  const { source, feed, push, sent } = await setup(t);
  push("first", 100);
  push("second", 150);
  push("third", 200);
  source.push(null);
  await turn();
  assert.deepEqual(sent, [[1000, "first"]]);
  t.mock.timers.tick(49);
  assert.equal(sent.length, 1);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(sent[1], [1050, "second"]);
  t.mock.timers.tick(50);
  await finished(feed);
  assert.deepEqual(sent[2], [1100, "third"]);
});

test("the hold ends 400 ms after SDK arrival even for frames waiting in the queue", async (t) => {
  const { push, sent } = await setup(t);
  for (let i = 1; i <= 6; i++) push(String(i), i * 100);
  await turn();
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(100);
    await turn();
  }
  assert.deepEqual(
    sent.map(([at]) => at),
    [1000, 1100, 1200, 1300, 1400, 1400],
  );
  t.mock.timers.tick(300);
  push("late", 700);
  await turn();
  assert.deepEqual(sent.at(-1), [1700, "late"]);
});

test("missing, jumping, reversed and implausible clocks never delay the picture", async (t) => {
  const { push, sent } = await setup(t);
  for (const stamp of [100, 100, 109, 5, 131, undefined, 181, NaN, 0, 50]) push("reset", stamp);
  push("future", 100, 1001);
  push("old", 150, 500);
  await turn();
  assert.equal(sent.length, 12);
  assert.ok(sent.every(([at]) => at === 1000));
});

test("a stalled reader stops draining the SDK feed and closing cancels a pending frame", async (t) => {
  const { source, feed, push, sent } = await setup(t);
  for (let i = 0; i < 20; i++) push("frame", 100 + i * 50);
  await turn();
  assert.equal(source.isPaused(), true);
  assert.ok(source.readableLength >= 18);
  feed.destroy();
  await turn();
  assert.equal(source.destroyed, true);
  t.mock.timers.tick(500);
  assert.equal(sent.length, 1);
});

test("an SDK error during a hold ends the output with the same error", async (t) => {
  const { source, feed, push, sent } = await setup(t);
  push("first", 100);
  push("held", 150);
  await turn();
  const done = finished(feed);
  source.destroy(new Error("camera stopped"));
  await assert.rejects(done, /camera stopped/);
  t.mock.timers.tick(100);
  assert.deepEqual(sent, [[1000, "first"]]);
});
