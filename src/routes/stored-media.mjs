// What the bridge already holds for a camera — the last watched picture, the last event's thumbnail, and
// stored clips/recordings — served without opening a live stream.
import fs from "node:fs";
import path from "node:path";
import { storedThumbnailSeenAt } from "../stored-thumbnail.mjs";
import { cameraViews } from "../camera-views.mjs";
import { json } from "../http-util.mjs";

/** The persisted image when it was written after `since` and differs from `jpeg`, else undefined. */
async function diskCopyNewerThan(file, since, jpeg) {
  try {
    if ((await fs.promises.stat(file)).mtimeMs <= since) return undefined;
    const disk = await fs.promises.readFile(file);
    return disk.equals(jpeg) ? undefined : disk;
  } catch {
    return undefined; // nothing persisted yet
  }
}

export function createStoredMediaRoutes(ctx) {
  const { eufy, eventImageDir } = ctx;

  // "Last screen": the last picture someone WATCHED live (kept by live-still.mjs while a stream runs),
  // separate from "Last event" (/event-image). Never wakes the camera. 404 until it was watched once.
  // x-saved-at carries when the picture was taken, so a consumer can show its age.
  async function lastScreen(req, res, { sn, view, source }) {
    const file = path.join(eventImageDir, `last-live-${source.id}.jpg`);
    try {
      if (view !== 0) {
        const cam = (await eufy.getDevice(sn)).camera?.();
        if (!cameraViews(cam).includes(view)) return json(res, 404, { error: "unsupported camera view", view });
      }
      const [jpeg, st] = await Promise.all([fs.promises.readFile(file), fs.promises.stat(file)]);
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": jpeg.length,
        "x-saved-at": new Date(st.mtimeMs).toISOString(),
      });
      return res.end(jpeg);
    } catch {
      return json(res, 404, { error: "camera not watched yet — no last screen", deviceSn: sn });
    }
  }

  // The latest detection thumbnail the SDK downloaded + retained (no live capture). The SDK's cache is
  // in-memory (cleared on restart / watchdog recovery), so we also persist each served thumbnail to disk
  // and fall back to it when nothing is retained — the "Last event" image then survives restarts.
  async function eventImage(req, res, { sn }) {
    // HA fetches this to render "Last event" (usually right after a detection event). Trace the
    // outcome so a "Last event never updates" report shows whether HA even asked and what it got back.
    const file = path.join(eventImageDir, `last-event-${sn}.jpg`);
    try {
      const cam = (await eufy.getDevice(sn)).camera?.();
      if (!cam?.snapshotStored) {
        ctx.eventLog(`/event-image ${sn} → 404 no camera on device`);
        return json(res, 404, { error: "no camera on this device" });
      }
      const jpeg = await cam.snapshotStored();
      // The retained thumbnail is the newest PUSHED one, not necessarily the newest picture: on a
      // local-storage account the cloud attaches a thumbnail to only some events, and the on-detection
      // HomeBase refresh writes each later event's cover to disk. So when the disk copy was written after
      // this thumbnail first appeared, it is the newer picture: serve it and leave it in place.
      const seenAt = storedThumbnailSeenAt(ctx.state.storedThumbSeen, sn, jpeg);
      const newer = await diskCopyNewerThan(file, seenAt, jpeg);
      if (newer) {
        ctx.eventLog(
          `/event-image ${sn} → 200 local cover (${newer.length}B, from disk; newer than the retained push thumbnail) — Last event served`,
        );
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": newer.length });
        return res.end(newer);
      }
      fs.writeFile(file, jpeg, () => {}); // best-effort persist for restart survival
      ctx.eventLog(`/event-image ${sn} → 200 live thumbnail (${jpeg.length}B) — Last event updated`);
      res.writeHead(200, { "content-type": "image/jpeg", "content-length": jpeg.length });
      return res.end(jpeg);
    } catch (e) {
      // Nothing retained live — serve the last persisted thumbnail if we have one.
      try {
        const cached = await fs.promises.readFile(file);
        // Include WHY the live cache was empty (not-observed / pending / download-failed / invalid-image)
        // even though we can still serve a disk copy — on a local-storage account this is expected to be
        // "not-observed" (no push thumbnail), and the on-detection local refresh is what advances it.
        ctx.eventLog(
          `/event-image ${sn} → 200 cached thumbnail (${cached.length}B, from disk; live unavailable: ${e?.reason ?? e?.message ?? e}) — Last event served`,
        );
        // Auto-heal: the disk copy can be stale if the on-detection retry gave up before the HomeBase
        // wrote the crop. Re-attempt the local cover in the background (throttled) so this fetch — and
        // HA's periodic image re-pulls — advance "Last event" once the crop lands, without the manual
        // "Refresh Last Event" button. Fire-and-forget: we serve the current copy right now regardless.
        ctx.autoHealEventImage?.(sn);
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": cached.length });
        return res.end(cached);
      } catch {
        // No live and no persisted image. Surface the SDK reason (not-observed / pending /
        // download-failed / invalid-image) so a caller can tell "no event yet" from a failure.
        ctx.eventLog(
          `/event-image ${sn} → 404 no image (reason=${e?.reason ?? e?.message ?? e}) — Last event NOT updated`,
        );
        return json(res, 404, { error: String(e?.message ?? e), reason: e?.reason });
      }
    }
  }

  // The recording a HomeBase 2 stored for this camera's latest detection, as an mp4 (see clip.mjs).
  async function clip(req, res, { sn }) {
    const clip = (await ctx.clipFor?.(sn)) ?? { status: 404, error: "clips unavailable" };
    if (!clip.mp4) {
      ctx.eventLog?.(`/clip ${sn} → ${clip.status} ${clip.reason ?? clip.error}`);
      return json(res, clip.status, { error: clip.error, reason: clip.reason });
    }
    res.writeHead(200, { "content-type": "video/mp4", "content-length": clip.mp4.length });
    return res.end(clip.mp4);
  }

  // A HomeBase 3 camera's stored recordings: today's or one day's list, and any one by name as an mp4
  // (recordings.mjs). With ?day= the answer names the day, so a caller can tell it from a bridge without it.
  async function recordings(req, res, { url, sn }) {
    const day = url.searchParams.get("day") ?? undefined;
    const out = (await ctx.listRecordings?.(sn, { day })) ?? { status: 404, error: "recordings unavailable" };
    if (!out.recordings) return json(res, out.status, { error: out.error });
    return json(res, 200, {
      recordings: out.recordings,
      ...(day !== undefined && { day, complete: out.complete }),
    });
  }

  async function recording(req, res, { url, sn }) {
    const name = url.pathname.split("/")[3]?.replace(/\.mp4$/, "") ?? "";
    const cipherId = Number(url.searchParams.get("cipher")) || 0;
    const out = (await ctx.recordingMp4?.(sn, name, { cipherId })) ?? {
      status: 404,
      error: "recordings unavailable",
    };
    if (!out.mp4) return json(res, out.status, { error: out.error, reason: out.reason });
    res.writeHead(200, { "content-type": "video/mp4", "content-length": out.mp4.length });
    return res.end(out.mp4);
  }

  return { lastScreen, eventImage, clip, recordings, recording };
}
