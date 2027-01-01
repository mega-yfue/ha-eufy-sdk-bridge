// A lock's lock/unlock goes out over MQTT and the SDK resolves it once sent; whether the lock answered is reported
// separately, as a `commandAck` with `acked: false` when no reply came within the SDK's wait. The bridge watches for
// that during the action, so an unanswered lock command fails instead of reading as done.

/** The command kinds whose `acked: false` means the device never answered the action itself. */
const ACTUATIONS = new Set(["ff09-actuate"]);

/**
 * Collect the unanswered-actuation acks the SDK reports for `sn` until `stop()`, which returns the first one, or
 * `undefined` when every actuation was answered or none was sent.
 */
export function watchUnansweredActuation(eufy, sn) {
  let unanswered;
  const onAck = (info) => {
    if (info?.sn === sn && ACTUATIONS.has(info?.kind) && info?.acked === false) unanswered ??= info;
  };
  eufy?.on?.("commandAck", onAck);
  return {
    stop() {
      eufy?.off?.("commandAck", onAck);
      return unanswered;
    },
  };
}
