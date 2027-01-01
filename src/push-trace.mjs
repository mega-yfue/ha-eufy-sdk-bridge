// A debug trace of every push the SDK normalised, whether or not a capability turned it into an event. It
// names the push's fields, never their values: a push the SDK can't map (it decodes to no event and the
// bridge never hears of it) can then be described from a user's log without anyone sharing its contents.

/**
 * One line describing a normalised push: its event type and name, its device, and the sorted names of the
 * fields on its deepest payload level. Values are left out, since they can carry names, ids and URLs, with
 * two exceptions: whether `pic_url` is empty or present (never the URL), and `notification_style` when it is
 * a number, which says whether the station sends a thumbnail with its pushes.
 */
export function pushFieldSummary(ev) {
  const payload = ev?.payload ?? {};
  const fields = Object.keys(payload).sort();
  let extra = "";
  if ("pic_url" in payload) extra += ` pic_url=${payload.pic_url ? "present" : "empty"}`;
  if ("notification_style" in payload) {
    const style = payload.notification_style;
    extra += ` notification_style=${/^\d{1,4}$/.test(String(style)) ? style : "?"}`;
  }
  return (
    `push raw: eventType=${ev?.eventType ?? "?"}${ev?.eventName ? ` (${ev.eventName})` : ""}` +
    ` sn=${ev?.deviceSn ?? "?"} fields=[${fields.join(",")}]${extra}`
  );
}

/**
 * One line describing a push message the SDK could not map to any event, so it never became a `push`: its FCM
 * category, the envelope's `type` when it is a short number, and the field names of the envelope and of its parsed
 * `payload`. Values are left out, as in {@link pushFieldSummary}.
 */
export function undecodedPushSummary(raw) {
  const envelope = raw?.payload ?? {};
  const inner = envelope.payload && typeof envelope.payload === "object" ? envelope.payload : {};
  const type = /^\d{1,6}$/.test(String(envelope.type ?? "")) ? ` type=${envelope.type}` : "";
  return (
    `push undecoded: category=${raw?.category ?? "?"}${type}` +
    ` fields=[${Object.keys(envelope).sort().join(",")}] payload=[${Object.keys(inner).sort().join(",")}]`
  );
}

/**
 * Trace the push messages that reach the bridge but decode to no event. The SDK emits `pushRaw` for every message
 * and, in the same call, `push` for one it could map; a raw message with no `push` before the microtask queue runs
 * was not mapped.
 */
export function createUndecodedPushTrace(log) {
  let pending;
  return {
    onRaw(raw) {
      pending = raw;
      queueMicrotask(() => {
        if (pending !== raw) return;
        pending = undefined;
        log(undecodedPushSummary(raw));
      });
    },
    onPush() {
      pending = undefined;
    },
  };
}

/**
 * The structure of a value with every leaf masked: a string becomes `"<str N>"` (its length), a number `<num>`, a
 * boolean `<bool>`, null `null`; objects keep their key names, arrays their order. A string holding JSON is parsed
 * first and marked `json:`. Deep or long values are cut. Names, ids and URLs never appear.
 */
export function maskedShape(value, depth = 0) {
  if (depth > 4) return "…";
  if (value === null || value === undefined) return String(value);
  if (typeof value === "number") return "<num>";
  if (typeof value === "boolean") return "<bool>";
  if (typeof value === "string") {
    const t = value.trim();
    if (/^[[{]/.test(t)) {
      try {
        return `json:${maskedShape(JSON.parse(t), depth + 1)}`;
      } catch {
        /* not JSON: masked as a string below */
      }
    }
    return `"<str ${value.length}>"`;
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 8).map((v) => maskedShape(v, depth + 1));
    return `[${items.join(",")}${value.length > 8 ? `,…+${value.length - 8}` : ""}]`;
  }
  if (typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .slice(0, 24)
      .map((k) => `"${k}":${maskedShape(value[k], depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return `<${typeof value}>`;
}

/**
 * A second line for a push that carries `objects` (the people a recognition push names): that field's masked
 * structure, so its layout can be read from a log without anyone sharing who was recognised. `undefined` when the
 * push has no `objects`.
 */
export function pushObjectsShape(ev) {
  const payload = ev?.payload ?? {};
  if (!("objects" in payload)) return undefined;
  return `push objects shape: eventType=${ev?.eventType ?? "?"} sn=${ev?.deviceSn ?? "?"} objects=${maskedShape(payload.objects)}`;
}

/** Count one push data message (the SDK's `pushRaw`, decoded or not) on the bridge's flags, with its time. */
export function notePushMessage(flags, now = Date.now()) {
  flags.pushMessages = (flags.pushMessages ?? 0) + 1;
  flags.lastPushAt = now;
}
