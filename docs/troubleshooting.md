# Troubleshooting

Common problems with the bridge, and what to check first. Option names are given as **add-on
option / Docker env var**. If your problem isn't here, see
[Reporting a problem](#reporting-a-problem) at the end.

- [A battery camera's stream keeps restarting, or its battery drains fast](#a-battery-cameras-stream-keeps-restarting-or-its-battery-drains-fast)
- [A watched battery-camera stream drops about every minute](#a-watched-battery-camera-stream-drops-about-every-minute)
- [A mains camera's stream stops after about 5 minutes](#a-mains-cameras-stream-stops-after-about-5-minutes)
- [A change reports OK but the camera ignores it, or live view never starts](#a-change-reports-ok-but-the-camera-ignores-it-or-live-view-never-starts)
- [The bridge or the eufy app keeps getting logged out](#the-bridge-or-the-eufy-app-keeps-getting-logged-out)
- [Login works but no devices show up](#login-works-but-no-devices-show-up)
- [A camera appears in the device list but its RTSP URL returns 404](#a-camera-appears-in-the-device-list-but-its-rtsp-url-returns-404)
- [eufy keeps emailing verification codes](#eufy-keeps-emailing-verification-codes)
- [The bridge is connected but no events arrive](#the-bridge-is-connected-but-no-events-arrive)
- [Live view takes a while to start on a battery camera](#live-view-takes-a-while-to-start-on-a-battery-camera)

## A battery camera's stream keeps restarting, or its battery drains fast

Check Home Assistant's **Preload camera stream** setting on that camera entity (Settings → Devices &
services → Entities → the camera → ⚙ settings). With it on, Home Assistant keeps the stream open
permanently and reopens it whenever it closes, so a battery camera wakes up over and over. Turn it
off for battery cameras. The next release of the integration raises a Repairs warning, with a
one-click fix, when a battery camera has it on.

## A camera appears in the device list but its RTSP URL returns 404

Discovery can still be incomplete when login finishes. The bridge keeps saved go2rtc sources across
partial or empty discoveries and checks every 30 seconds for cameras learned later. Registration adds
metadata to the bundled go2rtc; the camera starts streaming when a viewer connects. Existing sources
retain their consumers while new sources are added. Video, audio and each SDK-advertised optical view
are registered together, using the configured go2rtc API port.

A missing discovery entry does not delete a saved source. A confirmed SDK `deviceRemoved` event removes
that camera and its numbered views from the runtime and saved registry. If a camera was removed while
the bridge was offline, remove its obsolete sources through go2rtc's API after confirming the camera
is absent from the account. A source still advertised by discovery will be registered again.

This reconciliation manages the bundled go2rtc process. An external instance used with
`GO2RTC_ENABLE=0` keeps its own configuration lifecycle. If an API request fails, the bridge logs
`go2rtc registry` and retries on the next sweep; check that `GO2RTC_API_PORT` reaches the bundled process.

## A watched battery-camera stream drops about every minute

The SDK limits how long a battery camera may stream continuously (45 s plus a 10 s grace by
default). Older bridges could not extend that limit through `/stream`, so an open stream ended
roughly every 55 s: the picture froze, the camera's _streaming_ sensor went off, and only reopening
the view brought it back. Now the bridge extends the limit while go2rtc still lists a
viewer, up to `stream_battery_max_ms` / `STREAM_BATTERY_MAX_MS` (10 min by default). The log shows
`battery budget extended` each time. Mains cameras aren't affected.

## The first live view of a 4G camera takes half a minute

A battery camera on a mobile connection wakes within a few seconds, but the cloud goes on handing
out the address it had before it slept for another ~30 s, and no P2P connection can be made to
that address. The log shows `camera not reachable yet after …s — still waiting for it` meanwhile;
the viewer sees the last live picture (or a stand-in) until the camera answers. This wait is on the
camera's and the carrier's side.

## A mains camera's stream stops after about 5 minutes

Update to bridge **0.5.0** (add-on **0.6.0**) or later. Older versions also applied the idle
auto-off (`stream_idle_ms` / `STREAM_IDLE_MS`) to mains-powered cameras; since 0.5.0 it applies to
battery cameras only. If you set `STREAM_IDLE_MS=0` / `RTSP_IDLE_OFF_MS=0` as a workaround, you can
remove it.

## A change reports OK but the camera ignores it, or live view never starts

This mostly affects **standalone** cameras (not attached to a HomeBase). Typical signs in a `debug`
log:

- `level2-unavailable reason=grace-elapsed` after the camera connects;
- an arming or settings change logs `OK`, but the value in Home Assistant never changes;
- live view logs `warm-timeout at awaiting-first-frame` although the camera answered.

The camera acknowledges the command but doesn't act on it. Two known causes:

- **Arming changes:** some standalone cameras reject the arming command in the form the SDK
  currently sends and expect the eufy app's form instead. A fix for the T8410C is in
  [eufy-sdk#448](https://github.com/mega-yfue/eufy-sdk/pull/448), and other models may need the
  same change.
- **Live view:** some standalone cameras expect a different live-start command from the one the
  SDK sends, so they never stream. For the T8200 doorbell the app's command has been captured and a
  fix is being prepared ([eufy-sdk#325](https://github.com/mega-yfue/eufy-sdk/issues/325),
  [eufy-sdk#446](https://github.com/mega-yfue/eufy-sdk/issues/446)). Other models are still
  under investigation in #325.

Turning off **Local Advanced Encryption** in the eufy app does not help: affected cameras fail the
same way with it off. If you see this, please add your camera model and a `debug_p2p` log to the
issue.

## The bridge or the eufy app keeps getting logged out

eufy allows **one active session per account**. When the phone app logs in with the same account,
it can bump the bridge's session; the bridge then logs in again and eufy may ask for 2FA. Use a
**dedicated eufy account** for Home Assistant, shared from your main account in the eufy app (see
the add-on's "Use a dedicated eufy account" section), and run only one bridge per account.

## Login works but no devices show up

- **Country:** check `country` / `EUFY_COUNTRY` is the country the eufy account was registered in.
  It decides which eufy region the bridge talks to; the wrong one gives an empty device list.
- **Stored session:** the bridge reuses its saved login on restart, so after changing the country,
  remove it to force a fresh login:
  - add-on: uninstall it and choose to **delete its data**, then reinstall;
  - Docker: stop the container and delete `.eufy-session.json` from the data volume (`EUFY_SESSION`,
    default `/app/data/.eufy-session.json`).
- **Shared account:** a shared account only sees the devices the owner shared with it. Check the
  share in the owner's eufy app.

## eufy keeps emailing verification codes

If the bridge's session was bumped and the automatic re-login needs 2FA, finish the verification
from Home Assistant: the integration shows a re-authentication prompt (Settings → Devices &
services). The same prompt appears when opening a live view finds the saved session expired. Events
stop until the code is entered. If several codes arrive, enter the newest. Using a dedicated account
(see above) avoids most of these. An SDK fix that stops repeated automatic re-login attempts is in
[eufy-sdk#432](https://github.com/mega-yfue/eufy-sdk/pull/432).

## The bridge is connected but no events arrive

The bridge receives events through eufy's push service, so the host needs working DNS and outbound
access to Google's push servers (`mtalk.google.com`). VPN or DNS overlays on the host can break this
while everything else still looks connected; one confirmed case was Tailscale MagicDNS. Look for
`EAI_AGAIN` or push reconnect errors in the log. To confirm, run the bridge (or any eufy client) on
another machine on the same LAN: if events arrive there, the problem is the host's network.

If push is connected and the network is fine, eufy may not be sending anything. Trigger an event, such as a
doorbell ring, and open `/healthz`: `pushConnected: true` with `pushMessages: 0` means nothing arrived. First
check that the eufy app gets notifications for that device on the same account. If it does, turn on
`legacy_push` in the add-on, or set `EUFY_LEGACY_PUSH=1`, and restart. The bridge then also registers with
eufy's older push service, which made events arrive on an account with this problem.

- The log should say `[legacy push] push token registered with eufy's older service`.
- If it says eufy emailed a 2FA code, set it as `legacy_push_code` or `EUFY_LEGACY_PUSH_CODE` and restart.
- After any other `[legacy push]` error, don't keep restarting: every start may sign in again, and eufy can
  lock an account after repeated attempts.
- This is a second sign-in. It might sign out another eufy client on the account, such as eufy-security-ws.

## Live view takes a while to start on a battery camera

A battery camera sleeps, and live view first has to wake it and open a session. Turn on `prewarm` /
`BRIDGE_PREWARM=1` to open the session as soon as a doorbell, person, pet or package event arrives,
so a live view opened right after an event starts much faster. It holds the camera's radio on for
about 28 s per event, which costs some battery.

## Reporting a problem

Please include:

1. **Versions:** bridge (or add-on) and integration.
2. **Setup:** camera model(s), whether each camera is standalone or attached to a HomeBase, and
   whether the bridge's account is the owner or a shared account.
3. **Bridge log:** turn on `debug` (plus `debug_p2p` for connection or stream problems), restart,
   reproduce once, then copy the log. Docker: `BRIDGE_DEBUG=1` / `BRIDGE_DEBUG_P2P=1`.
4. **Diagnostics:** Settings → Devices & services → eufy-sdk → ⋮ → **Download diagnostics**.

Remove your email address, passwords and public IPs before posting. Serial numbers help match log
lines, but you can replace them consistently (for example `CAMERA-1`) if you prefer.

Open issues at [ha-eufy-sdk-bridge/issues](https://github.com/mega-yfue/ha-eufy-sdk-bridge/issues).
