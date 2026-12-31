# Running the bridge with Docker Compose

The bridge is one container that logs into eufy **once** and exposes the SDK over a WebSocket (+ HTTP
video) for the [`ha-eufy-sdk`](https://github.com/mega-yfue/ha-eufy-sdk) Home Assistant integration.
The published image already bundles the SDK and go2rtc, so you don't build anything — you pull and run.

- **Image:** `ghcr.io/mega-yfue/ha-eufy-sdk-bridge:latest` (multi-arch: `amd64` · `arm64`)
- **Ports:** `3000` WS/HTTP control · `1984` go2rtc API/WebRTC · `8554` RTSP · `8555` WebRTC (TCP/UDP)

> **One session per account.** eufy allows a single active login per account, so run **exactly one**
> bridge, and expect opening the phone app to bump the bridge's session (and vice-versa). The `data`
> volume persists the login so a restart doesn't re-authenticate.

---

## Option A — run it alongside Home Assistant (recommended)

Add this service to the same `docker-compose.yaml` you run Home Assistant from:

```yaml
services:
  # ... your existing homeassistant service ...

  eufy-bridge:
    image: ghcr.io/mega-yfue/ha-eufy-sdk-bridge:latest
    container_name: eufy-bridge
    restart: unless-stopped
    network_mode: host # needed for go2rtc WebRTC (UDP/ICE)
    environment:
      EUFY_EMAIL: "you@example.com"
      EUFY_PASSWORD: "your-password"
      EUFY_COUNTRY: "GB" # the country the account was signed up in
      BRIDGE_HOST: "0.0.0.0" # bind all interfaces
      BRIDGE_PORT: "3000" # change the WS/control port here if 3000 is taken
    volumes:
      - /opt/homeassistant/eufy-bridge-data:/app/data # persists the login token
```

Start just the bridge:

```bash
docker compose up -d eufy-bridge
docker compose logs -f eufy-bridge
```

Because HA and the bridge share the host network, point the integration at **`localhost`** (or the
server's LAN IP) and the port you set.

---

## Option B — standalone (bridge on its own host)

`docker-compose.yaml`:

```yaml
services:
  eufy-bridge:
    image: ghcr.io/mega-yfue/ha-eufy-sdk-bridge:latest
    container_name: eufy-bridge
    restart: unless-stopped
    network_mode: host
    env_file: .env
    environment:
      BRIDGE_HOST: "0.0.0.0"
    volumes:
      - ./data:/app/data
```

`.env` (next to the compose file):

```dotenv
EUFY_EMAIL=you@example.com
EUFY_PASSWORD='your-password'
EUFY_COUNTRY=GB
BRIDGE_PORT=3000
```

Keep the single quotes around `EUFY_PASSWORD`. Compose reads an unquoted ` #` as an inline comment and
expands `$NAME` in unquoted or double-quoted values, so a password with `#`, `$`, spaces or quotes
reaches the bridge changed and the login fails. A single-quoted value is passed through as-is. Write a
literal `'` inside it as `\'`.

```bash
docker compose up -d
```

Point the integration at this host's IP and `BRIDGE_PORT`.

**Recording:** point a recorder (ffmpeg, Home Assistant's `camera.record`, Frigate) at
`rtsp://<host>:8554/<sn>_live` rather than `rtsp://<host>:8554/<sn>`. With `STREAM_INSTANT_START` on, `<sn>`
starts with the last live picture or a "waking up" stand-in until the camera's video arrives, which a
recording of a cold battery camera would keep as several seconds of frozen picture. `<sn>_live` waits for
live video instead, with the same audio and no talk backchannel. Live views stay on `<sn>`. Primary view
only; see [recorder stream](./ws-protocol.md#recorder-stream-sn_live).

---

## Configuration reference

| Env var                            | Default                         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EUFY_EMAIL`                       | — (required)                    | eufy account email                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EUFY_PASSWORD`                    | — (required)                    | eufy account password                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `EUFY_COUNTRY`                     | `GB`                            | two-letter country the account was registered in                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `BRIDGE_HOST`                      | `0.0.0.0`                       | interface the WS/HTTP binds to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `BRIDGE_PORT`                      | `3000`                          | WS/HTTP control port                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `EUFY_NVR_PERSON_HISTORY`          | off                             | set to `1` to let every client of the bridge read which people a station recognised in its recordings ([`device.personHistory`](./ws-protocol.md#devicepersonhistory)). Use it on a trusted network only                                                                                                                                                                                                                                                                                                                                           |
| `EUFY_POLL_MS`                     | `600000` (10 min)               | how often the bridge polls the cloud for device state; `0` disables. Also changeable live from the HA integration / the `config.set` WS command                                                                                                                                                                                                                                                                                                                                                                                                    |
| `EUFY_MOTION_HISTORY_POLL_MS`      | off                             | optional T8910 motion history polling in ms; off by default, minimum 30000, start with 60000; P2P HomeBase 3 only                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `EUFY_SESSION`                     | `/app/data/.eufy-session.json`  | where the login token is persisted (the FCM push registration is persisted beside it as `.eufy-fcm.json`, so restarts reconnect instead of re-registering)                                                                                                                                                                                                                                                                                                                                                                                         |
| `BRIDGE_OPENUDID`                  | — (derived from email)          | distinct per-install device identity. Leave unset for a single bridge. Set a **unique** value per bridge if you run more than one on the same account — otherwise they share an identity and displace each other's session / split push delivery                                                                                                                                                                                                                                                                                                   |
| `EUFY_LEGACY_PUSH`                 | off                             | `1` also signs in to eufy's older service and registers for push there. Only for when push is connected but no event ever arrives, see [troubleshooting](./troubleshooting.md#the-bridge-is-connected-but-no-events-arrive)                                                                                                                                                                                                                                                                                                                        |
| `EUFY_LEGACY_PUSH_CODE`            | —                               | the 2FA code eufy emails for that sign-in. Set it and restart when the log asks for it; it is used once                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `EUFY_VAULT_PASSWORD`              | — (off)                         | your Local Advanced Encryption (vault) password from the eufy app. Only needed when a HomeBase camera's "Last event" image comes back as v8 (log: `starts "v8_eufysecurity:"`); the bridge then decodes it with your account's vault key. Never logged. Needs an SDK with `decodeV8Image`                                                                                                                                                                                                                                                          |
| `SOLIX_EMAIL`                      | — (optional)                    | Anker **Solix** account email — enables Solix support (power stations / smart meter). A **separate** account from the eufy one; needs `SOLIX_PASSWORD` too                                                                                                                                                                                                                                                                                                                                                                                         |
| `SOLIX_PASSWORD`                   | —                               | Solix account password (enables Solix together with `SOLIX_EMAIL`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SOLIX_COUNTRY`                    | `EUFY_COUNTRY`                  | two-letter Solix account country                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SOLIX_SESSION`                    | `/app/data/.solix-session.json` | where the Solix login token is persisted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SOLIX_SCENE_POLL_MS`              | `90000` (90 s)                  | how often the Solix scene backstop poll runs — the slow authed read that fills the gap fields (battery temperature + a SOC cross-check) the realtime MQTT push doesn't carry. Kept slow on purpose: Anker throttles frequent reads                                                                                                                                                                                                                                                                                                                 |
| `SOLIX_RETRY_BASE_MS`              | `900000` (15 min)               | starting delay for the Solix login self-heal backoff after a failed login — doubles per consecutive failure, capped at `SOLIX_RETRY_MAX_MS`. Kept well past the login-throttle window; Anker throttles frequent logins and can escalate to a captcha                                                                                                                                                                                                                                                                                               |
| `SOLIX_RETRY_MAX_MS`               | `3600000` (1 h)                 | cap for the escalating Solix login-retry backoff                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GO2RTC_CONFIG`                    | `/app/data/go2rtc.yaml`         | generated from the live device list at startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GO2RTC_ENABLE`                    | **on**                          | `0` disables spawning the bundled go2rtc process (e.g. using the one from Frigate)                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GO2RTC_API_PORT`                  | `1984`                          | port the bundled go2rtc's API (and its web UI and WebRTC signalling) listens on; also where the bridge asks go2rtc who is watching a stream (`BRIDGE_STREAM_CONSUMER_LOG_MS`)                                                                                                                                                                                                                                                                                                                                                                      |
| `GO2RTC_RTSP_PORT`                 | `8554`                          | port the bundled go2rtc serves RTSP on, and the port in `stream.start`'s `rtsp` URL. Move it (with the other two) when another go2rtc, e.g. Frigate's, already holds these ports on a host-networked machine; point the integration's RTSP port at the same number                                                                                                                                                                                                                                                                                 |
| `GO2RTC_WEBRTC_PORT`               | `8555`                          | port the bundled go2rtc uses for WebRTC media (TCP/UDP)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `STREAM_IDLE_MS`                   | `300000` (5 min)                | auto-off a **battery** camera's live P2P feed after this long with no detection event, even if HA still holds the stream "open" — stops the radio to save battery; the next detection reopens it. Mains cameras keep streaming. `0` disables                                                                                                                                                                                                                                                                                                       |
| `SNAPSHOT_LIVE`                    | `auto`                          | how `/snapshot/<sn>` (the still HA shows on a camera tile) gets its picture. `auto`: a **mains** camera gets a fresh live burst; a **battery** camera answers from disk and is not woken: from its last-event thumbnail or the last frame of a stream someone watched, whichever is newer, because HA re-fetches stills on a timer and each live burst is a radio wake. `1` forces the live burst for every camera, `0` never takes one. When no live still is taken or it fails, the persisted last-event thumbnail is served instead of an error |
| `RTSP_IDLE_OFF_MS`                 | `300000` (5 min)                | battery-saver: turn a **battery** camera's native `rtspStream` publish OFF after this long idle (no detection, no active bridge stream), so a forgotten `rtspStream=ON` can't drain it. Wired cameras are never touched. `0` disables                                                                                                                                                                                                                                                                                                              |
| `STREAM_FAIL_BACKOFF_MS`           | `30000` (30 s)                  | battery-saver: after a live-stream open **fails** (P2P connect timeout / no P2P endpoint), refuse to reopen that camera for this window — doubling per consecutive failure, capped at 5 min — so go2rtc's ~30 s ffmpeg retries return a fast 503 instead of waking the camera radio on every retry. Cleared by a successful open or a detection. `0` disables                                                                                                                                                                                      |
| `STREAM_BATTERY_BUDGET_MS`         | SDK default (`45000`)           | how long a **battery** camera streams before the bridge checks whether it is still watched. The SDK stops a battery live session after this budget plus a 10 s grace unless it is extended; `/stream` extends it, by this much again, while go2rtc still lists a consumer, up to `STREAM_BATTERY_MAX_MS`. Mains cameras ignore it; closing the last viewer still ends the session immediately, and `STREAM_IDLE_MS` still applies                                                                                                                  |
| `STREAM_BATTERY_MAX_MS`            | `600000` (10 min)               | the longest one watched **battery** stream is kept going by those extensions; after it the stream stops at its next budget, so a forgotten dashboard or a preloading card cannot hold a battery camera awake for good. `0` = no cap                                                                                                                                                                                                                                                                                                                |
| `STREAM_INSTANT_START`             | `1` (on)                        | answer `/stream` at once with the camera's last live keyframe (kept from the previous viewing), repeated every `STREAM_PRIMER_MS` until the live feed takes over. A sleeping battery camera needs 6–20 s for its first frame, but Home Assistant's go2rtc waits a fixed 5 s for the RTSP `DESCRIBE` reply and gives up with `i/o timeout`; with this the viewer sees the last picture, then the live one. A camera never watched yet starts with a stand-in picture instead (see `STREAM_PLACEHOLDER`). `/audio` too, silent. `0` disables both    |
| `STREAM_PRIMER_MS`                 | `500`                           | how often the kept keyframe is repeated while the camera wakes (keeps the consumer's 5 s frame-read deadline from expiring)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `STREAM_PRIMER_MAX_AGE_MS`         | `86400000` (24 h)               | a kept keyframe older than this (by when it was saved) is not used for the instant start: a picture days old would show a scene that may have changed. That request starts as if the camera had never been watched: with the `STREAM_PLACEHOLDER` stand-in where its model has one, otherwise by waiting for live video. `0` = no limit                                                                                                                                                                                                            |
| `STREAM_PLACEHOLDER`               | `1` (on)                        | with instant start on, a camera that has no kept keyframe yet (never watched through this bridge) starts with a stand-in picture (a dark screen saying “Waking up the camera…”), so its first live view does not time out either. The stand-in is in the camera's own codec and is sent only for a model whose codec the bridge knows (H.264: T8400, T8410; H.265: T8170); any other camera waits for its live video, because go2rtc does not move a viewer that started on one codec to video in another. `0` disables                            |
| `STREAM_OPEN_ATTEMPTS`             | `3`                             | how many times one `/stream` request tries to open the camera before failing. A failed first P2P connect usually woke the camera, so the next attempt (on a fresh session) typically connects in a few seconds; a camera on 4G can take 30 s+ to wake. `1` = fail on the first error                                                                                                                                                                                                                                                               |
| `STREAM_OPEN_BUDGET_MS`            | `90000`                         | a `/stream` request already answered with the kept picture (instant start) keeps retrying past `STREAM_OPEN_ATTEMPTS` until this long after it started, since its consumer keeps watching that picture meanwhile. A 4G camera can need over a minute to wake. `1` = attempts only                                                                                                                                                                                                                                                                  |
| `STATION_LIVE_CALL_MAX`            | `0` (no cap)                    | the most live calls the bridge holds open to one station (NVR or HomeBase) at once, counting `/stream` feeds and `/snapshot` live bursts. Such a station serves only a few (a T8N00 four); past that its calls time out or decode corrupted. At the cap a `/snapshot` answers from disk instead of a live burst, and a `/stream` waits `STATION_LIVE_CALL_WAIT_MS` for a call to end, then answers `503`. Calls by other apps on the station are not counted: leave room for them                                                                  |
| `STATION_LIVE_CALL_WAIT_MS`        | `2000` (2 s)                    | how long a `/stream` at the station cap waits for a call to end before its `503`. Kept short: Home Assistant's go2rtc waits only 5 s for the reply, and the instant-start picture is sent after this wait. `0` = refuse at once                                                                                                                                                                                                                                                                                                                    |
| `CLIP_SETTLE_MS`                   | `30000` (30 s)                  | how long after a detection's push `/clip/<sn>` waits before downloading the HomeBase 2 recording, so the station has finished writing it. Set it at least to the camera's clip length                                                                                                                                                                                                                                                                                                                                                              |
| `RECORDINGS_DIR`                   | — (off)                         | save every recording a **HomeBase 3** lists to this folder as `<camera serial>/<YYYYMMDDTHHMMSSZ>.mp4` (UTC start). Mount it as a volume. The station lists only the current day's recordings, so recordings made while the bridge is down are saved only if it is back before the station's midnight. The queue of recordings still to save is kept in `.queue.json` in this folder                                                                                                                                                               |
| `RECORDINGS_POLL_MS`               | `120000` (2 min)                | how often the bridge reads each station's list of recordings for new ones                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `RECORDINGS_SETTLE_MS`             | `10000` (10 s)                  | how long after a recording ends it is downloaded, so the station has finished writing it                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RECORDINGS_OLD_DIR`               | — (off)                         | move saved recordings older than `RECORDINGS_OLD_DAYS` from `RECORDINGS_DIR` to this folder (a larger, slower disk), at the same path. Each one is copied, then removed. Nothing moves when one of the two folders is inside the other                                                                                                                                                                                                                                                                                                             |
| `RECORDINGS_OLD_DAYS`              | `30`                            | the age at which a saved recording moves to `RECORDINGS_OLD_DIR`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `STATION_STORAGE_POLL_MS`          | `1800000` (30 min)              | how often the bridge reads each **HomeBase 3**'s internal storage and drive figures into the station's properties. After a start it reads again sooner, from 1 min, until each has been read once. `0` turns it off                                                                                                                                                                                                                                                                                                                                |
| `EVENT_IMAGE_REFRESH_MAX_MS`       | `240000` (4 min)                | on a **local-storage** HomeBase the event thumbnail ("Last event") is written some time after the motion push, so after a detection the bridge re-queries the cover on an escalating schedule up to this cap until a genuinely-new image lands. Raise it if your HomeBase writes crops slowly                                                                                                                                                                                                                                                      |
| `EVENT_IMAGE_AUTOHEAL_COOLDOWN_MS` | `60000` (60 s)                  | if the window above expired before the crop was ready, the next time HA fetches the (stale) "Last event" the bridge re-attempts the cover **in the background** — the same thing the _Refresh Last Event_ button does — so the image self-heals without a button press. Throttled to at most one attempt per device per this interval so HA's image polling can't churn the P2P session. `0` disables the auto-heal                                                                                                                                |
| `EVENT_IMAGE_SILENT_READS`         | `3`                             | a **local-storage** HomeBase 3 can stop answering the history read (`no records parsed (raw 0B received)`) while push stays healthy, freezing "Last event". After this many silent reads in a row from a station that has answered since startup, the bridge reopens that station's P2P session. If it stays silent, the bridge tries again after 10 minutes, then at growing intervals of up to 2 hours, and keeps running for every other device. Not counted while a camera streams. `0` disables                                               |
| `EVENT_IMAGE_DIRECT_READ_RETRY_MS` | `600000` (10 min)               | a station that has never answered the history read and leaves two in a row unanswered (a HomeBase 2 answers none) is asked only the latest-info query, which saves the ~14 s each unanswered read waits. The history read is sent to it again once per this interval; a station that answers it is read that way from then on                                                                                                                                                                                                                      |
| `BRIDGE_DEBUG`                     | off                             | `1` logs each incoming WS command, control-command timing, and P2P connect/close/ack — enough to trace the frontend↔SDK flow                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `BRIDGE_DEBUG_P2P`                 | off                             | `1` additionally routes the SDK's raw per-frame transport logs (very noisy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `LOG_TIMESTAMPS`                   | off                             | `1` starts every bridge log line with the local time of day (`HH:MM:SS.mmm`, zone from `TZ`) — for logs viewed without timestamps, like a Home Assistant add-on's                                                                                                                                                                                                                                                                                                                                                                                  |
| `BRIDGE_EVENT_LOG`                 | **on**                          | prints a `[bridge:event]` line per push/semantic event: what it is, how many frontend clients it reached, and each "Last event" image fetch + result. Narrow (only real events), not the `BRIDGE_DEBUG` firehose. `0` silences                                                                                                                                                                                                                                                                                                                     |
| `BRIDGE_STREAM_CONSUMER_LOG_MS`    | `15000` (15 s)                  | when a camera stream is requested, log its **immediate** requester (IP + user-agent — normally go2rtc's own ffmpeg) and then ask go2rtc who the real **consumer** is (an HA card, a recording, a WebRTC/HLS client — with its address/protocol), throttled to one probe per camera per this interval. Use it to trace a stream that keeps opening "by itself". `0` disables the go2rtc probe (the immediate-requester line still logs, under `BRIDGE_EVENT_LOG`)                                                                                   |
| `BRIDGE_SELF_HOST`                 | `127.0.0.1`                     | host go2rtc uses to pull `/stream/<sn>` and `/audio/<sn>` back from the bridge                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `BRIDGE_PREWARM`                   | off                             | `1` = speculatively open a camera's P2P session on a high-intent event (doorbell/person/pet/package) so a following live view starts instantly. Off by default — it holds a battery camera's radio open ~28s per event                                                                                                                                                                                                                                                                                                                             |

`SNAPSHOT_LIVE` can be overridden for one request with `?mode=auto`, `?mode=stored`, or
`?mode=live`.

---

## First run: 2FA / captcha

On the first login eufy usually requires **2FA** (or a captcha). The bridge does **not** exit on this —
it stays up and reports the auth state over the WS, so you resolve it one of two ways:

- **From the Home Assistant integration (recommended).** Add the `ha-eufy-sdk` integration, enter the
  bridge host + port, and it walks you through the 2FA/captcha steps in the UI.
- **From the CLI** (from a checkout of this repo): `node scripts/login.mjs ws://HOST:PORT/ws` — it
  prompts for the code, or writes the captcha to `captcha.png` for you to solve.

Once authenticated, the token is saved in the `data` volume and restarts won't re-prompt.

---

## Verify it's up

```bash
curl -s http://HOST:PORT/healthz          # {"ok":true,"auth":{"state":"ok"},...}
node scripts/devices.mjs ws://HOST:PORT/ws # lists your devices (from a repo checkout)
```

See [`ws-protocol.md`](./ws-protocol.md) for the full WebSocket protocol.

---

## Notes

- **Architecture:** the published `ghcr.io/mega-yfue/ha-eufy-sdk-bridge` image is a multi-arch manifest
  (`linux/amd64`, `linux/arm64`), so it runs on 64-bit Raspberry Pi / HA OS on ARM as well as
  x86. Republish it with `scripts/publish-multiarch.sh` (see the repo README's deploy note).
- **Not host networking?** WebRTC needs UDP/ICE, which is awkward behind bridge networking. If you drop
  `network_mode: host`, publish the ports (`3000`, `1984`, `8554`, `8555/udp`) and expect to sort out
  WebRTC separately; control + snapshots + RTSP still work.

### Optional T8910 local motion history

Set `EUFY_MOTION_HISTORY_POLL_MS=60000` to poll the history of HomeBase 3 stations with T8910
motion sensors, including installations where phone push notifications are disabled.
Unset, empty or zero leave the feature off. Other values must be whole milliseconds between
30000 and 2147483647 inclusive; invalid values disable polling with a startup warning.
Set the bridge host/container
`TZ` to the station's local timezone for the date-ranged history query; the row's explicit time
zone, where present, is used to compare its timestamp with push receipt time.

Each sweep waits at least the configured interval after completing, and shares the existing
database lock with recording and last-event image reads. Start at 60000 ms to limit contention.
Each read has an 8 s timeout, including connection setup, to let other DB work proceed sooner.
A slow station may therefore miss a sweep, delaying sensor events until another successful read;
events may be lost after extended interruptions. RTC-routed stations are skipped because the
ranged newest-page request is not supported on RTC.
The first successful read, the first read of a new day, and a read after a long interruption
establish a baseline without replaying past events. No history is read while no frontend is
connected. Only the known T8910 motion record shape (device type 10, trigger type 1, video type 0)
is emitted. Push/history matching uses a 10 s time window, one-to-one per sensor; this is
best-effort because the SDK semantic push lacks a precise occurrence time.
The newest page contains at most 100 records, so events may be missed during very dense bursts
or gaps; this is not a guaranteed event-archive or real-time alarm mechanism.
