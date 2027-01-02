# ha-eufy-sdk-bridge — WebSocket protocol

The bridge exposes control, state, auth and events over one WebSocket, and video/snapshots over sibling
HTTP endpoints. This is the reference for what a frontend (the HACS integration, a web UI, anything)
sends and receives.

- **Endpoint:** `ws://<host>:3000/ws`
- **Schema version:** `1` (sent in `hello`/`ready`; bumped on any breaking change so an old client fails loudly)
- **Encoding:** JSON text frames.

## Message shapes

**Request** (client → bridge): a `cmd` plus a caller-chosen `id` used to match the reply.

```json
{ "id": 1, "cmd": "<command>", "...": "command args" }
```

**Response** (bridge → client): echoes `id`, with `ok`.

```json
{ "id": 1, "ok": true,  "...": "result fields" }
{ "id": 1, "ok": false, "error": "reason" }
```

**Event** (bridge → client, unsolicited): no `id`, carries an `event` name.

```json
{ "event": "<name>", "...": "payload" }
```

---

## Commands

### `auth.status`

Ask what the login needs right now.

```jsonc
// →
{ "id": 1, "cmd": "auth.status" }
// ←
{ "id": 1, "ok": true, "auth": { "state": "ok" }, "bridgeId": "3f2a…" }
```

`bridgeId` is this bridge install's stable id (a UUID kept in the data dir beside the session file). It is
the same whatever address the bridge is reached at, so a host can tell the same bridge added twice (e.g.
discovered at `172.30.32.1` and added by LAN IP) from two bridges. `hello` and `/healthz` carry it too.

`auth` is one of:

| state             | extra fields                                        | meaning                                                                                                                                                                                                                                                 |
| ----------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`              | —                                                   | logged in; device commands work                                                                                                                                                                                                                         |
| `require_2fa`     | `method`                                            | a 2FA code was sent; submit it                                                                                                                                                                                                                          |
| `require_captcha` | `image` (`data:image/png;base64,…`), `retry` (bool) | solve the captcha image                                                                                                                                                                                                                                 |
| `pending`         | —                                                   | no challenge yet / retrying                                                                                                                                                                                                                             |
| `reauth`          | —                                                   | the cloud session was kicked/expired **after** startup (another login on the account, or a token timeout); the bridge is re-logging in automatically. It becomes `ok` on success, or `require_2fa` if a fresh code is needed — drive `auth.submit` then |

The bridge pushes an unsolicited `auth` event (same fields as `auth.status`'s `auth` object) whenever this
state changes, so a frontend re-renders the challenge without polling. A single active session per account
means a login elsewhere (e.g. opening the phone app) bumps the bridge into `reauth`; it recovers on its own
unless the account then demands a 2FA code.

Opening a live view can also be what finds the saved session expired. If eufy then wants a code or captcha, the
state goes straight from `ok` to `require_2fa` / `require_captcha`, and `/stream` and `/audio` answer 503 for a
camera whose stream client has yet to log in, until the step is answered.

### `auth.submit`

Submit a 2FA code **or** a captcha answer. The pending id/token is held inside the bridge.

```jsonc
// 2FA:
{ "id": 2, "cmd": "auth.submit", "code": "123456" }
// captcha:
{ "id": 2, "cmd": "auth.submit", "captcha": "AB3D" }
// ←  (the new auth state after the attempt)
{ "id": 2, "ok": true, "auth": { "state": "ok" } }
// missing both →
{ "id": 2, "ok": false, "error": "auth.submit needs { code } (2FA) or { captcha } (captcha answer)" }
```

### `auth.retrigger`

Request a fresh challenge (new captcha image / new 2FA code).

```jsonc
// →
{ "id": 3, "cmd": "auth.retrigger" }
// ←
{ "id": 3, "ok": true, "auth": { "state": "require_captcha", "image": "data:image/png;base64,…", "retry": false } }
```

### `devices.list`

Every device the account exposes. _(Requires `auth.state == "ok"`.)_

```jsonc
// →
{ "id": 4, "cmd": "devices.list" }
// ←
{
  "id": 4, "ok": true,
  "devices": [
    {
      "sn": "EXAMPLE-CAM-0001",
      "name": "Living Room Camera",
      "model": "T8410",
      "modelName": "Indoor Cam Pan & Tilt",
      "codec": "camera",
      "capabilities": ["video","snapshot","motion","camera","rtsp","battery","light","ptz","audio","info"],
      "state": { "battery": 74, "motion": false, "light": true, "statusLed": true },
      "stream": "/stream/EXAMPLE-CAM-0001",
      "power": "wired"
    },
    { "sn": "EXAMPLE-SENSOR-0002", "name": "Entry Sensor", "model": "T8900",
      "modelName": "Entry Sensor", "codec": "sensor",
      "capabilities": ["contact","battery","info"],
      "state": { "contact": true, "battery": 88 } }
  ]
}
```

- `name` is the owner's device name (from `device_name`); it falls back to `modelName` when the device is unnamed.
- `model` is the T-code (e.g. `T8410`); `modelName` is the product display name (e.g. `Indoor Cam Pan & Tilt`).
- `state` is a flat `{ property: value }` map of the device's **current** values; reading it schedules a background refresh, and semantic events (below) push changes between reads.
- `stream` is present only on devices with live video (cameras/doorbells).
- `lastScreen` is present on the same devices, on a bridge that serves `GET /last-screen/<sn>` and `screen.take`.
  A host gates its "last screen" controls on it.
- `restreamAudio` (cameras and doorbells, and each advertised view) is `true` only when that optic's
  go2rtc RTSP restream carries the camera's live audio and will answer RTSP `DESCRIBE` immediately.
  It is `false` otherwise. Devices with no live video omit it. A host that reads a battery camera's
  raw `/stream` feed, to avoid a late `DESCRIBE`, can use the restream instead when this is `true`.
- `transcodeH264` (cameras/doorbells listed in `TRANSCODE_H264` only) is `{ width, maxrateKbps }`: the restream
  converts the camera to H.264 at that width (`null` keeps the camera's size) and bitrate cap. The raw `/stream` feed
  stays the camera's own codec; a host that reads it for live view can apply the same conversion, for players that
  cannot decode H.265.
- `streaming` (cameras/doorbells only) is `true` while a live P2P feed is actually open right now — the
  same signal the `streamState` event carries, so a frontend can seed a "Streaming" sensor from the list.
- `power` (cameras/doorbells only) is `"battery"` or `"wired"`, decided the way the SDK decides it for its own
  live-media budget. The `battery` capability alone is not the answer: mains-only models (the T8410 above) still
  carry it.
- `canTalk` and `canCalibrate` predate `actions` and say the same as `camera` listing `talkback` and `ptz` listing
  `calibrate`; they stay for hosts that read them.
- `canTalk` (cameras/doorbells only) is `true` when the SDK exposes `camera().talkback` for the device, meaning `POST /talkback/<sn>` and the go2rtc `#backchannel=1` source are available.
- `actions` maps each capability's accessor to the actions it offers on this device right now, as the SDK's
  manifest lists them, e.g. `{ "ptz": ["left", "right", "calibrate", "zoom", …], "camera": ["talkback", …] }`. Each
  name is a `device.action` the device accepts. The SDK lists an action only where the device has it and re-resolves
  that as the device reports, so a host should offer a control where its action is listed rather than by model or
  by a dedicated flag. `ptz` lists `zoom` on a camera in single view and drops it in split view, as the app does.
- `canCalibrate` (pan/tilt cameras only) is `true` when the SDK exposes `ptz().calibrate` for the device, meaning
  `device.action` `calibrate` recalibrates its pan and tilt motors: the camera sweeps its range and returns. It is
  `false` on a pan/tilt camera whose app calibrates another way, and on an SDK without the action.
- `canReboot` is `true` on HomeBase/station devices and on standalone cameras (a camera that is its own station),
  which accept `device.reboot`. A camera attached to a HomeBase is `false`: restarting it would restart its base.
- A device that failed to resolve appears as `{ "sn": "…", "error": "…" }`.

#### Decoded readings (additive, schema 1)

Each summary also includes `decodedState`, grouped by the SDK capability accessor and then its read
accessor. These are the values of the getters named by `dev.describe().details[].reads`, not another
decoder or a replacement for raw `state`. For example, a camera can report:

```json
{
  "state": { "recordingQuality": { "cur_mode": 0, "mode_0": { "quality": 2 } } },
  "decodedState": { "camera": { "recordingQuality": 2 } }
}
```

`device.properties` supplies `decodedProperties` metadata (below); snapshots do not repeat it. Join by capability
`accessor` and read `accessor`; `read.property` is the SDK's flat raw-property name. Keeping both
namespaces avoids discarding a read when multiple capabilities use the same property name.

An installed read without a usable value is `null`. A read absent from the SDK manifest is omitted;
that means the current bound surface does not expose it, not proof the hardware cannot support it.
Values are strings, booleans or finite numbers; `false`, `0` and the empty string are retained.
If a getter throws or returns a non-scalar, that entry is `null` and `decodedErrors` contains
`{ capability, accessor, error }`, where `error` is `read_failed` or `non_scalar`. Exception text and
payloads are not included. `decodedErrors` is absent on a clean read.

Snapshot reads retain the SDK's normal stale-read background refresh policy; these fields do not
promise a synchronous device confirmation or a no-refresh read. No decoded event stream is added,
and existing event payloads are unchanged. A consumer opting into these fields must refresh its
snapshot as appropriate; it must not overwrite decoded values with raw property payloads.

Older clients can ignore the new fields and continue using `state` and `properties`. This addition
does not by itself change Home Assistant entities or fix their displayed values.

### `device.state`

The same shape as one `devices.list` entry, for a single device (identity + capabilities + live `state`). _(Requires auth.)_

```jsonc
// →
{ "id": 5, "cmd": "device.state", "sn": "EXAMPLE-CAM-0001" }
// ←
{ "id": 5, "ok": true, "device": { "sn": "…", "name": "…", "codec": "camera", "capabilities": ["…"], "state": { "battery": 74, … }, "stream": "/stream/…" } }
```

### `device.personHistory`

The people a station recognised in a camera's recordings today, without needing a push. Off unless
`EUFY_NVR_PERSON_HISTORY=1`: any client of the bridge can then read names, so use it on a trusted network.

`personHistory: true` in `devices.list` / `device.state` marks the cameras that answer it: those recorded by a
station (an NVR S4, for one) that says it recognises faces, in its `is_support_familiar_face`. A station that
leaves the field out may still recognise faces, but is not offered.

```jsonc
// →
{ "id": 51, "cmd": "device.personHistory", "sn": "EXAMPLE-CAM-0001" }
// ←
{ "id": 51, "ok": true, "records": [{ "recordId": "101", "startTime": "2026-01-03 10:11:12", "timeZone": "+0100", "personName": "Sample" }] }
```

`startTime` is the station's local time in `timeZone`. `personName` is there only when every face in the
recording is the same named person. One station read answers all of its cameras for 30 s; a failed one is
answered `ok: false` for a minute before the station is asked again.

These are past recordings and arrive late. Never use them to authorize entry.

### `device.properties`

The device's **property manifest** — one entry per property, with enough metadata for a frontend to
build the right entity without knowing eufy wire ids. Static per device; fetch once at setup.
_(Requires auth.)_

```jsonc
// →
{ "id": 9, "cmd": "device.properties", "sn": "EXAMPLE-CAM-0001" }
// ←
{
  "id": 9, "ok": true, "sn": "EXAMPLE-CAM-0001",
  "properties": [
    { "name": "battery",   "type": "number", "unit": "%",   "kind": "percent", "writable": false },
    { "name": "statusLed", "type": "bool",                                       "writable": true  },
    { "name": "motion",    "type": "bool",                                       "writable": false },
    { "name": "workingMode","type": "enum",  "kind": "enum", "writable": true,
      "enumValues": { "0": "Optimal battery life", "1": "Optimal surveillance", "2": "Custom" } },
    { "name": "sirenVolume","type": "number", "kind": "enum", "writable": true,
      "enumValues": { "1": "Low", "2": "Mid", "3": "High" } }
  ]
}
```

**`type` is the raw wire type** (`bool`, `number`, `string` or `enum`), as the SDK states it: coerce a value
you write with it. **`kind` is the presentation.** An entry with a non-empty `enumValues` (raw→label) is a
fixed choice and always carries `kind: "enum"`, whatever its `type`: the same kind of setting can be
`number` on one property and `string` or `enum` on another. The one exception is `kind: "bitfield"`, whose
values name bits rather than one choice; it keeps its kind.

Map an entry to an entity: `enumValues` → **select** when `writable`, else a labelled **sensor**;
`writable` + `bool` → **switch**; `writable` `number` → **number** (`unit`/`kind` for display); everything else
→ **sensor**. Pair with the live value from `state` (same `name`).

`reported` (eufy-sdk 0.5+) says whether the device has reported that property yet. `false` means it never
has, so a read-only one would show no value; a host can keep it out of view (the integration creates it
disabled). It flips to `true` on the poll that first carries the value. Absent on an older SDK.

A **HomeBase 3** (T8030) also carries its storage figures, read by the bridge every `STATION_STORAGE_POLL_MS`.
For its internal storage they are `internalStorageSize`, `internalStorageUsed` and `internalStorageFree` in
MB, `internalStorageUsedPercent` and `internalStorageHealth`. For its drive they are `driveSize`, `driveUsed`
and `driveFree` in MiB (the eufy app shows the same numbers in GiB, as GB), `driveUsedPercent`, `driveHealth`
and `driveType`. `driveStatus` says whether a drive is fitted and ready. The two healths, `driveType` and
`driveStatus` are enums with `enumValues`. All twelve are always declared. `reported` is absent until the
first read, then says whether that read carried the figure, so a station with no drive then declares the
drive's six `reported: false`. Each change is broadcast as `propertyChanged` with its `value`. They need an
SDK with `readStationStorage`, and are absent without one or with `STATION_STORAGE_POLL_MS=0`. Health, type
and status need one that reads them too, and stay `reported: false` without it.

The response also includes `decodedProperties: { bound, details }`. Each detail retains the SDK's
`capability`, `accessor` and `reads` descriptors without re-deriving types or enum labels. `bound: false`
and empty `details` distinguish an unbound model from a bound surface with no reads. Cache this
metadata between polls, and re-fetch after reconnecting or when the model, capabilities, or exposed
`decodedState` accessor keys change. Evidence can install new reads during a session. Values and
metadata are separate requests, not an atomic pair; discard metadata from a previous connection and
leave unmatched reads unknown until refreshed. Changing scalar values does not require a new manifest.

For example, the camera descriptor for recording quality has `accessor: "recordingQuality"`,
`property: "recordingQuality"`, `type: "string"`, `kind: "enum"`, `values: [1, 2, 3]` and the SDK's
`labels` map. **`type` describes SDK storage**, while `kind`, `values` and `labels` describe the decoded
reading. Do not infer the decoded value's type from storage alone. `writable` describes the setter
installed beside the read; this addition does not introduce a new write route or change write
validation. The original flat `properties` array and its pairing with raw `state` remain unchanged.

### `device.set`

Write a property (maps to the SDK's `setProperty`). The valid `name`s are the writable properties a
device's capabilities expose (e.g. `statusLed`, `nightVision`, guard-mode `mode`, …). _(Requires auth.)_

```jsonc
// →
{ "id": 6, "cmd": "device.set", "sn": "EXAMPLE-CAM-0001", "name": "statusLed", "value": true }
// ←
{ "id": 6, "ok": true }
// unsupported property / device →
{ "id": 6, "ok": false, "error": "device … does not support 'statusLed'" }
```

### `device.action`

Invoke a capability **action** — a typed method that is not a scalar property, so `device.set` cannot
reach it. `{ sn, action, args? }`, where `args` is the positional argument list. Only methods a
capability surface exposes are reachable; today those surfaces are `smart_light`, `camera`, `lock`,
`siren`, `ptz`, `smart_drop`, `doorbell`, `treat`, a camera's `light`, and on a RoboVac `vacuum_clean` and `locate`.
_(Requires auth.)_

A camera's `light` adds `setAutoSpotlight(on, { brightness?, time? })`, the motion-activated light: on/off, the
brightness 1–100 (default 50) and the seconds it stays lit (default 30), sent as one setting (1422). The device
never reports this setting back, in its params or a push, so no property carries it; a field left out goes back
to its default.

A **dotted** `action` walks a sub-API namespace: every segment before the last one hands back a
namespace without acting (so it takes no arguments), and only the final segment receives `args`.
`preset.goto` is therefore `dev.ptz().preset().goto(id)`.

```jsonc
// one pan-tilt step — the four verbs are `left` / `right` / `up` / `down`, all no-arg →
{ "id": 7, "cmd": "device.action", "sn": "EXAMPLE-CAM-0001", "action": "left" }
// ←
{ "id": 7, "ok": true, "result": null }
// move to stored preset 3 →
{ "id": 8, "cmd": "device.action", "sn": "EXAMPLE-CAM-0001", "action": "preset.goto", "args": [3] }
// sound the alarm for 10 s — a HomeBase, or a camera attached to one →
{ "id": 9, "cmd": "device.action", "sn": "EXAMPLE-CAM-0001", "action": "trigger", "args": [10] }
// stop it before the duration runs out →
{ "id": 10, "cmd": "device.action", "sn": "EXAMPLE-CAM-0001", "action": "stop" }
// toss one treat from a dog camera — the distance is `near`, `middle` or `far` →
{ "id": 11, "cmd": "device.action", "sn": "EXAMPLE-CAM-0003", "action": "toss", "args": ["middle"] }
// no surface on this device carries the verb →
{ "id": 12, "ok": false, "error": "no action 'calibrate' on EXAMPLE-CAM-0002" }
```

PTZ movement is **fire-and-forget**: P2P sends no acknowledgement, so `ok: true` means the frame left
for the camera, not that it finished moving. Where the camera ended up arrives separately as a
`ptzNotify` event. The preset write verbs are fire-and-forget the same way, and referencing an **empty
slot is a silent no-op** — `goto`/`save`/`delete` on an unpopulated id do nothing and report no error.
Only cameras whose `capabilities` include `ptz` carry these verbs.

The siren verbs install only where the SDK has evidence for a wire: a HomeBase reporting hub-alarm
params, a camera attached to one that reports the EAS slot, or a standalone siren (`stop` only, plus
its own `test`). A device that has them lists `"siren"` among its `devices.list` capabilities — the
duration is validated by the SDK, which rejects anything that is not a positive whole number of
seconds.

The bridge keeps this `trigger(seconds)` / `stop()` form on eufy-sdk 0.7.0, whose `trigger` takes the
live view's alarm types (0 sound, 1 light, 2 sound and light, 3 HomeBase sound) and whose alarm stops
itself after the device's 30 s time-out. There a number is sent as the device's sound type (3 on a
HomeBase that lists it, else 0, else 2, else 3); a duration under 30 s is ended by a `stop` after that
many seconds, and a longer one still ends at 30 s. `stop` with no args stops that same type. An array
in `args` (`"args": [[1]]`) is the 0.7.0 form and is passed through as the types.

A RoboVac whose `capabilities` include `vacuum_clean` takes the job verbs `startCleaning`,
`pauseCleaning`, `resumeCleaning` and `returnToDock`, all no-arg. With `locate` it also
takes `locate`, the find-robot beep: no args sounds it, `[false]` cancels one in progress. That is the
only way to write `locating`, which `device.set` refuses. Like PTZ, `ok: true` means the command was
sent; the robot's new `activity` arrives with its next state report.

```jsonc
// start a clean →
{ "id": 12, "cmd": "device.action", "sn": "EXAMPLE-VAC-0001", "action": "startCleaning" }
// send it home →
{ "id": 13, "cmd": "device.action", "sn": "EXAMPLE-VAC-0001", "action": "returnToDock" }
// make it beep →
{ "id": 14, "cmd": "device.action", "sn": "EXAMPLE-VAC-0001", "action": "locate" }
```

A doorbell whose summary `actions.doorbell` lists them takes the quick-response verbs. `quickResponses` (no args,
optional `[{ "timeoutMs": 15000 }]`) asks the doorbell for the voice replies stored on it and answers them as a list;
`playQuickResponse` with `[voiceId]` plays one at the visitor. List both before offering a control: the SDK installs
`quickResponses` on every doorbell bound to a live client, but leaves `playQuickResponse` off the products that do
not take it (T8223, T8224, T85V0, T85M0, T8530).

```jsonc
// list the stored responses →
{ "id": 15, "cmd": "device.action", "sn": "EXAMPLE-DOORBELL-0001", "action": "quickResponses" }
// ←
{
  "id": 15,
  "ok": true,
  "result": [
    { "voiceId": 1, "name": "Please leave it at the door", "path": "/system/snd//QuickReply_1.snd", "custom": false },
    { "voiceId": 101, "name": "Back in five", "path": "/user/quick_respone_diy//QuickReply_5.aac", "custom": true },
  ],
}
// play one →
{ "id": 16, "cmd": "device.action", "sn": "EXAMPLE-DOORBELL-0001", "action": "playQuickResponse", "args": [101] }
// ←
{ "id": 16, "ok": true, "result": null }
```

Each entry is `{ voiceId, name, path, custom }`: `voiceId` is what `playQuickResponse` takes, `name` is the label the
app shows, `path` is the audio file on the doorbell, and `custom` is `true` for a response the owner recorded
(`path` outside `/system/snd/`) and `false` for one eufy ships. Shipped responses have low ids and recorded ones
usually 100 and up, but `custom` is read off the path, not the id. The list is asked over P2P and fails with a
time-out after 15 s when the doorbell does not answer.

The doorbell plays a response only while it is streaming, so `playQuickResponse` brings up a live stream, waits
2.5 s for the doorbell to come live, sends the response (command 1706 carrying the voice id), waits 1.5 s and lets
the stream go: allow several seconds for the reply, longer when a battery doorbell has to wake. It fails when no
stream comes up rather than reporting a response that was never played. `ok: true` means the command was sent;
the doorbell does not confirm playback. While a `/stream` for the doorbell is live, both verbs go through that
stream's session, as PTZ commands do, and the play rides the stream already running instead of opening a second
one.

`toss` is carried by a dog camera whose summary's `actions.treat` lists it; the SDK offers it only where it
confirmed the toss, so a `treat` camera without it only reports its last toss. The SDK submits it **once**: one
sequence, repeated only until the camera acknowledges it, and not sent at all if it cannot go out soon after
it is requested. `ok: true` means the command was handed to the bridge's local transport, not that a treat
landed, and a failed call is never retried — neither here nor in the SDK — because a repeat is a second
treat. A host must not resend it on a timeout either. The camera's `lastTossAt` property moves to the time
of the toss a few seconds later.

### `device.reboot`

Reboot a **HomeBase / station** or a **standalone camera** (maps to the SDK's `reboot`). Only devices with
`canReboot: true` accept it; the SDK throws for any other serial. The device drops offline for a minute or two,
then rejoins.
_(Requires auth.)_

```jsonc
// →
{ "id": 7, "cmd": "device.reboot", "sn": "EXAMPLE-STATION-0003" }
// ←
{ "id": 7, "ok": true }
// non-hub serial →
{ "id": 7, "ok": false, "error": "…" }
```

### `event.refresh`

Force an immediate **"Last event" image** refresh for a device — pull the newest event cover from the
HomeBase now and (if a genuinely newer image landed) broadcast `eventImageUpdated`. Backs a manual
"Refresh Last Event" control; useful when the automatic on-detection refresh raced the HomeBase writing
the crop. _(Requires auth.)_

```jsonc
// →  { "id": 8, "cmd": "event.refresh", "sn": "EXAMPLE-CAM-0001" }
// ←  { "id": 8, "ok": true, "changed": true }   // changed=false when no newer image is available yet
```

### `screen.take`

Take a **fresh still from the camera now** and keep it as its **last screen** (`GET /last-screen/<sn>`,
`/snapshot?mode=screen`), then broadcast `lastScreenUpdated`. Backs a manual "Take Screenshot" control.
A battery camera is woken for it (10-20 s), so give the call a long timeout. The bridge never calls this
on a timer; besides this command, only watching the camera live updates the last screen. On failure
(no picture, not a camera) the previous last screen is kept and nothing is broadcast. _(Requires auth.)_

```jsonc
// →  { "id": 9, "cmd": "screen.take", "sn": "EXAMPLE-CAM-0001" }
// ←  { "id": 9, "ok": true, "bytes": 48213 }
```

### `config.get` / `config.set`

Read or change the **cloud poll interval** (`pollMs`, milliseconds) at runtime — how often the bridge
re-reads device state from the cloud. `0` disables polling. Unset at startup → the SDK default
(600000 = 10 min); the `EUFY_POLL_MS` env var sets the startup value. _(Requires auth.)_

```jsonc
// →  { "id": 9, "cmd": "config.get" }
// ←  { "id": 9, "ok": true, "pollMs": 600000 }

// →  { "id": 10, "cmd": "config.set", "pollMs": 120000 }   // poll every 2 min
// ←  { "id": 10, "ok": true, "pollMs": 120000 }
// invalid →
{ "id": 10, "ok": false, "error": "pollMs must be a non-negative number (ms)" }
```

Faster polling means fresher state but more cloud traffic; the cloud itself only refreshes these
values on the order of minutes, so intervals below ~1 min mostly add load without adding freshness.

### `stream.start`

Returns the URLs for a camera's live video. **Does not open the camera** — connecting to the URL is
what starts it; disconnecting stops it. _(Requires auth.)_ The host is `BRIDGE_SELF_HOST` and the RTSP
port is `GO2RTC_RTSP_PORT` (default `8554`), the port the bundled go2rtc listens on.

An optional `view` (an integer, or `"all"`) selects an advertised view. An unsupported view or any other
value is refused. Omission retains the existing primary source and URLs. Selection opens no media.

```jsonc
// →
{ "id": 7, "cmd": "stream.start", "sn": "EXAMPLE-CAM-0001" }
// ←
{
  "id": 7, "ok": true,
  "path": "/stream/EXAMPLE-CAM-0001",
  "http": "http://127.0.0.1:3000/stream/EXAMPLE-CAM-0001",
  "rtsp": "rtsp://127.0.0.1:8554/EXAMPLE-CAM-0001"
}
```

### `stream.stop`

Advisory only — the media connection closing is the real "stop". _(Requires auth.)_

```jsonc
// →  { "id": 8, "cmd": "stream.stop", "sn": "…" }
// ←  { "id": 8, "ok": true }
```

### Anker Solix (`solix.*`)

Optional — present only when the bridge has `SOLIX_EMAIL` / `SOLIX_PASSWORD` set. Solix is a **separate
Anker account** on a separate backend, so these commands do **not** require the eufy `auth.state == "ok"`
and are independent of the eufy device commands above.

#### `solix.status`

```jsonc
// →  { "id": 9, "cmd": "solix.status" }
// ←  { "id": 9, "ok": true, "solix": { "enabled": true, "state": "ready", "deviceCount": 1 } }
```

`state`: `disabled` | `connecting` | `2fa` | `ready` | `error`. `enabled` is `false` when `SOLIX_*` is unset.

#### `solix.devices`

The account's Solix devices (empty until `state == "ready"`). _(Not gated by eufy auth.)_

```jsonc
// →  { "id": 10, "cmd": "solix.devices" }
// ←  { "id": 10, "ok": true, "devices": [ {
//       "source": "solix", "sn": "…", "productCode": "AE1X0", "name": "Smart Meter Gen 2",
//       "category": "Accessory",
//       "capabilities": ["identity", "firmware", "connectivity", "energyMeter"],
//       "firmware": "V1.0.0.9", "online": true, "ssid": "Xman24", "rssi": -35,
//       "values": { "gridVoltage": 237.1 } } ] }
```

#### `solix.submitCode`

Complete a pending Solix 2FA (only when `state == "2fa"`). The code is never logged.

```jsonc
// →  { "id": 11, "cmd": "solix.submitCode", "code": "123456" }
// ←  { "id": 11, "ok": true, "solix": { "enabled": true, "state": "ready", "deviceCount": 1 } }
```

### Errors

- Unknown command → `{ "id": n, "ok": false, "error": "unknown cmd: …" }`
- A device command before auth → `{ "id": n, "ok": false, "error": "not authenticated — query auth.status and complete 2FA/captcha first" }`
- Malformed frame → `{ "ok": false, "error": "bad json" }` (no `id`)

---

## Events (unsolicited)

### Lifecycle

| event        | payload                                 | when                                      |
| ------------ | --------------------------------------- | ----------------------------------------- |
| `hello`      | `{ schemaVersion, auth: { state, … } }` | on connect                                |
| `auth`       | `{ state, image?, method?, retry? }`    | auth state changed                        |
| `ready`      | `{ schemaVersion }`                     | login complete + devices/go2rtc up        |
| `imageVault` | `{ state }`                             | the v8 "Last event" decode status changed |

```json
{ "event": "hello", "schemaVersion": 1, "bridgeId": "3f2a…", "auth": { "state": "ok" } }
{ "event": "auth", "state": "require_2fa", "method": "email" }
{ "event": "ready", "schemaVersion": 1 }
{ "event": "imageVault", "state": "no-password" }
```

`imageVault` reports how a HomeBase's v8-encrypted ("Local Advanced Encryption") "Last event" cover fared with
`EUFY_VAULT_PASSWORD`: `ok`, `no-password`, `wrong-password`, `locked` (eufy's attempt limit) or `failed`.
It is only sent once a v8 cover meets an SDK that can decode it. `hello` and `/healthz` carry the current value
(absent until then).

### Device events (forwarded from the SDK, broadcast to all clients)

Each carries the SDK's event payload (typically `deviceSn` / `stationSn` plus event-specific fields).

`propertyChanged` carries `deviceSn`, `property`, and, when available, the new `value`.
If `value` is absent, consumers should re-read state rather than inventing a value.

`armingModeChanged` carries `deviceSn` and, when the station's mode can be read, `mode`: the guard mode it
switched to, as the wire integer `device.state` reports for `armingMode` (`0` away, `1` home, `63` disarmed,
…). The SDK's own event has no value; the bridge reads it back from the device. If `mode` is absent, re-read
state.

```json
{ "event": "motion", "deviceSn": "EXAMPLE-CAM…", "stationSn": "EXAMPLE-HB…" }
{ "event": "contactState", "deviceSn": "EXAMPLE-SENSOR…", "open": true }
{ "event": "batteryLevel", "deviceSn": "EXAMPLE-CAM…", "to": "74" }
{ "event": "doorbellPress", "deviceSn": "EXAMPLE-DOORBELL…" }
{ "event": "armingModeChanged", "deviceSn": "EXAMPLE-HB…", "mode": 63 }
```

Full set: `propertyChanged`, `motion`, `personDetected`, `strangerDetected`, `doorbellPress`, `petDetection`,
`packageDelivered`, `packageTaken`, `packageStranded`, `soundDetected`, `cryingDetected`,
`vehicleDetected`, `dogDetected`, `armingModeChanged`, `alarm`, `lockState`, `lockAlarm`, `contactState`,
`batteryLevel`, `batteryAlert`, `ptzNotify`, `smartLightState`.

When opt-in T8910 history polling is enabled (see [configuration](docker-compose.md)), a new
HomeBase 3 sensor motion record is broadcast as the existing `motion` event, with additional
`source: "local-history"`, `record_id` and station-local `start_time` fields. Existing clients
need no new event handler. The bridge attempts to match nearby sensor push events to history
records to avoid double delivery.

A `personDetected` for a recognised person carries `recognized: true` and `person_name`, resolved from the
HomeBase's face roster. A doorbell that recognises faces itself names them in its push: `person_name` then joins
them with a comma, and `person_names` lists them.

A smart lock's alarm push is broadcast as `lockAlarm` (needs eufy-sdk 0.9.0): `alarm` names it, for example
`LOCK_MECHANICAL_ANOMALY` when the bolt could not extend fully, and `eventType` carries its number (519). It says
nothing about the bolt's state, and no event marks the alarm as over.

The bridge also emits `lockActivity` for discrete C220 (T8506) actions received over MQTT. It includes
`deviceSn`, numeric `eventType`, `locked`, `method`, `source: "mqtt"`, and `occurredAt` (UTC ISO
timestamp) when the notification provides a valid clock. Treat this as an activity record; the
existing `lockState` feed still supplies bolt state. MQTT activity excludes user identities.

### Anker Solix events

Present only when Solix is configured (`SOLIX_*`).

| event          | payload                             | when                                                     |
| -------------- | ----------------------------------- | -------------------------------------------------------- |
| `solixAuth`    | `{ state, method?, error? }`        | Solix login state changed (incl. `state: "2fa"`)         |
| `solixReady`   | `{ devices: [...] }`                | Solix devices discovered (same shape as `solix.devices`) |
| `solixReading` | `{ deviceSn, productCode, values }` | a live telemetry frame                                   |

```json
{ "event": "solixReading", "deviceSn": "…", "productCode": "AE1X0", "values": { "gridVoltage": 237.1 } }
```

Plus a stream-lifecycle event (not a device push):

```json
{ "event": "streamState", "deviceSn": "EXAMPLE-CAM…", "active": true }
```

Fired when a camera's live P2P feed opens (`active: true`) or is torn down / idle-suspended
(`active: false`). The device summary also carries the current value as a `streaming` boolean.

And a reachability event, computed by the bridge:

```json
{ "event": "availabilityChanged", "deviceSn": "EXAMPLE-CAM…", "p2pReachable": false, "lastSeenMs": 1767000000000 }
{ "event": "availabilityChanged", "deviceSn": "EXAMPLE-CAM…", "p2pReachable": true, "availability": "available" }
```

Fired when a device's `p2pReachable` or `availability` changes. These are the liveness facts the device summary
(`devices.list` / `device.state`) carries, so a host can update an online/offline state without polling for them:

- `p2pReachable` is always present here, `true` or `false`. In the summary it is left out when not `true`.
- `availability` (`"available"` / `"unavailable"`) is present once eufy has reported it explicitly.
- `lastSeenMs` is when the device last reported to the eufy cloud, when known. A change to it alone does not fire
  the event, because it moves on every cloud report.

The bridge re-checks a device when it hears from the device, when a station's P2P session opens or closes, when
the SDK reports a cloud update or an availability observation for it, and every two minutes (so a local-activity
window that lapses with nothing else happening is noticed). A check reads state the bridge already holds and
sends nothing to the device. The first check of each device, at boot or when it first appears in the device list,
records its state without firing, so the event means a change. A host should still read the summary on connect
for the current values. The online/offline decision stays with the host, as for the summary fields.

---

## Sibling HTTP endpoints

### Optical views

Camera summaries in `devices.list` and `device.state` additionally carry `views`, derived from the
bound SDK camera's `views()` inventory. An SDK without that inventory exposes only the primary view.
The bridge does not infer views from camera models, lens names or station topology. For example:

```json
{
  "sn": "EXAMPLE-CAM-0001",
  "stream": "/stream/EXAMPLE-CAM-0001",
  "views": [
    {
      "view": 0,
      "id": "EXAMPLE-CAM-0001",
      "stream": "/stream/EXAMPLE-CAM-0001",
      "snapshot": "/snapshot/EXAMPLE-CAM-0001"
    },
    {
      "view": 1,
      "id": "EXAMPLE-CAM-0001_view_1",
      "stream": "/stream/EXAMPLE-CAM-0001?view=1",
      "snapshot": "/snapshot/EXAMPLE-CAM-0001?view=1"
    }
  ]
}
```

A camera with several lenses attached to a T8N00 has one more entry, `"view": "all"`: every lens in one
picture, which the NVR composes itself (an S4: 1920x2160, one lens above the other). Its source is
`<sn>_view_all`, its paths use `?view=all`, and it has no `outputs`. No other camera advertises it. It is
one live call, like a single lens.

Behind a station that streams over RTC, such as a T8N00, views of one camera (`all` included) can be live at the
same time. Each is a live call of its own and counts toward what the station serves at once (a T8N00: four, three of
them with audio). This needs an SDK with mega-yfue/eufy-sdk#1012 and its `sessionPerCamera`, which is on by default
and which the bridge leaves on. An older SDK refuses the second view while the first is watched
(mega-yfue/eufy-sdk#974), or gives it the running picture (mega-yfue/eufy-sdk#960). A standalone camera still serves
one view at a time over RTC: another one is refused while the first is watched.

Each view also carries `restreamAudio` (boolean). The device-level field is view 0's value. See
[`restreamAudio`](#restreamaudio).

`id` names the generated go2rtc source, also used as the RTSP path. View 0 keeps the camera serial and
the existing endpoints. Additional sources use `<sn>_view_<view>`; the HTTP stream and snapshot paths
select that view with `?view=<view>`. HTTP accepts one canonical non-negative safe integer or `all`,
answers 400 for malformed/repeated selectors, and 404 for views the current SDK does not advertise.
When the SDK lists several lenses, both the primary URL and `?view=0` select lens 0 explicitly.
This applies to live streams, fresh snapshots and `screen.take`. Omitting the selector at the SDK
boundary requests the combined lens page, which the bridge does only for `?view=all`. A single primary view keeps its default SDK call.
Each stream releases only its own consumer.
The existing `streaming` summary, `streamState` events and battery-idle policy remain per physical device.

Snapshots combine `view` with the existing `mode` policy, for example `?view=1&mode=stored`. Secondary
views use their own persisted live picture and never fall back to an unselected event thumbnail or
another view's still. With no image for that view, the endpoint returns 404. A successful secondary live
snapshot is retained for later stored-mode reads; a running stream also retains its selected picture.
`mode=live` retains its existing same-view fallback behavior. Event images and clips remain per device.

This additive schema-1 extension does not change the SDK dependency pin, transport selection, media
codec, audio support or concurrency limits. Actual extra views require an SDK route that advertises
and implements them; registration alone does not establish hardware support for a different topology.

### Endpoint reference

Each advertised optical view also carries `lastScreen`, for example
`/last-screen/<sn>?view=1`. `screen.take` accepts the same optional `view`;
it captures only that advertised optic and updates its own retained picture.
`lastScreenUpdated` includes `view` for non-primary optics. Omission still means
view 0, preserving the existing primary URL, command, cache and event shape.
The retained endpoint validates secondary views and never wakes the camera or
substitutes an image from a different optic. Live-view saves announce the selected
optic too. Event thumbnails remain per physical device.

| method + path           | returns                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /healthz`          | `{ ok, schemaVersion, bridgeId, auth: { state }, streaming: [sn,…], pushConnected, pushMessages, lastPushAgoSec, … }` — always available (even before auth). `pushMessages` counts push data messages since boot, decoded or not, and `lastPushAgoSec` is the time since the last (null before the first): a connected channel with 0 messages carries nothing                                                                       |
| `GET /snapshot/<sn>`    | a JPEG still (`image/jpeg`). _Requires auth._                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET /stream/<sn>`      | live Annex-B H.264/H.265 (`application/octet-stream`) — what go2rtc pulls. `?instant=0` waits for live video (no kept keyframe, no stand-in), see [recorder stream](#recorder-stream-sn_live). _Requires auth._                                                                                                                                                                                                                      |
| `GET /audio/<sn>`       | live ADTS AAC-LC (`audio/aac`); `?view=` selects the same advertised optic as video. No supported audio returns 404.                                                                                                                                                                                                                                                                                                                 |
| `POST /talkback/<sn>`   | stream ADTS AAC-LC (`16 kHz`) from the request body to the camera's speaker (`cam.talkback()`). **Loopback only** (`127.0.0.1` / `::1`; non-loopback returns `403`) — requires the bundled go2rtc `#backchannel=1` producer (an external go2rtc connects from a non-loopback address and receives `403`). Returns `404` when the device has no `talkback` surface, and `200 { ok: true }` once the stream finishes. _Requires auth._ |
| `GET /clip/<sn>`        | the latest detection's HomeBase 2 recording (`video/mp4`). _Requires auth._                                                                                                                                                                                                                                                                                                                                                          |
| `GET /last-screen/<sn>` | the last picture someone watched live (`image/jpeg`, header `x-saved-at`); 404 until watched once. _Requires auth._                                                                                                                                                                                                                                                                                                                  |

**A primed `/stream` has no error status.** With `STREAM_INSTANT_START` on (the default) the bridge answers
`200` at once for the primary view and sends the last live keyframe while the camera wakes. A failure
after that point (the camera cannot be reached, it has no live video) can no longer be a status code or
a JSON error: the bridge ends the connection instead, and go2rtc reconnects. A direct `/stream` consumer
must treat a connection that ends early as that failure. Set `STREAM_INSTANT_START=0` to get the status
codes back. A failure backoff (`503`), an idle suspension (`503`), the station call cap (`503`, below),
a secondary `?view=` and `?instant=0` are never primed, so they keep their status codes.

If the SDK refuses a stream because another camera or lens is in use, the bridge returns `503` or
closes an already primed response. The current viewer keeps streaming. This refusal does not start
the camera's failure backoff, so the next pull can succeed as soon as that viewer leaves.

**Station call cap.** With `STATION_LIVE_CALL_MAX` set, the bridge holds at most that many live calls
open to one station (an NVR or HomeBase) at once. It counts `/stream` and `/audio` feeds and `/snapshot`
live bursts; requests that share one camera's live source share one call. At the cap:

- `/stream` and `/audio` wait up to `STATION_LIVE_CALL_WAIT_MS` for a call to end, before sending
  anything, then answer `503` with an `error` that names the station and its `<open>/<max>` calls.
  The camera is not touched.
- `/snapshot` takes no live burst and answers like a request that wants none: the newest picture on
  disk, else the retained thumbnail, else `404`. It does not fail because of the cap.

Unset (`0`, the default), nothing is capped.

On wired T8E00 (views 0, 1 and `all`), T8P00 and T8P10 (view 0) cameras attached to a T8N00, the bridge spaces
bursts using the camera timestamps, because a large keyframe holds up the sound and the picture behind it:

- With live audio, `/stream` and `/audio` send every frame at its camera time plus 400 ms, on one common
  clock, so both stay in sync. The live view is that much later. A frame that is later than this goes out at
  once. When the camera's clock jumps by more than a second, it is followed after half a second. `/audio`
  needs an SDK that stamps the NVR's audio frames (0.9.0); with an older one its frames are only delayed
  like the picture.
- Video-only (for example, a camera listed in `NO_AUDIO`), the first live picture goes out immediately.
  Later frames may wait up to 400 ms from SDK arrival so FFmpeg can tell them apart. Missing or implausible
  timing starts the clock over.

Requests for an alternate output size keep their original timing.

### Recorder stream (`<sn>_live`)

`GET /stream/<sn>?instant=0` skips instant start for that request only: no kept keyframe, no stand-in
picture. The response starts with the camera's live video, after the camera has woken. Everything else
is the same as a request without the flag: the failure backoff, the idle suspension, the open attempts
(`STREAM_OPEN_ATTEMPTS`; the longer `STREAM_OPEN_BUDGET_MS` applies only to a primed request), the battery
budget and the live audio format it learns. `?instant=1`, or no flag, is the default behaviour. Any other
value, an empty one, or the flag given twice answers `400`.

The generated go2rtc config has a second stream per camera, `<sn>_live`, whose video source is
`/stream/<sn>?instant=0`. Its input-format hint, `TRANSCODE_H264` handling and audio sources (`/audio/<sn>`
and an Opus loopback of `<sn>_live`) match `<sn>`, so a recording keeps its sound. It has no talk
backchannel. Use it for recorders:

```
rtsp://<BRIDGE_SELF_HOST>:<GO2RTC_RTSP_PORT>/<sn>_live
```

go2rtc drops the frames that arrive before the recorder has started playing. So for a pull by the bundled go2rtc,
the bridge repeats the first live keyframe until go2rtc sends to a viewer (usually well under a second, at most
5 s), then continues from the newest keyframe. Without that, a recording could miss the first keyframe and have
no picture until the next one, about 4 s later on a battery doorbell.

A live view (Home Assistant's player, WebRTC) should stay on `<sn>`. Its RTSP client waits a fixed 5 s for
`DESCRIBE`, and only the primed `<sn>` answers in time for a sleeping battery camera. `<sn>_live` answers
once live video flows, so it suits a consumer that waits longer for `DESCRIBE`; a recorder with its own RTSP
timeout needs it set above the camera's wake time (6–20 s on a battery camera, longer on 4G). On a
camera that is already streaming, both answer at once. Only the primary view has a `<sn>_live` stream:
instant start never applies to a secondary view or an output size, so `<sn>_view_<n>` and
`<sn>_output_<size>` already wait for live video. A camera removed by `deviceRemoved` loses its `<sn>_live`
stream with the others. `stream.start` still returns the `<sn>` URLs.

**`/audio` is primed the same way** once the bridge has heard the camera's live audio, on `/audio` or as the
first audio frame of a primary `/stream` opened through `live()`: it answers `200` at once with silence in
that audio's format (AAC-LC rate and channel count, from the camera's last live ADTS header, kept in the data
directory as `last-audio-<sn>.json`), one frame per 1024 samples in real time, until the live audio takes
over. go2rtc dials a camera's sources in turn, so without this an `/audio` waiting for a waking camera's first
frame would hold every viewer's `DESCRIBE` past its 5 s deadline. A camera never heard here waits for its
first frame and answers `404` if it lacks an AAC-LC ADTS header, even when the codec says `aac-lc`.
If the bridge already sent silence and the live format differs or is unsupported, it ends the connection.
When go2rtc reconnects, the bridge primes with the new format or waits for audio and can answer `404`.
A primed `/audio` whose camera sends video but no audio stays open and silent until audio arrives or the video ends
(a T8N00 sends audio for three live views at once, a fourth has none). A secondary view is primed too, once its own
audio was heard on `/audio` (`last-audio-<sn>_view_<n>.json`).

### `restreamAudio`

`restreamAudio` is `true` on a camera, and on a view, only when that view's go2rtc RTSP restream both
carries the camera's live audio and will answer RTSP `DESCRIBE` immediately. All of the following:

- The generated go2rtc source includes the live `/audio` feed next to `/stream`. This bridge always
  writes that source; there is no environment variable that removes it.
- `STREAM_INSTANT_START` is on, and the video primer applies to that view. Primers run for the primary
  view only. The video side can answer at once when a keyframe is kept and is no older than
  `STREAM_PRIMER_MAX_AGE_MS` (24 h by default), or when `STREAM_PLACEHOLDER`
  is on, the data directory can serve the stand-in picture, and the camera's model has a known codec
  (`src/camera-codecs.mjs`). The video of a secondary `?view=` is never primed.
- `/audio` answers at once. It does that once a primeable ADTS format has been saved for the source
  (`last-audio-<id>.json`, the camera serial for view 0). The bridge writes that file from `/audio` and
  from the first AAC-LC frame on a view-0 `/stream` opened through `live()` — the path a battery camera
  takes — so watching only `/stream` is enough to learn it. `openReadable` carries no audio and does not
  write the file. There is no silence stand-in for a camera that has not been heard yet: `/audio` waits
  for the first frame, and that wait holds `DESCRIBE`.

It is `false` in every other case, including instant start off, a secondary view, and no saved audio
format yet. The summary reads the format file when it is built, so the next `devices.list` or
`device.state` after a format is saved or forgotten carries the new value. Nothing else is pushed.

The bridge does not infer cloud-poll health from device-event silence; `ok` means the HTTP endpoint answered.

`GET /snapshot/<sn>` uses `SNAPSHOT_LIVE` when no mode is supplied. A request may use `?mode=auto` for
the automatic battery-capability policy, `?mode=stored` to avoid live acquisition and use retained or
persisted imagery, or `?mode=live` to attempt live acquisition first while retaining stored/persisted
fallback behavior. The mode applies only to that request and does not modify `SNAPSHOT_LIVE` or other
bridge configuration. `mode=live` is an acquisition preference, not a guarantee that the returned
JPEG came from the live attempt. A picture a `?mode=live` request takes live is kept as the camera's last
live picture, so one scheduled `?mode=live` request (an automation calling it hourly, say) refreshes the still that
`?mode=stored` and the default policy serve in between, without waking a battery camera on every fetch.
`?mode=screen` answers with the **last screen** — the last picture
someone watched live (`GET /last-screen/<sn>`) — even when a later event thumbnail exists, never waking
the camera; a camera never watched falls back to the newest picture on disk, and 404 when there is none.
Invalid, empty, or duplicate `mode` parameters return HTTP 400.

**Last screen vs last event.** Two pictures are kept per camera: the last event thumbnail
(`GET /event-image/<sn>`, refreshed on detections, broadcast as `eventImageUpdated`) and the last screen
(`GET /last-screen/<sn>`, saved while a `/stream` runs — ~5 s in, every 30 s, and when it ends — broadcast as
`{ "event": "lastScreenUpdated", "deviceSn": "…" }` after each save). Without a mode `/snapshot` serves
whichever of the two is newer.

`GET /clip/<sn>` downloads the recording the camera's latest push named, over the station's P2P session
(the camera is not woken), and muxes it with ffmpeg. It waits until `CLIP_SETTLE_MS` has passed since
that push, then keeps the clip until the next one. It answers 404 on a camera without stored recordings
(one attached to a station other than a HomeBase 2 or HomeBase 3), 409 when no push has named a recording
since the bridge started, and 502 with the SDK's `reason` when the download fails. An H.265 recording is
labelled `hvc1`, which Apple's players need.

`GET /recordings/<sn>` lists a HomeBase 3 camera's recordings from the station's own
`history_record_info` table, newest first:
`{ "recordings": [{ "name": "20260101120041", "cipherId": 0, "start": "2026-01-01T18:00:41.000Z", "end": "…", "frames": 652, "trigger": 4 }] }`.
The station answers that table read with the current day's rows only. `name` is the station-local
`yyyyMMddHHmmss` stamp the recording is stored under; `start` and `end` are UTC; `trigger` is the row's
`trigger_type` (2 motion, 4 person). A HomeBase 2 can put the codec before the stamp
(`h264_20260101120041`, `h265_…`); use the name as listed. `GET /recording/<sn>/<name>.mp4` downloads one recording by name and
answers it as an mp4. Any recording still on the station can be fetched, not only today's. It answers 400
for a name of any other form, 404 for one the station no longer holds (`reason: "no-data"`), and 502 with
the SDK's `reason` when the download fails. `?cipher=<id>` passes the `cipherId` the list gives, which a
HomeBase 2 needs and a HomeBase 3 ignores.

`GET /recordings/<sn>?day=YYYY-MM-DD` lists one day the same way, the day being the station's local one:
`{ "recordings": […], "day": "2026-01-01" }`. An earlier day is read through the SDK's `readStationHistory`, on
a station whose product description reads its history with inner cmd 10011 (a HomeBase 3 among them), page by
page, which takes seconds, longer for a busy day; the bridge's other reads of a station's database wait
meanwhile. The list covers every camera of the station and is served again for 30 minutes. A recording it
named is downloaded from the storage its row names, for as long as the bridge runs. It answers 400 for a
day that is not a calendar date or is in the future, 501 for an earlier day with an `eufy-sdk` that has no
`readStationHistory`, and 502 when the SDK does not read that station's history by day, or the station refuses
or does not answer.

With `RECORDINGS_DIR` set, the bridge saves every recording a HomeBase 3 lists to that folder as
`<camera serial>/<YYYYMMDDTHHMMSSZ>.mp4`, named for its UTC start. It reads each station's list every
`RECORDINGS_POLL_MS` and once more just before the station's midnight, downloads each recording
`RECORDINGS_SETTLE_MS` after it ends, and skips one already saved. Recordings still to save are kept in
`.queue.json` in that folder, so a restart or a day change does not drop them. A recording whose download
fails three times (the station no longer holding it included) is given up on; a failure to write it (a full
disk, a missing mount) is retried. A recording still unsaved two weeks after it started, past the station's
retention, leaves the queue. A camera's
recordings wait while its live view is open. Each file is written under a hidden `.<name>.part` name and
renamed when complete. With `RECORDINGS_OLD_DIR` set, a saved recording older than `RECORDINGS_OLD_DAYS` is
copied to that folder at the same path, then removed from `RECORDINGS_DIR`. Nothing moves when one folder is
inside the other.

go2rtc (bundled) turns `/stream/<sn>` into RTSP / WebRTC / MSE / HLS, so the frontend never speaks the
raw video protocol.

---

## Not yet exposed

- Capability **action** verbs beyond the surfaces `device.action` routes today (e.g. talkback).
- PTZ **zoom** (`zoom`) and the preset **read** verbs (`preset.list` / `preset.image`): both exist on
  the SDK surface and `device.action` would route them, but zoom needs a second telephoto lens and the
  read verbs answer over P2P request/reply, so neither is exercised here yet.
- Raw P2P command ids that the SDK never promotes to a capability member — pan **calibration**
  (`CMD_INDOOR_PAN_CALIBRATION` 6017 / `CMD_OUTDOOR_PAN_CALIBRATION` 6251) is the notable one.
- Guard / station security mode (arm home/away/disarm).
- Per-device event subscription/filtering (events broadcast to all clients).
- Audio / timelapse.

### Live audio

`/audio/<sn>` joins the shared SDK live source. It serves AAC-LC only; other audio codecs and a video stream without audio receive 404 without arming video backoff. The first supported frame may take up to 20 seconds, so cold-start RTSP timing must be qualified independently of a successful audio-only decode. Audio is not video and never updates the kept picture.
