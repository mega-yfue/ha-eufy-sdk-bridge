// The debug push trace names a push's fields so an unmapped push can be described from a log, and never
// prints the values, which can carry names, ids and URLs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createUndecodedPushTrace,
  maskedShape,
  pushFieldSummary,
  pushObjectsShape,
  undecodedPushSummary,
} from "../src/push-trace.mjs";

test("a push is summarised by its type, device and sorted field names", () => {
  const line = pushFieldSummary({
    eventType: 1,
    deviceSn: "T8113P0000000000",
    payload: { a: 1, s: "T8010P0000000000", i: "fetch-0001", f: "Synthetic Person" },
  });
  assert.equal(line, "push raw: eventType=1 sn=T8113P0000000000 fields=[a,f,i,s]");
});

test("the values are never printed", () => {
  const line = pushFieldSummary({
    eventType: 3102,
    eventName: "face",
    payload: { f: "Synthetic Person", pic_url: "https://example.invalid/x.jpg" },
  });
  assert.equal(line, "push raw: eventType=3102 (face) sn=? fields=[f,pic_url] pic_url=present");
  assert.ok(!line.includes("Synthetic Person") && !line.includes("example.invalid"));
});

test("a push without a payload still gives a line", () => {
  assert.equal(pushFieldSummary({}), "push raw: eventType=? sn=? fields=[]");
});

test("an empty pic_url and the notification style are named", () => {
  assert.equal(
    pushFieldSummary({ eventType: 3101, payload: { pic_url: "", notification_style: 1 } }),
    "push raw: eventType=3101 sn=? fields=[notification_style,pic_url] pic_url=empty notification_style=1",
  );
});

test("a notification style that is not a number is not printed", () => {
  const line = pushFieldSummary({ eventType: 3101, payload: { notification_style: "Synthetic Person" } });
  assert.equal(line, "push raw: eventType=3101 sn=? fields=[notification_style] notification_style=?");
});

const raw = (type, inner) => ({
  category: "com.oceanwing.battery.cam",
  payload: { type, payload: inner, device_sn: "T8214P0000000000" },
});

test("an undecoded push is summarised by category, type and field names, never values", () => {
  const line = undecodedPushSummary(raw(3303, { name: "Synthetic Person", url: "https://example.invalid/x" }));
  assert.equal(
    line,
    "push undecoded: category=com.oceanwing.battery.cam type=3303 fields=[device_sn,payload,type] payload=[name,url]",
  );
  assert.ok(!line.includes("Synthetic") && !line.includes("example.invalid"));
});

test("a non-numeric envelope type is not printed", () => {
  assert.ok(!undecodedPushSummary(raw("Synthetic Person", {})).includes("Synthetic"));
});

/** The SDK's order: `pushRaw` for every message, then `push` in the same call when it maps one. */
function sdk() {
  const eufy = new EventEmitter();
  const lines = [];
  const trace = createUndecodedPushTrace((l) => lines.push(l));
  eufy.on("pushRaw", (r) => trace.onRaw(r));
  eufy.on("push", () => trace.onPush());
  const deliver = (r, decoded) => {
    eufy.emit("pushRaw", r);
    if (decoded) eufy.emit("push", { eventType: 3102 });
  };
  return { deliver, lines };
}

test("only a message that decodes to no push is traced", async () => {
  const { deliver, lines } = sdk();
  deliver(raw(3102, {}), true);
  deliver(raw(3303, { name: "x" }), false);
  await new Promise((r) => setImmediate(r));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /type=3303/);
});

test("a value's shape keeps keys, types and string lengths, never the text", () => {
  const shape = maskedShape([
    { name: "Synthetic Person", type: 1, id: "abc123" },
    { name: "Human", type: 0 },
  ]);
  assert.equal(shape, '[{"id":"<str 6>","name":"<str 16>","type":<num>},{"name":"<str 5>","type":<num>}]');
  assert.ok(!shape.includes("Synthetic") && !shape.includes("Human") && !shape.includes("abc123"));
});

test("a string holding JSON is parsed and marked, a plain string is masked", () => {
  assert.equal(maskedShape('[{"nick_name":"Synthetic"}]'), 'json:[{"nick_name":"<str 9>"}]');
  assert.equal(maskedShape("Synthetic Person, Human, Human"), '"<str 30>"');
});

test("long and deep values are cut", () => {
  assert.match(maskedShape(Array.from({ length: 12 }, () => 1)), /,…\+4\]$/);
  assert.equal(maskedShape({ a: { b: { c: { d: { e: { f: 1 } } } } } }), '{"a":{"b":{"c":{"d":{"e":…}}}}}');
});

test("a push with objects gets a shape line; one without gets none", () => {
  const line = pushObjectsShape({
    eventType: 3303,
    deviceSn: "T8214P0000000000",
    payload: { objects: [{ name: "Synthetic" }] },
  });
  assert.equal(line, 'push objects shape: eventType=3303 sn=T8214P0000000000 objects=[{"name":"<str 9>"}]');
  assert.equal(pushObjectsShape({ eventType: 3102, payload: { name: "x" } }), undefined);
});
