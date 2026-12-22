// The siren's `trigger`/`stop` across the SDK's two forms, so a host speaks one form on both.
//
// eufy-sdk 0.6.0: `trigger(seconds)` sounds the alarm for a positive whole number of seconds; `stop()`.
// eufy-sdk 0.7.0: `trigger(types)` sounds the live view's alarm types the device lists (0 sound, 1 light,
// 2 sound and light, 3 HomeBase sound) and the device stops itself after the bundle's `time_out` (30 s);
// `stop(types)` needs the types the trigger sounded. A standalone (sensor-codec) siren has no `trigger` on
// either and its `stop()` takes no types.
//
// The bridge's `device.action` keeps the 0.6.0 form: a bare number is seconds. Where the SDK's manifest
// describes `trigger` as taking alarm types, the number becomes the device's sound type, and a duration
// shorter than the device's own time-out is ended by a `stop` after that many seconds. An array is the
// 0.7.0 form and is passed through as types.

/** The live-view alarm's own duration on SDK 0.7.0: the bundle frame's `time_out`. */
export const LIVE_ALARM_SECS = 30;

/**
 * The alarm types the SDK's siren `trigger` takes on this device, from its manifest (`dev.describe()`);
 * `undefined` where `trigger` takes seconds (SDK 0.6.0) or is not described.
 */
export function sirenAlarmTypes(manifest) {
  const cap = manifest?.details?.find((c) => c?.capability === "siren");
  const arg = cap?.actions?.find((a) => a?.name === "trigger")?.args?.[0];
  if (!arg || arg.kind === "seconds" || !Array.isArray(arg.values)) return undefined;
  return arg.values.map(Number);
}

/**
 * The one alarm type that sounds the device's siren, from the types it lists: a HomeBase (station codec)
 * its HomeBase sound (3), which is the only type the SDK sends for a station that lists it; any other
 * device sound only (0), else sound and light (2), else the HomeBase sound (3). `undefined` where it lists
 * none of them (light only).
 */
export function soundType(listed, codec) {
  if (codec === "station" && listed.includes(3)) return 3;
  return [0, 2, 3].find((t) => listed.includes(t));
}

/**
 * The siren `trigger`/`stop` dispatcher for `device.action`. `schedule`/`cancel` are the timer functions
 * (injectable for tests); `log` receives a failed timed stop, which has no caller to answer.
 */
export function createSirenActions({ schedule = setTimeout, cancel = clearTimeout, log = console } = {}) {
  const timedStops = new Map(); // sn → pending timer that ends a short alarm

  function clearTimedStop(sn) {
    const timer = timedStops.get(sn);
    if (timer === undefined) return;
    cancel(timer);
    timedStops.delete(sn);
  }

  /**
   * Call `action` on the `siren` surface of device `sn` with `args`, in the form its SDK takes. `manifest` is
   * the device's `describe()`. Actions other than `trigger`/`stop`, and every call on an SDK whose `trigger`
   * takes seconds, are passed through unchanged.
   */
  async function invoke(sn, siren, manifest, action, args) {
    const listed = sirenAlarmTypes(manifest);
    if (!listed || (action !== "trigger" && action !== "stop")) return siren[action](...args);
    const type = soundType(listed, manifest?.codec);
    if (action === "stop") {
      clearTimedStop(sn);
      return siren.stop(...(args.length || type === undefined ? args : [[type]]));
    }
    if (typeof args[0] !== "number") {
      clearTimedStop(sn);
      return siren.trigger(...args);
    }
    const seconds = args[0];
    if (!Number.isSafeInteger(seconds) || seconds <= 0)
      throw new Error(`trigger duration ${String(seconds)} is not a positive safe whole-number duration in seconds`);
    if (type === undefined) throw new Error(`siren: ${sn} lists no sound alarm type (${listed.join("/")})`);
    clearTimedStop(sn);
    const result = await siren.trigger([type]);
    if (seconds < LIVE_ALARM_SECS) {
      const timer = schedule(() => {
        timedStops.delete(sn);
        Promise.resolve()
          .then(() => siren.stop([type]))
          .catch((e) => log.error(`[bridge] siren ${sn}: stop after ${seconds} s failed: ${e?.message ?? e}`));
      }, seconds * 1000);
      timer?.unref?.();
      timedStops.set(sn, timer);
    }
    return result;
  }

  return { invoke };
}
