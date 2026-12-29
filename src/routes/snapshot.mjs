import fs from "node:fs";
import path from "node:path";
import { onBatteryPower } from "../power.mjs";
import { cameraViews, liveViewOptions, cameraView } from "../camera-views.mjs";
import { json } from "../http-util.mjs";

export function createSnapshotRoute(ctx, { stationCalls } = {}) {
  const { cfg, eufy, eventImageDir } = ctx;
  // A current still: a fresh live burst, falling back to the retained push thumbnail, and finally to
  // the copy /event-image persisted on disk. That last step matters on accounts whose pushes carry no
  // thumbnail: without it every still is a 502 after a 10-20s wake, and the caller (HA, HomeKit) then
  // falls back to pulling video — waking the camera again for a picture we already have on disk.
  return async function snapshot(req, res, { url, sn, view, outputResolution, source }) {
    const snapshotModes = url.searchParams.getAll("mode");
    if (snapshotModes.length > 1) {
      return json(res, 400, { error: "snapshot mode must be specified at most once" });
    }
    const snapshotMode = snapshotModes[0] ?? null;
    if (snapshotMode != null && !["auto", "stored", "live", "screen"].includes(snapshotMode)) {
      return json(res, 400, { error: "invalid snapshot mode", mode: snapshotMode });
    }

    // Two pictures can sit on disk: the last event's thumbnail, and the last frame of a stream someone
    // watched (live-still.mjs). Either may be the more recent one, so serve whichever is newer.
    const candidates = [
      { file: path.join(eventImageDir, `last-live-${source.id}.jpg`), label: "last live picture" },
      ...(outputResolution
        ? [
            {
              file: path.join(eventImageDir, `last-live-${cameraView(sn, view).id}.jpg`),
              label: "same optic's default-output picture",
            },
          ]
        : []),
      ...(view === 0
        ? [{ file: path.join(eventImageDir, `last-event-${sn}.jpg`), label: "last event thumbnail" }]
        : []),
    ];
    /** Serve the newest persisted picture. Instant, and it never touches the camera. */
    const servePersisted = async (why) => {
      try {
        const stats = await Promise.all(
          candidates.map((c) =>
            fs.promises.stat(c.file).then(
              (s) => ({ ...c, at: s.mtimeMs }),
              () => null,
            ),
          ),
        );
        const newest = stats.filter(Boolean).sort((a, b) => b.at - a.at)[0];
        if (!newest) return false;
        const cached = await fs.promises.readFile(newest.file);
        ctx.eventLog?.(`/snapshot ${sn} → 200 ${newest.label} (${cached.length}B, from disk; ${why})`);
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": cached.length });
        res.end(cached);
        return true;
      } catch {
        return false;
      }
    };
    // mode=screen: the last picture someone WATCHED (last-live-<sn>.jpg, see /last-screen), never the last
    // event and never a wake. A camera that was never watched falls back to the usual newest-on-disk choice.
    if (snapshotMode === "screen") {
      try {
        const screen = await fs.promises.readFile(candidates[0].file);
        ctx.eventLog?.(`/snapshot ${sn} → 200 last screen (${screen.length}B, from disk; mode=screen)`);
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": screen.length });
        return res.end(screen);
      } catch {
        if (await servePersisted("mode=screen but never watched — newest picture on disk")) return;
        return json(res, 404, { error: "no picture on disk yet", mode: snapshotMode });
      }
    }
    try {
      const device = await eufy.getDevice(sn);
      const cam = device.camera?.();
      if (!cam) return json(res, 404, { error: "no camera on this device" });
      const views = cameraViews(cam);
      if (!views.includes(view)) return json(res, 404, { error: "unsupported camera view", view });
      if (outputResolution && !cam?.outputResolutions?.().includes(outputResolution))
        return json(res, 404, { error: "unsupported output resolution" });
      // A battery camera pays a radio wake for every still; a mains one does not. Same test the idle
      // watcher uses (see power.mjs), so "which cameras are expensive" is decided in one way.
      const desc = device.describe?.();
      const onBattery = onBatteryPower(eufy, sn, desc?.model, desc?.capabilities);
      let wantLive = cfg.snapshotLive === "auto" ? !onBattery : cfg.snapshotLive;
      switch (snapshotMode) {
        case "live":
          wantLive = true;
          break;
        case "stored":
          wantLive = false;
          break;
        case "auto":
          wantLive = !onBattery;
          break;
      }

      let why = "";
      if (!wantLive) {
        if (snapshotMode === "stored") {
          why = "live burst disabled (mode=stored)";
        } else if (snapshotMode === "auto") {
          why = "live burst disabled by explicit mode=auto for battery-capable camera";
        } else if (cfg.snapshotLive === "auto") {
          why = "battery-capable camera — no live burst (SNAPSHOT_LIVE=auto)";
        } else {
          why = "live burst disabled (SNAPSHOT_LIVE=0)";
        }
      }
      // STATION_LIVE_CALL_MAX: a live burst is a call of its own (it runs on the control client, not on the
      // camera's stream client), so it counts. A camera that is its own station streams on the control client
      // too, and a burst there shares the running live source, so it shares the stream's slot.
      let releaseCall;
      if (wantLive && stationCalls) {
        const ownStation = stationCalls.usage(sn).station === sn;
        releaseCall = stationCalls.tryAcquire(sn, `${ownStation ? "live" : "still"}:${source.id}`);
        if (!releaseCall) {
          const { station, open, max } = stationCalls.usage(sn);
          wantLive = false;
          why = `station ${station} is at its live-call cap (${open}/${max} open, STATION_LIVE_CALL_MAX) — no live burst`;
        }
      }
      let jpeg;
      let fromLive = false;
      if (wantLive) {
        try {
          ({ jpeg } = await cam.snapshotLive(
            outputResolution ? { view, outputResolution } : liveViewOptions(views, view),
          ));
          fromLive = Boolean(jpeg);
          if (!jpeg) {
            if (snapshotMode === "live") why = "live burst produced no usable image";
            else if (snapshotMode === "auto") why = "mode=auto live burst produced no usable image";
          }
        } catch (e) {
          why = `live burst failed: ${e?.message ?? e}`;
        } finally {
          releaseCall?.();
        }
      } else if (await servePersisted(why)) {
        // No live burst wanted, and the disk copy holds the same picture the retained thumbnail would:
        // answer from it straight away rather than paying a round-trip per fetch — on an account that
        // retains nothing that call costs ~0.85s and never succeeds, and HA re-fetches stills on a timer.
        return;
      }
      if (!jpeg && view === 0) {
        try {
          jpeg = await cam.snapshotStored?.(); // may throw when nothing is retained
        } catch (e) {
          const reason = `nothing retained: ${e?.reason ?? e?.message ?? e}`;
          why = why ? `${why}; ${reason}` : reason;
        }
      }
      if (jpeg) {
        // A secondary optic's picture is always kept. A primary one from a live burst is kept when the caller asked
        // for one (mode=live), so a scheduled live request refreshes the still every stored fetch serves in between;
        // a burst taken on every refresh of a mains camera is not written each time.
        if (view !== 0 || (fromLive && snapshotMode === "live")) {
          await fs.promises.writeFile(candidates[0].file, jpeg).catch(() => {});
        }
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": jpeg.length });
        return res.end(jpeg);
      }
      if (await servePersisted(why || "no image from the camera")) return;
      return json(res, 404, { error: "no image available", reason: why });
    } catch (e) {
      if (await servePersisted(`snapshot failed: ${e?.message ?? e}`)) return;
      return json(res, 502, { error: String(e?.message ?? e) });
    }
  };
}
