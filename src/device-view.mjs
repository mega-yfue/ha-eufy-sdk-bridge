import { unobservableMembers } from "@mega-yfue/eufy-sdk";
import { onBatteryPower } from "./power.mjs";
import { cameraViews, cameraViewOutputs } from "./camera-views.mjs";
import { offersPersonHistory } from "./nvr-person-history.mjs";
import { restreamAudioForView } from "./restream-audio.mjs";
// The host-facing view of a device: identity + capabilities + live property values + a stream path for
// cameras. This is the shape the WS `devices.list` / `device.state` / `device.properties` commands and
// the go2rtc camera registration both read, so a camera is "a device describeDevice gave a `stream`",
// not `deviceClass === "camera"` (the SDK downgrades a camera behind a HomeBase to "other").

// "Heard locally within this window ⇒ reachable" thresholds, matched to the integration's staleness
// windows so the bridge's honest local signal and the host's offline rule agree. A station or a mains
// camera reports often (keepalives/params), so a short window is enough; a battery camera sleeps between
// detections, so it gets a long one before quiet reads as offline. Sensors/locks/lights are never
// stale-offlined (no window) — they report only on change and the host keeps the last value.
const STATION_ACTIVITY_WINDOW_MS = 30 * 60 * 1000;
const MAINS_CAMERA_ACTIVITY_WINDOW_MS = 30 * 60 * 1000;
const BATTERY_CAMERA_ACTIVITY_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * How recently the bridge must have heard from a device for local activity to count as reachable, per
 * device class, or `undefined` for a class that is never stale-offlined. `m` is the SDK's `describe()`
 * meta (`codec`, `model`, `capabilities`). Battery-vs-mains is decided exactly as the builder decides it.
 */
function activityWindowMs(eufy, m) {
  if (m.codec === "station") return STATION_ACTIVITY_WINDOW_MS;
  const isCamera = m.capabilities?.includes("camera") || m.capabilities?.includes("video");
  if (isCamera)
    return onBatteryPower(eufy, m.sn, m.model, m.capabilities)
      ? BATTERY_CAMERA_ACTIVITY_WINDOW_MS
      : MAINS_CAMERA_ACTIVITY_WINDOW_MS;
  return undefined;
}

/** The conversion a TRANSCODE_H264 camera gets: its scaled width (`null` keeps the camera's size) and bitrate cap. */
const transcodeSettings = (cfg) => ({
  width: cfg.transcodeWidth ?? null,
  maxrateKbps: cfg.transcodeMaxrateKbps ?? 1500,
});

export function createDeviceView(ctx) {
  const { eufy } = ctx;
  // Which members of a bound capability are settable but never reported; injectable so a test can state it.
  const unobservable = ctx.unobservableMembers ?? unobservableMembers;
  const { streaming } = ctx.state;

  /**
   * Build the host-facing summary of one device: identity + capabilities + a stream path for a camera.
   *
   * `name` is the owner's device name (falling back to the product name when unnamed), `model` is the
   * T-code, `modelName` is the product. A host shows `name` as the device name and `model`/`modelName`
   * as its model — no cross-referencing the device list.
   */
  async function describeDevice(sn) {
    const dev = await eufy.getDevice(sn);
    const m = dev.describe();
    const isCamera = m.capabilities.includes("camera") || m.capabilities.includes("video");
    const station = stationOf(dev, m.sn); // {} | { stationSn }
    // Read on every summary, not cached at boot: the audio primer's saved format appears
    // the first time live audio is heard, and the next devices.list / device.state is the
    // update a host already polls. False until both primers can answer DESCRIBE at once.
    const views = isCamera
      ? await Promise.all(
          cameraViews(dev.camera?.()).map(async (view) => ({
            ...cameraViewOutputs(m.sn, view, dev.camera?.()),
            lastScreen: `/last-screen/${m.sn}${view === 0 ? "" : `?view=${view}`}`,
            restreamAudio: await restreamAudioForView(ctx.cfg, ctx.eventImageDir, m.sn, view, m.model),
          })),
        )
      : undefined;
    const actions = availableActions(m);
    const primary = views?.find((view) => view.view === 0);
    return {
      sn: m.sn,
      name: m.name, // owner's device name (e.g. "Dining room"), from device_name
      model: m.model || m.modelName, // T-code (e.g. "T8410"); product name as fallback
      modelName: m.modelName, // product display name (e.g. "Indoor Cam Pan & Tilt")
      codec: m.codec,
      capabilities: m.capabilities,
      actions,
      state: propertyState(dev), // live property values ({ battery: 74, motion: false, … })
      ...decodedReadings(dev, m),
      ...liveness(m.sn, station.stationSn, activityWindowMs(eufy, m)), // availability facts a host turns into an online/offline verdict
      ...station, // the station it hangs off: its own serial when standalone
      stream: isCamera ? `/stream/${m.sn}` : undefined,
      // `device.personHistory` answers for this camera; left out where it does not
      personHistory: (isCamera && (await offersPersonHistory(ctx, m.sn, station.stationSn))) || undefined,
      lastScreen: isCamera ? `/last-screen/${m.sn}` : undefined, // also tells a host this bridge has screen.take
      // Same answer as view 0. A summary whose inventory omits the primary optic still
      // reports that optic: it is the feed the device-level `stream` names.
      restreamAudio: isCamera
        ? (primary?.restreamAudio ?? (await restreamAudioForView(ctx.cfg, ctx.eventImageDir, m.sn, 0, m.model)))
        : undefined,
      views,
      // Listed in TRANSCODE_H264: the restream converts this camera to H.264, and a host that reads the raw `/stream`
      // feed (H.265 on many cameras, which most desktop browsers cannot decode) can convert it the same way.
      transcodeH264: isCamera && ctx.cfg?.transcodeH264?.includes(m.sn) ? transcodeSettings(ctx.cfg) : undefined,
      streaming: isCamera ? streaming.has(m.sn) : undefined, // live P2P feed active right now?
      // "battery" | "wired", decided the way the SDK decides it (power.mjs): the `battery` capability alone
      // also marks mains-only models.
      power: isCamera ? (onBatteryPower(eufy, m.sn, m.model, m.capabilities) ? "battery" : "wired") : undefined,
      // canTalk and canCalibrate predate `actions` and are read off it; they stay for hosts that read them.
      canTalk: isCamera ? (actions.camera ?? []).includes("talkback") : undefined,
      // The SDK offers `ptz().calibrate` only where the product's app sends calibration as one 1700 frame; a host
      // turns it into a Calibrate button, sent as `device.action` `calibrate`.
      canCalibrate: m.capabilities.includes("ptz") ? (actions.ptz ?? []).includes("calibrate") : undefined,
      // A HomeBase, or a camera that is its own station: the SDK's reboot() restarts whatever owns the P2P
      // session, so a camera behind a HomeBase stays false (the same frame would restart its base).
      // Drives a Reboot button in HA.
      canReboot: m.codec === "station" || (m.codec === "camera" && station.stationSn === m.sn),
      // A dog camera's treat launcher offers `toss` only where the SDK confirmed it (a verified model on its own
      // station); `treat` alone also marks a sibling model that can only report its last toss.
      canToss: typeof dev.treat?.()?.toss === "function",
    };
  }

  /**
   * The station a device hangs off, as `{ stationSn }`: a HomeBase's serial for a camera or sensor attached
   * to it, the device's own serial for a standalone device or a station. Read from the SDK's device model,
   * else from its `deviceState`; omitted when neither names one. A host needs it to tell a HomeBase-attached
   * device, whose transport is its station's and whose `lastSeenMs` moves only when it reports an event,
   * from a standalone one.
   */
  function stationOf(dev, sn) {
    const stationSn = dev.stationSn ?? eufy.deviceState?.(sn)?.stationSn;
    return typeof stationSn === "string" && stationSn ? { stationSn } : {};
  }

  /**
   * Live property values as a flat `{ name: value }` map (reading schedules a background refresh), plus a
   * HomeBase 3's storage figures (station-storage.mjs).
   */
  function propertyState(dev) {
    const out = { ...ctx.stationStorageState?.(dev.sn) };
    for (const [name, pv] of Object.entries(dev.getProperties())) out[name] = pv.value;
    return out;
  }

  /**
   * The SDK's honest liveness FACTS for a device — never an online/offline verdict, which is a
   * per-device threshold the host owns (see the SDK's `DeviceState` doc). `availability` is the explicit
   * vendor observation when one has been seen (authoritative); `lastSeenMs` is when the device last
   * reported to the cloud. Both are omitted when the SDK has nothing — an older SDK, or a device that
   * has never emitted the signal — so a host that relies on `state.deviceStatus` is unaffected.
   *
   * `windowMs` is the device class's local-activity window (undefined ⇒ never stale-offlined): a device
   * heard from within it counts as `p2pReachable` even with no live session, because local activity is the
   * honest signal where the cloud `lastSeen` lies.
   */
  function liveness(sn, stationSn, windowMs) {
    const out = {};
    const lastSeenMs = eufy.deviceState?.(sn)?.lastSeenMs;
    if (typeof lastSeenMs === "number") out.lastSeenMs = lastSeenMs;
    const availability = eufy.deviceAvailability?.(sn)?.availability;
    if (availability === "available" || availability === "unavailable") out.availability = availability;
    // A connected P2P session proves a live transport right now — even while the device only sends
    // keepalives/events and no param frames (so `lastSeenMs` stays put). STANDALONE: the session is keyed
    // by the device's OWN serial. HOMEBASE-ATTACHED: the session is keyed by the STATION, and a connected
    // station IS the child's transport — the bridge streams and commands the child through it — so count
    // the station's live session as the child's reachability. Without this, an attached camera that only
    // ever reports events (never param frames) looks stale and falsely reads offline while its HomeBase is
    // up. If the station's session drops, `p2pReachable` is omitted and staleness decides, as before.
    const sessions = eufy.getP2pSessions?.();
    const reachable =
      sessions?.get(sn)?.isConnected === true ||
      (typeof stationSn === "string" && stationSn !== sn && sessions?.get(stationSn)?.isConnected === true);
    if (reachable) out.p2pReachable = true;
    // Even without a live P2P session, a device the bridge heard from within its class window is reachable
    // RIGHT NOW: an inbound event (detection, property change, command ack) is honest proof of life, unlike
    // the cloud `lastSeen`, which never moves for a device that reports only locally (HomeBase battery cams,
    // standalone RTC devices). `windowMs` is undefined for classes that are never stale-offlined, so this
    // gate only fires for stations and cameras; the session-based `p2pReachable` above still wins when set.
    const heard = ctx.heardMs?.(sn);
    if (typeof windowMs === "number" && typeof heard === "number" && Date.now() - heard < windowMs)
      out.p2pReachable = true;
    return out;
  }

  /**
   * The manifest's capabilities that have a read surface. A capability whose whole surface is inbound events
   * (`person_detection`, since eufy-sdk 0.4.0) carries no `accessor` and no reads, so it has nothing to decode
   * and is left out of both `decodedState` and `decodedProperties`.
   */
  function readSurfaces(manifest) {
    return (manifest.details ?? []).filter((cap) => typeof cap.accessor === "string" && cap.accessor);
  }

  /**
   * Each capability's callable actions on this device, by accessor, as the SDK's manifest lists them now: a
   * `device.action` name a host can offer a control for. The SDK installs an action only where the device has it,
   * and re-resolves that as the device reports, so the list follows the device: `ptz` lists `zoom` on a camera in
   * its single view and not in its split view. A setter of the capability's own read is left out (device.set
   * writes it), and so is a capability with no actions left.
   */
  function availableActions(manifest) {
    return Object.fromEntries(
      readSurfaces(manifest)
        .map((cap) => {
          // A setter of one of the capability's own reads is a property write, which device.set already covers.
          const reads = new Set((cap.reads ?? []).map((r) => r.accessor));
          const setter = (name) => /^set[A-Z]/.test(name) && reads.has(name[3].toLowerCase() + name.slice(4));
          const names = [...(cap.actions ?? []).map((a) => a.name), ...(cap.undescribedActions ?? [])];
          return [cap.accessor, names.filter((name) => !setter(name))];
        })
        .filter(([, names]) => names.length > 0),
    );
  }

  /** Read only the getters named by the SDK manifest; never invoke an action or setter. */
  function decodedReadings(dev, manifest = dev.describe()) {
    const errors = [];
    const decodedState = Object.fromEntries(
      readSurfaces(manifest).map((cap) => {
        const surface = dev[cap.accessor]?.();
        return [
          cap.accessor,
          Object.fromEntries(
            (cap.reads ?? []).map((read) => {
              let value;
              try {
                value = surface?.[read.accessor];
                if (
                  value != null &&
                  typeof value !== "string" &&
                  typeof value !== "boolean" &&
                  !(typeof value === "number" && Number.isFinite(value))
                ) {
                  errors.push({ capability: cap.accessor, accessor: read.accessor, error: "non_scalar" });
                  value = undefined;
                }
              } catch {
                // Keep raw state available if an optional decoder fails. Never expose exception data.
                errors.push({ capability: cap.accessor, accessor: read.accessor, error: "read_failed" });
              }
              return [read.accessor, value ?? null];
            }),
          ),
        ];
      }),
    );
    return { decodedState, ...(errors.length ? { decodedErrors: errors } : {}) };
  }

  /** Keep the SDK's read metadata and capability namespaces, without re-deriving a second schema. */
  function decodedProperties(dev, manifest = dev.describe()) {
    return {
      bound: manifest.bound,
      details: readSurfaces(manifest).map(({ capability, accessor, reads }) => ({
        capability,
        accessor,
        reads,
      })),
    };
  }

  /**
   * The device's property manifest — the host-relevant half of each PropertySpec, so a frontend can
   * build the right entity (enumValues → select or labelled sensor, writable bool → switch, number →
   * number, else sensor) without knowing eufy wire ids. Wire-only fields (paramType, decode, aliases)
   * are omitted.
   *
   * `type` is the raw wire type, kept as the SDK states it so a host can coerce a value it writes.
   * `kind` is the presentation: every spec with a non-empty `enumValues` is a fixed choice and carries
   * `kind: "enum"`, whatever its `type` (the SDK states some enums as type "number" or kind "scalar").
   * A `bitfield` keeps its kind: its values name bits, not one choice.
   */
  function propertySpecs(dev) {
    const reported = (dev.properties ?? []).map((p) => ({
      name: p.name,
      type: p.type, // raw wire type: "bool" | "number" | "string" | "enum"
      unit: p.unit, // "%", "°C", "dBm", …
      kind: p.kind, // percent | celsius | dbm | seconds | …
      writable: p.writable, // a setter exists (device.set accepts it)
      // whether the device has reported it (eufy-sdk 0.5+); false lets a host keep a never-reported
      // read-only value out of view. Undefined on an older SDK, which a host treats as "unknown".
      reported: p.reported,
      enumValues: p.enumValues, // { raw: label } for enums
      description: p.description,
    }));
    // Write-only settings a device ACCEPTS but never reports back (a HomeBase's alarm volume). They are
    // not in `dev.properties` — that manifest is what the device reports — so a host would otherwise never
    // learn the control exists. The SDK states them in two halves: `unobservableMembers(dev.<cap>())` names
    // the members that are settable but never reported, and `dev.describe()` carries each one's setter as
    // an action whose first argument gives the kind and bounds. Joined here into one spec, marked
    // `writeOnly` so a frontend shows an optimistic control (the device won't confirm the value) and drives
    // it through the same `device.set` path.
    // A device can declare a write-only setting whose name a reported property already carries (a
    // doorbell reports `ringtoneVolume` AND accepts a write-only one). The reported spec wins — it has a
    // live value — so a write-only is added only when the name is new, or a host builds two entities
    // with the same unique id. The setter is found by naming convention (`alarmVolume` → `setAlarmVolume`):
    // a member whose setter is named otherwise is skipped, not guessed, so a mismatch silently omits it.
    const reportedNames = new Set(reported.map((p) => p.name));
    const writeOnly = [];
    for (const cap of dev.describe?.().details ?? []) {
      const surface = typeof dev[cap.accessor] === "function" ? dev[cap.accessor]() : undefined;
      if (!surface) continue;
      for (const name of unobservable(surface)) {
        if (reportedNames.has(name) || writeOnly.some((w) => w.name === name)) continue;
        const setter = cap.actions.find((a) => a.name === `set${name[0].toUpperCase()}${name.slice(1)}`);
        const arg = setter?.args?.[0];
        if (!arg) continue; // settable in name only: no described argument, nothing a host can build
        writeOnly.push({
          name,
          type: arg.values ? "enum" : arg.kind === "bool" ? "bool" : arg.kind === "text" ? "string" : "number",
          unit: arg.kind === "percent" ? "%" : undefined,
          kind: arg.kind,
          writable: true,
          writeOnly: true,
          min: arg.min,
          max: arg.max,
          enumValues: arg.values
            ? Object.fromEntries(arg.values.map((v) => [v, arg.labels?.[v] ?? String(v)]))
            : undefined,
          description: setter.description,
        });
      }
    }
    // A HomeBase 3's storage figures, read by the bridge (station-storage.mjs).
    const storage = ctx.stationStorageSpecs?.(dev.sn, dev.describe?.().model) ?? [];
    return [...reported, ...writeOnly, ...storage].map(enumKind);
  }

  /** A spec with a non-empty `enumValues` as `kind: "enum"`, unless it is a bitfield; every other field kept. */
  function enumKind(spec) {
    const fixedChoice = spec.enumValues && Object.keys(spec.enumValues).length > 0 && spec.kind !== "bitfield";
    return fixedChoice && spec.kind !== "enum" ? { ...spec, kind: "enum" } : spec;
  }

  /** The summary's liveness facts for one SDK Device, read from state already held (no device traffic). */
  function livenessOf(dev) {
    const m = dev.describe();
    return liveness(m.sn, stationOf(dev, m.sn).stationSn, activityWindowMs(eufy, m));
  }

  async function deviceList() {
    const devices = await eufy.getDevices();
    ctx.noteStorageStations?.(devices); // which stations station-storage.mjs reads
    ctx.trackAvailability?.(devices); // which devices availability.mjs watches for reachability flips
    return Promise.all(
      devices.map((d) => describeDevice(d.sn).catch((e) => ({ sn: d.sn, error: String(e?.message ?? e) }))),
    );
  }

  return { describeDevice, propertyState, propertySpecs, decodedProperties, deviceList, livenessOf };
}
