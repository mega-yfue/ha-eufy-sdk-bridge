// When "Last event" images are pulled: the boot warm-up, the on-detection retry schedule, the manual force
// refresh and the /event-image auto-heal, over the local cover (station-reads.mjs + cover-store.mjs) and the
// SDK's pushed thumbnail.
import fs from "node:fs";
import path from "node:path";
import { storedThumbnailSeenAt } from "../stored-thumbnail.mjs";
import { createOwnHistory, OWN_HISTORY_SCHEDULE } from "./own-history.mjs";
import { fromFormerStation, sleep } from "./shared.mjs";

// How long after a detection to wait before pulling the fresh cover: the HomeBase needs a moment to
// finish writing the new event's crop before `history_record_info` reports it. Also debounces a burst
// (auto-track fires many pushes) down to one refresh. Override with EVENT_IMAGE_REFRESH_DELAY_MS.
const REFRESH_DELAY_MS = Number(process.env.EVENT_IMAGE_REFRESH_DELAY_MS) || 3000;

// The HomeBase writes a new event's crop SECONDS after the motion push, and not on a fixed delay — a
// single early query gets the previous cover ("unchanged") or a crop-less record, so "Last event"
// advances its date but shows the previous image. So the local-cover refresh RETRIES until a
// genuinely-new image lands (then nudges HA once and stops): every 2s from 3s to 19s after the push, where
// the crop usually lands, then escalating to 69s. A gap of N seconds delays the image by up to N seconds.
const LOCAL_REFRESH_SCHEDULE = (
  process.env.EVENT_IMAGE_REFRESH_SCHEDULE_MS || "3000,2000,2000,2000,2000,2000,2000,2000,2000,5000,10000,15000,20000"
)
  .split(",")
  .map((n) => Number(n.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);

// The fast schedule above (~69s) often expires BEFORE the HomeBase overwrites the rolling cover with
// the new frame — which is exactly why the manual "Refresh Last Event" button (pressed later) works
// when the auto-refresh didn't. So after the fast ramp, keep polling at a steady interval up to a cap,
// so the late write is caught automatically and the button becomes unnecessary. Env-tunable.
const LOCAL_REFRESH_TAIL_MS = Number(process.env.EVENT_IMAGE_REFRESH_TAIL_MS) || 30000;
const LOCAL_REFRESH_MAX_MS = Number(process.env.EVENT_IMAGE_REFRESH_MAX_MS) || 240000;

// Even the tail (LOCAL_REFRESH_MAX_MS) can expire before the HomeBase writes the crop — a busy or
// contended P2P session drops the cover fetch entirely ("no image"), and the crop only lands minutes
// later. Pressing "Refresh Last Event" then works, which is the whole tell. So when HA next fetches a
// STALE "Last event", re-attempt the local cover in the background (see autoHealEventImage) — the same
// query the button runs, made automatic. Throttled per device to keep HA's image polling from firing a
// P2P query every time; env-tunable, 0 disables the auto-heal.
const AUTOHEAL_COOLDOWN_MS = Number(process.env.EVENT_IMAGE_AUTOHEAL_COOLDOWN_MS ?? 60000);
// The manual "Refresh Last Event" (event.refresh) answers within this long. The cover query over P2P and the
// stored-thumbnail follow can run longer than the caller waits (Home Assistant gives the call 15s), so past
// this point the reply says "not yet" and the refresh finishes in the background, nudging HA if an image
// lands (ha-eufy-sdk#73).
const FORCE_REFRESH_ANSWER_MS = Number(process.env.EVENT_IMAGE_FORCE_REFRESH_ANSWER_MS) || 10000;

/**
 * The "Last event" refresh paths for one createWarmup, with their per-device in-flight guard and auto-heal
 * throttle. `shared` supplies the DB lock, session helpers, station reads, cover store and the
 * `storedThumbSeen` map (read once by the caller).
 */
export function createRefresh(ctx, shared) {
  const { eufy, eventImageDir } = ctx;
  const {
    storedThumbSeen,
    withDbLock,
    stationSessions,
    stationsToRead,
    awaitSessions,
    accountIdOf,
    p2pDidOf,
    queryStationCovers,
    newestKnownRecord,
    noteFetched,
    fetchImage,
    persistIfChanged,
  } = shared;
  const { readsOwnHistory, refreshFromOwnHistory, hasBaseline } = createOwnHistory(ctx, shared);

  /**
   * Warm the "Last event" thumbnails from LOCAL (HomeBase) storage, so images are populated on first HA
   * load even before any live push. This is the only startup source for local-storage accounts (the cloud
   * events/list + cover_path are empty without cloud storage), and — because push notifications on such
   * accounts carry no `pic_url` — {@link refreshLastEventImageFor} is also the only LIVE source, so this
   * path and that one share the same helpers.
   */
  async function warmLastEventImages() {
    return withDbLock(async () => {
      try {
        const devs = await eufy.getDevices();
        const accountId = await accountIdOf(devs);
        for (const [stationSn, session] of await awaitSessions()) {
          for (let i = 0; i < 30 && !session.isConnected; i++) await sleep(500); // await handshake
          if (!session.isConnected) continue;

          const { covers } = await queryStationCovers(session, accountId, stationSn);
          if (!covers.size) continue;

          for (const [dsn, { path: filePath }] of covers) {
            if (fromFormerStation(dsn, devs.find((d) => d.sn === dsn)?.stationSn, stationSn)) {
              ctx.eventLog?.(`warm: ${dsn} — cover on ${stationSn} not taken: the device is its own station now`);
              continue;
            }
            const data = await fetchImage(session, filePath, accountId, p2pDidOf(devs, stationSn));
            if (data) noteFetched(covers.get(dsn).rec, filePath);
            else ctx.eventLog?.(`warm: ${dsn} — cover fetch returned no image (crop=${filePath.split("/").pop()})`);
            if (data && persistIfChanged(dsn, data)) {
              console.log(`[bridge] warmed last-event image for ${dsn} (${data.length}B, local)`);
            }
          }
        }
      } catch (e) {
        console.error(`[bridge] warm last-event images failed: ${e?.message ?? e}`);
      }
    });
  }

  /**
   * Pull the freshest local cover for ONE device from HomeBase storage and persist it to
   * last-event-<sn>.jpg. This is what actually advances "Last event" on a local-storage account: the SDK's
   * push-thumbnail cache (`camera.snapshotStored()`) stays empty because such accounts' pushes carry no
   * cloud `pic_url`, so /event-image would otherwise serve the boot-warmed image forever. Returns true when
   * the bytes changed (so the caller can nudge HA to re-fetch). Serialised against every other DB read.
   *
   * With `newerThan` (a recordTime(), > 0), a cover whose record has a recordTime() at or below it is not
   * fetched and not persisted. A record with no recordTime() (0, e.g. a latest-info entry) is not gated.
   */
  function refreshLastEventImageFor(sn, { newerThan = 0 } = {}) {
    return withDbLock(async () => {
      if (!sn) return false;
      try {
        const sessions = stationSessions();
        if (!sessions.size) return false;
        const devs = await eufy.getDevices();
        const accountId = await accountIdOf(devs);
        const ownStation = devs.find((d) => d.sn === sn)?.stationSn;
        for (const [stationSn, session] of stationsToRead(sessions, sn, ownStation)) {
          if (!session.isConnected) continue;
          const { covers, recordCount, seen, answered, notTaken } = await queryStationCovers(
            session,
            accountId,
            stationSn,
          );
          const entry = covers.get(sn);
          // Latest-info listed the device but its crop was not taken: the station answered, and the cover it
          // names is the one already fetched (or, first seen, older than the image on disk).
          if (!entry && notTaken?.has(sn)) {
            ctx.eventLog?.(
              `local refresh: ${sn} — no new cover on station ${stationSn} (latest-info crop ${notTaken.get(sn)})`,
            );
            return false;
          }
          if (!entry) {
            // Diagnostic: did this station return records for this device at all? If it has a newer record
            // whose newest ts carries NO crop, that's "HomeBase wrote the event but not (yet) a crop";
            // if no records mention it, this simply isn't its station.
            const s = seen?.get(sn);
            if (s) {
              ctx.eventLog?.(
                `local refresh: ${sn} — no crop in its ${s.count} record(s) here ` +
                  `(newest ts=${s.maxTs}, hasCrop=${s.maxTsHasCrop}; ${recordCount} total)`,
              );
            }
            // The device's own station answered without a cover for it: its records live there and nowhere
            // else, so reading the other stations would only wait out the ones that never answer.
            if (stationSn === ownStation && answered) {
              ctx.eventLog?.(`local refresh: ${sn} — no local cover found on its station ${ownStation}`);
              return false;
            }
            continue; // this device isn't on this station — try the next
          }
          const filePath = entry.path;
          const crop = filePath.split("/").pop();
          if (newerThan > 0 && entry.ts > 0 && entry.ts <= newerThan) {
            ctx.eventLog?.(
              `local refresh: ${sn} — newest cover is from record ts=${entry.ts}, not newer than ts=${newerThan} ` +
                `known when the detection arrived; not taken [crop=${crop} of ${recordCount} recs]`,
            );
            return false;
          }
          const data = await fetchImage(session, filePath, accountId, p2pDidOf(devs, stationSn));
          if (!data) {
            ctx.eventLog?.(`local refresh: ${sn} — cover fetch returned no image (crop=${crop})`);
            return false;
          }
          noteFetched(entry.rec, filePath);
          if (persistIfChanged(sn, data)) {
            ctx.eventLog?.(
              `local refresh: ${sn} → last-event image updated (${data.length}B, local) ` +
                `[ts=${entry.ts} crop=${crop} of ${recordCount} recs]`,
            );
            return true;
          }
          ctx.eventLog?.(
            `local refresh: ${sn} — cover unchanged (${data.length}B) [ts=${entry.ts} crop=${crop} of ${recordCount} recs]`,
          );
          // One-shot structure dump on the failing path: the picked record's field names + a truncated
          // JSON, so we can find the REAL per-event crop-path field and timestamp (crop_hb3_path here is a
          // generic rolling "snapshort.jpg" and start_time reads 0). Trimmed to keep the log sane.
          try {
            const rec = entry.rec ?? {};
            const keys = Object.keys(rec).join(",");
            const pkeys = Object.keys(rec.payload ?? {}).join(",");
            ctx.eventLog?.(`local refresh: ${sn} — record keys=[${keys}] payload=[${pkeys}]`);
            ctx.eventLog?.(`local refresh: ${sn} — record sample=${JSON.stringify(rec).slice(0, 700)}`);
          } catch {
            /* best-effort diagnostic */
          }
          return false;
        }
        ctx.eventLog?.(`local refresh: ${sn} — no local cover found on any connected station`);
        return false;
      } catch (e) {
        console.error(`[bridge] local refresh for ${sn} failed: ${e?.message ?? e}`);
        return false;
      }
    });
  }

  /**
   * Advance "Last event" from the SDK's PUSHED thumbnail (cloud `pic_url`) — the path a doorbell / cloud
   * camera uses (its P2P `history_record_info` returns nothing, so {@link refreshLastEventImageFor} can't
   * help it). `StoredImageCache` downloads the thumbnail lazily and emits no "ready" event, so right after
   * the push `snapshotStored()` is often still `pending`/`download-failed`; HA's immediate fetch then gets
   * the stale disk copy and never re-fetches. So we retry across a bounded window and persist+report the
   * moment a NEW image lands, letting the caller nudge HA. `not-observed`/`invalid-image` mean there is no
   * pushed thumbnail (a pure local-storage cam) — give up immediately and let the P2P path handle it.
   *
   * While the new thumbnail downloads, `snapshotStored()` keeps returning the PREVIOUS event's image rather
   * than `pending`. With `waitForNew` (a detection just arrived), bytes equal to the image persisted before
   * the call are that previous image, so we keep polling instead of taking them as the answer.
   */
  async function refreshStoredSnapshotFor(sn, { waitForNew = false } = {}) {
    // A retained thumbnail belongs to this detection only if it first appeared after the detection began
    // and is not the image already persisted then. One seen earlier is a previous event's, and on a
    // local-storage account the disk may hold a newer HomeBase cover, so it must not be persisted over it
    // (ha-eufy-sdk-bridge#97). The first-seen record is shared with /event-image, so an image HA's own
    // fetch saw (and persisted) between polls still counts as new.
    const since = Date.now();
    let before;
    try {
      before = fs.readFileSync(path.join(eventImageDir, `last-event-${sn}.jpg`));
    } catch {
      // nothing persisted yet
    }
    let cam;
    try {
      cam = (await eufy.getDevice(sn)).camera?.();
    } catch {
      return false;
    }
    if (!cam?.snapshotStored) return false;
    for (let i = 0; i < 12; i++) {
      // ~30s total (12 × 2.5s) — long enough for a slow cloud thumbnail download to land.
      let jpeg;
      try {
        jpeg = await cam.snapshotStored();
      } catch (e) {
        const reason = e?.reason ?? e?.message ?? e;
        if (reason !== "pending" && reason !== "download-failed") return false; // not-observed / invalid
        await sleep(2500);
        continue;
      }
      const seenAt = jpeg?.length ? storedThumbnailSeenAt(storedThumbSeen, sn, jpeg) : -1;
      if (seenAt >= since && !before?.equals(jpeg)) {
        persistIfChanged(sn, jpeg);
        ctx.eventLog?.(`stored snapshot: ${sn} → last-event image updated (${jpeg.length}B, push)`);
        return true;
      }
      if (!waitForNew) return false; // only an earlier event's thumbnail — nothing new to nudge about
      await sleep(2500); // still the previous event's image: its successor is downloading
    }
    ctx.eventLog?.(`stored snapshot: ${sn} — no push thumbnail landed in time`);
    return false;
  }

  /** Nudge HA to re-pull /event-image — the detection broadcast already fetched the (stale) image, so
   *  without this HA would not update until its next poll. */
  const nudge = (sn, changed) => {
    if (changed) ctx.broadcast?.({ event: "eventImageUpdated", deviceSn: sn });
  };

  // In-flight guard per device for the local-cover retry: a burst of pushes (auto-track fires many)
  // collapses to the one loop already running for that device.
  const pendingRefresh = new Set(); // sn
  /**
   * With `localCover: false` (EUFY_LOCAL_EVENT_REFRESH=0) only the pushed thumbnail is followed; the HomeBase
   * history is not read.
   */
  function onDetectionRefresh(sn, { localCover = true } = {}) {
    if (!sn) return;
    // Pushed cloud thumbnail: followed on EVERY detection, outside the guard. Each detection carries its
    // own thumbnail, and the local-cover loop below can run for minutes, so a guarded follow would leave
    // every detection inside that window showing the one before it. Nudge if it lands.
    void refreshStoredSnapshotFor(sn, { waitForNew: true }).then((changed) => nudge(sn, changed));
    if (!localCover || pendingRefresh.has(sn)) return;
    pendingRefresh.add(sn);
    // The newest record already read for this device belongs to an earlier event: the HomeBase writes this
    // detection's record seconds after the push. Only a cover from a newer record is taken (bridge #155).
    // 0 when no record has been read for the device yet, and then no cover is gated.
    const knownBefore = newestKnownRecord(sn);
    // On-HomeBase local cover (local-storage cams): RETRY across the escalating schedule until a fresh
    // image lands — the HomeBase writes the new crop a few seconds after the push, so a single early
    // query is exactly what leaves "Last event" one image behind. Stop at the first genuine change.
    void (async () => {
      try {
        // Fast escalating ramp for the common case, then a steady tail up to LOCAL_REFRESH_MAX_MS so a
        // late crop write is still caught without the user pressing "Refresh Last Event". Stop at the
        // first genuine change.
        let elapsed = 0;
        if (await readsOwnHistory(sn)) return await followOwnHistory(sn);
        for (let i = 0; elapsed < LOCAL_REFRESH_MAX_MS; i++) {
          const delay = i < LOCAL_REFRESH_SCHEDULE.length ? LOCAL_REFRESH_SCHEDULE[i] : LOCAL_REFRESH_TAIL_MS;
          await sleep(delay);
          elapsed += delay;
          if (await refreshLastEventImageFor(sn, { newerThan: knownBefore })) {
            nudge(sn, true);
            return;
          }
        }
        ctx.eventLog?.(
          `local refresh: ${sn} — no fresh crop after ${Math.round(elapsed / 1000)}s; ` +
            `will catch on the next detection (or press "Refresh Last Event")`,
        );
      } finally {
        pendingRefresh.delete(sn);
      }
    })();
  }

  /**
   * After a detection, look for its picture in the camera's own history. Stops at the first new one; the first
   * ever fetched can be an earlier event's, so then the remaining tries still run.
   */
  async function followOwnHistory(sn) {
    const known = hasBaseline(sn);
    for (const delay of OWN_HISTORY_SCHEDULE) {
      await sleep(delay);
      const changed = await refreshFromOwnHistory(sn);
      nudge(sn, changed);
      if (changed && known) return;
    }
  }

  /**
   * Force an immediate "Last event" image refresh for a device, bypassing the debounce/retry schedule —
   * runs both sources once, right now, and nudges HA if a fresh image lands. Backs the manual "Refresh
   * Last Event" control, and answers whether the image actually changed so the caller can report it.
   */
  async function forceRefreshEventImage(sn, { answerWithinMs = FORCE_REFRESH_ANSWER_MS } = {}) {
    if (!sn) return false;
    const work = Promise.all([
      refreshStoredSnapshotFor(sn).catch(() => false),
      readsOwnHistory(sn)
        .then((own) => (own ? refreshFromOwnHistory(sn) : refreshLastEventImageFor(sn)))
        .catch(() => false),
    ]).then(([stored, local]) => {
      const changed = Boolean(stored || local);
      nudge(sn, changed); // reaches HA even when the caller already had its answer
      ctx.eventLog?.(`force refresh: ${sn} → ${changed ? "image updated" : "no newer image available yet"}`);
      return changed;
    });
    let timer;
    const answer = new Promise((resolve) => {
      timer = setTimeout(() => {
        ctx.eventLog?.(`force refresh: ${sn} still running after ${answerWithinMs}ms — finishing in the background`);
        resolve(false);
      }, answerWithinMs);
    });
    try {
      return await Promise.race([work, answer]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Self-heal a stale "Last event" image when HA next fetches it. The on-detection retry
   * ({@link onDetectionRefresh}) gives up after {@link LOCAL_REFRESH_MAX_MS} if the HomeBase hasn't
   * written the crop yet (or a contended P2P session dropped the fetch); the crop then lands later and
   * the image sits stale until the next detection or a manual "Refresh Last Event". Calling this from the
   * `/event-image` route re-attempts the local cover in the BACKGROUND — the same query the button runs —
   * so a later fetch picks up the fresh image with no button press. Fire-and-forget: the HTTP response
   * still serves the current copy immediately; a genuinely-new image nudges HA to re-pull.
   *
   * Guards against churning the P2P session: it does nothing while an on-detection refresh
   * ({@link pendingRefresh}) or an earlier auto-heal is already in flight for this device, and it
   * self-throttles per device to at most one attempt per {@link AUTOHEAL_COOLDOWN_MS} (0 disables). Only the
   * local-cover path is retried, which is the one that gets stuck; a pushed-thumbnail (cloud) cam heals
   * through its own retry window.
   */
  const lastAutoHeal = new Map(); // sn -> ts of the last auto-heal attempt
  // Kept apart from pendingRefresh: this is a single attempt, so a detection that arrives during it must still
  // start its own retry loop. The DB lock keeps their cover queries from overlapping.
  const pendingAutoHeal = new Set(); // sn
  function autoHealEventImage(sn) {
    if (!sn || !AUTOHEAL_COOLDOWN_MS || pendingRefresh.has(sn) || pendingAutoHeal.has(sn)) return;
    const now = Date.now();
    if (now - (lastAutoHeal.get(sn) ?? 0) < AUTOHEAL_COOLDOWN_MS) return;
    lastAutoHeal.set(sn, now);
    pendingAutoHeal.add(sn);
    void refreshLastEventImageFor(sn)
      .then((changed) => nudge(sn, changed))
      .catch(() => {})
      .finally(() => pendingAutoHeal.delete(sn));
  }

  return {
    warmLastEventImages,
    refreshLastEventImageFor,
    refreshStoredSnapshotFor,
    onDetectionRefresh,
    forceRefreshEventImage,
    autoHealEventImage,
  };
}
