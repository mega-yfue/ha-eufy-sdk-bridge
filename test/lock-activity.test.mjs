import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import protobuf from "protobufjs";
import { decodeLockNotification, createLockActivity } from "../src/lock-activity.mjs";

const serial = "T8506-SAMPLE";
const seconds = 1795186260;

function record(actionType, id = "example-notification") {
  const body = new protobuf.Writer()
    .uint32(18)
    .string(serial)
    .uint32(24)
    .uint32(actionType)
    .uint32(32)
    .uint64(seconds)
    .finish();
  const notify = new protobuf.Writer().uint32(18).string(id).uint32(26).bytes(body).finish();
  return new protobuf.Writer().uint32(26).bytes(notify).finish();
}

test("decodes manual C220 actions and excludes status-only or mismatched device reports", () => {
  assert.deepEqual(decodeLockNotification(record(257), serial), {
    id: "example-notification",
    activity: {
      event: "lockActivity",
      deviceSn: serial,
      eventType: 257,
      method: "manual",
      locked: false,
      source: "mqtt",
      occurredAt: new Date(seconds * 1000).toISOString(),
    },
  });
  assert.equal(decodeLockNotification(record(262), serial).activity.locked, true);
  assert.equal(decodeLockNotification(record(769), serial), null);
  assert.equal(decodeLockNotification(record(257), "another"), null);
});

test("subscribes only to paired C220 notifications and preserves separate actions", async () => {
  const received = [];
  const client = new EventEmitter();
  const topic = `/phone/smart_lock/${serial}/push_message`;
  let subscriptions = 0;
  let disconnected = false;
  client.subscribe = (topics, options, done) => {
    assert.deepEqual(topics, [topic]);
    assert.deepEqual(options, { qos: 1 });
    subscriptions++;
    done(null, [{ qos: 1 }]);
  };
  client.endAsync = async () => {
    disconnected = true;
  };
  const bridge = createLockActivity(
    {
      eufy: { api: { regionShard: "eu" } },
      cfg: { email: "mock@example.invalid" },
      broadcast: (event) => received.push(event),
    },
    {
      connectMqtt: (options) => {
        assert.equal(options.rejectUnauthorized, true);
        return client;
      },
      loadSession: () => ({ accountUserId: "mock-account", openudid: "mock-id" }),
    },
  );
  bridge.startLockActivity([
    { model: "T8506", sn: serial, capabilities: ["lock"] },
    { model: "T8531", sn: "T8531-SAMPLE", capabilities: ["lock"] },
  ]);
  client.emit("connect");
  client.emit("connect");
  assert.equal(subscriptions, 2);
  client.emit("message", topic, record(257), { retain: true });
  client.emit("message", "/unrelated", record(257), {});
  assert.equal(received.length, 0);
  client.emit("message", topic, record(257), {});
  client.emit("message", topic, record(257), {});
  client.emit("message", topic, record(257, "another-action-at-the-same-time"), {});
  assert.deepEqual(
    received.map(({ eventType }) => eventType),
    [257, 257],
  );
  await bridge.stopLockActivity();
  assert.equal(disconnected, true);
});
