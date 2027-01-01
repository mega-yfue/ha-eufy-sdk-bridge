// The guard that recovers a station which stops answering the direct history read: reopen the session
// after `threshold` silent reads, again at growing intervals while it stays silent, and never count a
// station that has not answered since boot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStationSilenceGuard } from "../src/station-silence.mjs";

function harness(threshold = 3) {
  const calls = [];
  const clock = { ms: 0, advance: (min) => (clock.ms += min * 60_000) };
  const guard = createStationSilenceGuard({
    threshold,
    recycle: async (sn) => calls.push(`recycle ${sn}`),
    now: () => clock.ms,
  });
  const silent = (sn = "HB1") => guard.noteRead(sn, { answered: false, answeredBefore: true });
  const answered = (sn = "HB1") => guard.noteRead(sn, { answered: true, answeredBefore: true });
  return { guard, calls, clock, silent, answered };
}

test("a station that has never answered is left alone", async () => {
  const { guard, calls } = harness();
  for (let i = 0; i < 10; i++) await guard.noteRead("HB1", { answered: false, answeredBefore: false });
  assert.deepEqual(calls, []);
});

test("silent reads below the threshold do nothing", async () => {
  const { calls, silent } = harness();
  await silent();
  await silent();
  assert.deepEqual(calls, []);
});

test("reaching the threshold reopens the station's connection once", async () => {
  const { calls, silent } = harness();
  for (let i = 0; i < 3; i++) await silent();
  assert.deepEqual(calls, ["recycle HB1"]);
});

test("an answer resets the count", async () => {
  const { calls, silent, answered } = harness();
  await silent();
  await silent();
  await answered();
  await silent();
  await silent();
  assert.deepEqual(calls, []);
});

test("still silent after the reopen: reopened again after 10 min, then at doubling intervals up to 2 h", async () => {
  const { calls, clock, silent } = harness();
  for (let i = 0; i < 3; i++) await silent();
  assert.equal(calls.length, 1);
  for (const [n, pause] of [10, 20, 40, 80, 120, 120].entries()) {
    clock.advance(pause - 1);
    for (let i = 0; i < 6; i++) await silent();
    assert.equal(calls.length, n + 1, `not reopened before ${pause} min`);
    clock.advance(1);
    await silent();
    assert.equal(calls.length, n + 2, `reopened after ${pause} min`);
  }
});

test("a pause that ends still needs `threshold` silent reads", async () => {
  const { calls, clock, silent } = harness();
  for (let i = 0; i < 3; i++) await silent();
  clock.advance(10);
  await silent();
  await silent();
  assert.equal(calls.length, 1);
  await silent();
  assert.equal(calls.length, 2);
});

test("an answer after the reopen clears the pause, so the next stall reopens at once", async () => {
  const { calls, silent, answered } = harness();
  for (let i = 0; i < 3; i++) await silent();
  await answered();
  for (let i = 0; i < 3; i++) await silent();
  assert.deepEqual(calls, ["recycle HB1", "recycle HB1"]);
});

test("stations are tracked separately", async () => {
  const { calls, silent } = harness();
  await silent("HB1");
  await silent("HB2");
  await silent("HB1");
  await silent("HB2");
  assert.deepEqual(calls, []);
  await silent("HB1");
  assert.deepEqual(calls, ["recycle HB1"]);
});

test("a failing reopen is logged, not thrown, and tried again after the pause", async () => {
  let ms = 0;
  let tries = 0;
  const logs = [];
  const guard = createStationSilenceGuard({
    recycle: async () => {
      tries++;
      throw new Error("connect timeout");
    },
    log: (m) => logs.push(m),
    now: () => ms,
  });
  const silent = () => guard.noteRead("HB1", { answered: false, answeredBefore: true });
  for (let i = 0; i < 6; i++) await silent();
  assert.equal(tries, 1);
  assert.ok(logs.some((m) => m.includes("connect timeout")));
  ms = 10 * 60_000;
  await silent();
  assert.equal(tries, 2);
});

test("threshold 0 turns the guard off", async () => {
  const { calls, silent } = harness(0);
  for (let i = 0; i < 10; i++) await silent();
  assert.deepEqual(calls, []);
});

test("a read that names no station is not counted", async () => {
  const { guard, calls } = harness();
  for (let i = 0; i < 6; i++) await guard.noteRead(undefined, { answered: false, answeredBefore: true });
  assert.deepEqual(calls, []);
});
