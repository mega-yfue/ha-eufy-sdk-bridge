# ha-eufy-sdk-bridge

[![CI](https://github.com/mega-yfue/ha-eufy-sdk-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/mega-yfue/ha-eufy-sdk-bridge/actions/workflows/ci.yml)
[![node](https://img.shields.io/badge/node-%E2%89%A524-brightgreen?logo=nodedotjs&logoColor=white)](./package.json)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)

The host-facing daemon: one process that logs into eufy **once** and exposes the
[`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk) to a frontend — Home Assistant, a web UI,
anything. Ships as a multi-arch Docker image with [go2rtc](https://github.com/AlexxIT/go2rtc)
bundled, so live camera video (with the camera's sound, where it sends AAC-LC) is available as
RTSP / WebRTC / MSE / HLS with nothing else to install.

```
WS    :3000/ws                     control, state, events     ← the frontend talks to this
HTTP  :3000/stream/<sn>            live video (Annex-B)       ← go2rtc pulls this
HTTP  :3000/audio/<sn>             live audio (ADTS AAC)      ← and this, next to the video
HTTP  :3000/talkback/<sn>          POST ADTS AAC to speaker   ← bundled go2rtc backchannel (loopback only)
HTTP  :3000/snapshot/<sn>          a JPEG still
HTTP  :3000/clip/<sn>              the latest detection's recording, as an mp4 (HomeBase 2)
HTTP  :3000/recordings/<sn>        a camera's recordings today, or on ?day=YYYY-MM-DD (HomeBase 3)
HTTP  :3000/recording/<sn>/<name>  one stored recording, as an mp4
HTTP  :3000/healthz                which cameras are streaming
```

Video is deliberately **not** on the WebSocket: the WS hands back a URL, and _connecting to that URL
is what starts the camera — disconnecting is what stops it_. There is no "stream is running" flag to
drift out of sync.

Camera summaries advertise SDK-supported optical views and their stream, snapshot and go2rtc source
identifiers. A secondary optic uses `?view=<view>` on the HTTP endpoints; the primary URLs stay unchanged.
A multi-lens camera on a T8N00 also has `?view=all`, its lenses in one picture.
See [optical views](./docs/ws-protocol.md#optical-views) for selection, older-SDK behavior and per-view stills.

Camera discovery is reconciled with the bundled go2rtc every 30 seconds. A camera learned after login
becomes available without restarting the bridge. An incomplete discovery keeps saved video and audio
sources, while a confirmed SDK `deviceRemoved` event retires that camera and its optical views.

`restreamAudio`, on the camera and on each view, is true only when that view's RTSP restream carries
live audio and will answer RTSP DESCRIBE immediately: `STREAM_INSTANT_START` is on, the video primer
applies to that view (a kept keyframe no older than `STREAM_PRIMER_MAX_AGE_MS`, or the `STREAM_PLACEHOLDER` stand-in for a model with a known codec), and a saved audio format
lets `/audio` answer at once. The bridge learns that format from `/audio` and from the first audio frame
of a primary `/stream` opened through the SDK `live()` consumer, which is how a battery camera is watched.
It is false otherwise, including before any live audio has been heard and on every secondary view. There
is no environment variable for the field. See
[`restreamAudio`](./docs/ws-protocol.md#restreamaudio).

**Recording a camera:** point a recorder (ffmpeg, Home Assistant's `camera.record`, Frigate) at
`rtsp://<host>:8554/<sn>_live`, not at `rtsp://<host>:8554/<sn>`. With instant start on, `<sn>` begins with
the last live picture (or a "waking up" stand-in) repeated until the camera's video arrives, so a recording
of a cold battery camera would start with several seconds of frozen picture. `<sn>_live` pulls
`/stream/<sn>?instant=0`, which waits for live video instead; it carries the same audio and has no talk
backchannel. It exists for the primary view only. See
[recorder stream](./docs/ws-protocol.md#recorder-stream-sn_live).

## Run it

Pull the published image and run it (bundles the SDK + go2rtc):

```bash
docker run -d --name eufy-bridge --network host \
  -e EUFY_EMAIL='you@example.com' -e EUFY_PASSWORD='…' -e EUFY_COUNTRY='GB' \
  -v /opt/eufy-bridge-data:/app/data \
  ghcr.io/mega-yfue/ha-eufy-sdk-bridge:latest
```

or with Compose (`cp .env.example .env` first): `docker compose up -d`.

> **Password with `#`, `$`, spaces or quotes?** Wrap it in single quotes in `.env`
> (`EUFY_PASSWORD='pa#ss$word'`). Unquoted, Compose treats ` #` as the start of a comment and expands
> `$NAME`. Double quotes still expand `$`. Either way the bridge gets a different password and the
> login is rejected. Inside single quotes, write a literal `'` as `\'`.

**Full deploy guide (alongside Home Assistant, config reference, first-run 2FA/captcha):**
[docs/docker-compose.md](./docs/docker-compose.md) · **WS protocol:** [docs/ws-protocol.md](./docs/ws-protocol.md) ·
**Troubleshooting:** [docs/troubleshooting.md](./docs/troubleshooting.md)

## Optional motion history configuration

| Env var                       | Default | Meaning                                                                                           |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| `EUFY_MOTION_HISTORY_POLL_MS` | off     | T8910 motion recovery on P2P HomeBase 3; minimum 30000 ms, start at 60000 ms. RTC routes skipped. |

See the [configuration reference](./docs/docker-compose.md#optional-t8910-local-motion-history)
for latency and shared database lock limitations.

## Where it fits

| Repo                                                                  | Role                                          |
| --------------------------------------------------------------------- | --------------------------------------------- |
| [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk)                   | the HA-agnostic library                       |
| **`ha-eufy-sdk-bridge`**                                              | **this** — WS + HTTP + go2rtc daemon (Docker) |
| [`ha-eufy-sdk-addon`](https://github.com/mega-yfue/ha-eufy-sdk-addon) | Home Assistant add-on wrapper                 |
| [`ha-eufy-sdk`](https://github.com/mega-yfue/ha-eufy-sdk)             | the HACS integration (front door)             |

> Status: working — WS control + auth-over-WS (2FA/captcha), device listing, snapshots, and go2rtc
> streaming. **Optional Anker Solix** support (power stations / smart meter / Solarbank, a separate account)
> via `SOLIX_EMAIL` / `SOLIX_PASSWORD` — see [docs/ws-protocol.md](./docs/ws-protocol.md) (`solix.*`).
> Published image: `ghcr.io/mega-yfue/ha-eufy-sdk-bridge` (multi-arch: `amd64` · `arm64`).
> **Publishing a GitHub Release** builds and pushes the versioned + `:latest` tags
> automatically ([`.github/workflows/publish-ghcr.yml`](./.github/workflows/publish-ghcr.yml)); the same
> build runs locally via [`scripts/publish-multiarch.sh`](./scripts/publish-multiarch.sh). A merge to the
> `dev` branch publishes a rolling `:dev` tag for testing.

## Contributing

Contributions are welcome — please branch from **`dev`** and open your PR against **`dev`** (not
`main`). See [CONTRIBUTING.md](./CONTRIBUTING.md) for the branch model, CI checks, and how releases
are cut.

## Develop

The bridge is ESM (no build step) and depends on the SDK as a normal npm package
([`@mega-yfue/eufy-sdk`](https://www.npmjs.com/package/@mega-yfue/eufy-sdk)) — `npm install` pulls it
from the registry, no sibling checkout needed.

```bash
npm install
npm test          # node --test
npm run lint      # prettier --check .   (npm run format to fix)
```

Every PR into `main` or `dev` runs the CI gate ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)):
`npm ci` → lint → compile (`node --check` on each `.mjs`) → test. `main` is the public release line;
`dev` is the development line (rolling `:dev` image).

T8400/T8410 live feeds use a named raw H.264 ffmpeg input to avoid format-probe misidentification. Video remains copied with wall-clock timestamps (`#async`); other models retain automatic input detection, kept short (`-probesize 32768`) so a live view does not wait ~3 s for ffmpeg to measure the frame rate. This does not transcode H.265 feeds.

## NVR Full-HD output

With an SDK route that advertises `camera.outputResolutions()`, each optical view also
contains `outputs` descriptors for supported alternate output sizes. Full HD uses
`outputResolution=1080p` on the HTTP stream/snapshot request and on the WebSocket
`stream.start` request. Each alternate has a distinct go2rtc ID ending in
`_output_1080p`; existing default IDs and URLs are preserved.

This requests NVR output geometry through the SDK. It neither changes recording
quality nor promises a separately identified physical-camera substream. Older SDK
routes advertise no alternatives and reject an explicit unsupported request.
Stored snapshots can retain an earlier image; the output-size choice applies when
a live pull is opened. Concurrent default and Full-HD viewers can require separate
NVR calls and remain subject to its media-call capacity.
