import { createHash } from "node:crypto";
import { FileSessionStore } from "@mega-yfue/eufy-sdk";
import { connect } from "mqtt";
import protobuf from "protobufjs";

// Fields used from DeviceSmartLockMessage in bropat/eufy-security-client (MIT, Patrick Broetto).
// Other fields, including user names and IDs, are skipped by the decoder.
const message = protobuf.Root.fromJSON({
  nested: {
    Message: { fields: { data: { type: "Notification", id: 3 } } },
    Notification: { fields: { data: { type: "Action", id: 3 }, uuid: { type: "string", id: 2 } } },
    Action: {
      fields: {
        deviceSn: { type: "string", id: 2 },
        eventType: { type: "uint32", id: 3 },
        eventTime: { type: "uint64", id: 4 },
      },
    },
  },
}).lookupType("Message");

const methods = new Map([
  [257, ["manual", false]],
  [258, ["automatic", false]],
  [259, ["passcode", false]],
  [260, ["fingerprint", false]],
  [261, ["app", false]],
  [262, ["manual", true]],
  [263, ["keypad", true]],
  [264, ["app", true]],
  [265, ["automatic", true]],
  [266, ["passcode", true]],
  [267, ["fingerprint", true]],
  [268, ["temporary_passcode", true]],
  [269, ["temporary_passcode", false]],
]);

function lockActivity(deviceSn, eventType, eventTime) {
  const type = Number(eventType);
  const method = methods.get(type);
  if (!deviceSn || !method) return null;
  const time = Number(eventTime);
  // Eufy has used both epoch seconds and milliseconds. A missing or invalid clock is omitted.
  const timestamp = time < 1e12 ? time * 1000 : time;
  return {
    event: "lockActivity",
    deviceSn,
    eventType: type,
    method: method[0],
    locked: method[1],
    source: "mqtt",
    ...(Number.isSafeInteger(timestamp) && timestamp >= 1e12 && timestamp <= 8.64e15
      ? { occurredAt: new Date(timestamp).toISOString() }
      : {}),
  };
}

export function decodeLockNotification(payload, expectedSn) {
  const report = message.decode(payload).data;
  const action = report?.data;
  if (!action || action.deviceSn !== expectedSn) return null;
  const activity = lockActivity(action.deviceSn, action.eventType, action.eventTime);
  return activity && { activity, id: report.uuid || undefined };
}

export function createLockActivity(
  ctx,
  { connectMqtt = connect, loadSession = () => new FileSessionStore(ctx.cfg.session).load() } = {},
) {
  const { cfg, eufy } = ctx;
  const seenIds = new Set();
  let client;

  function publish(activity, id) {
    const key = id && JSON.stringify([activity.deviceSn, id]);
    if (key && seenIds.has(key)) return;
    if (key) {
      seenIds.add(key);
      if (seenIds.size > 256) seenIds.delete(seenIds.values().next().value);
    }
    ctx.noteActivity?.(activity.deviceSn);
    ctx.broadcast(activity);
  }

  function startLockActivity(devices) {
    if (client) return;
    const topics = new Map(
      devices
        .filter((d) => d.model === "T8506" && d.capabilities.includes("lock"))
        .map((d) => [`/phone/smart_lock/${d.sn}/push_message`, d.sn]),
    );
    if (!topics.size) return;
    const session = loadSession();
    if (!session?.accountUserId || !session.openudid) {
      console.warn("[bridge] C220 activity subscription needs a stored Eufy account identity");
      return;
    }
    const { accountUserId, openudid } = session;
    const id = createHash("sha256").update(`eufy-lock-activity:${openudid}`).digest("hex").slice(0, 16);
    const region = eufy.api.regionShard ?? "";
    const broker = region.startsWith("eu") ? "security-mqtt-eu.eufylife.com" : "security-mqtt.eufylife.com";
    client = connectMqtt({
      protocol: "mqtts",
      hostname: broker,
      port: 8789,
      username: `eufy_${accountUserId}`,
      password: cfg.email,
      clientId: `android_EufySecurity_${accountUserId}_${id}`,
      rejectUnauthorized: true,
      clean: true,
      keepalive: 60,
      reconnectPeriod: 30_000,
      connectTimeout: 10_000,
      resubscribe: false,
    });
    client.on("error", () => console.warn("[bridge] C220 activity MQTT connection failed"));
    client.on("connect", () => {
      client.subscribe([...topics.keys()], { qos: 1 }, (error, grants) => {
        const count = grants?.filter(({ qos }) => qos < 128).length ?? 0;
        if (!error && count) console.log(`[bridge] C220 activity subscribed for ${count} lock(s)`);
        if (error || count < topics.size) console.warn("[bridge] C220 activity subscription refused");
      });
    });
    client.on("message", (topic, payload, packet) => {
      if (!topics.has(topic) || packet.retain || payload.length > 8192) return;
      try {
        const record = decodeLockNotification(payload, topics.get(topic));
        if (record) publish(record.activity, record.id);
      } catch {
        console.warn("[bridge] ignored an unreadable C220 activity notification");
      }
    });
  }

  return {
    startLockActivity,
    stopLockActivity: () => client?.endAsync(true),
  };
}
