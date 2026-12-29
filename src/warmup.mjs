// Startup warm-ups + the on-detection "Last event" image refresh, all reading the on-HomeBase P2P
// database. Best-effort: any failure just leaves the relevant cache smaller / the image stale. Every
// DB read here shares the session's single `dbChunk`/`image` stream, so they MUST NOT overlap — a
// shared lock (`withDbLock`) serialises the face-roster warm, the boot image warm, and every live
// refresh into one at-a-time queue. Kicked off the boot critical path (they don't gate `ready`).
//
// The pieces live under ./event-image/: shared.mjs (the DB lock + session helpers), station-reads.mjs
// (the history_record_info / latest-info reads), cover-store.mjs (fetching + storing a cover image),
// refresh.mjs (when "Last event" is refreshed) and face-roster.mjs. createWarmup builds each one once and
// hands it the state it shares with the others.
import { createDbLock, createSessionHelpers } from "./event-image/shared.mjs";
import { createCoverStore } from "./event-image/cover-store.mjs";
import { createStationReads } from "./event-image/station-reads.mjs";
import { createFaceRoster } from "./event-image/face-roster.mjs";
import { createRefresh } from "./event-image/refresh.mjs";

export function createWarmup(ctx) {
  const { eufy } = ctx;
  const { faceNames } = ctx.state;
  const flags = ctx.state.flags ?? {};
  const coverStore = createCoverStore(ctx, { flags });
  const storedThumbSeen = ctx.state.storedThumbSeen ?? new Map();

  const withDbLock = createDbLock();
  const sessions = createSessionHelpers(eufy);
  const stationReads = createStationReads(ctx, { withDbLock, ...sessions });
  const warmFaceRoster = createFaceRoster(ctx, { faceNames, withDbLock, awaitSessions: sessions.awaitSessions });
  const { latestTriggerType } = stationReads;
  const {
    warmLastEventImages,
    refreshLastEventImageFor,
    refreshStoredSnapshotFor,
    onDetectionRefresh,
    forceRefreshEventImage,
    autoHealEventImage,
  } = createRefresh(ctx, { storedThumbSeen, withDbLock, ...sessions, ...stationReads, ...coverStore });

  // EUFY_LOCAL_EVENT_REFRESH=0 (bridge #139): skip the HomeBase/local-storage P2P reads for an account
  // where they return nothing but still hammer the camera — the on-detection cover refresh, the startup
  // face-roster + last-event warm-ups, and the /event-image auto-heal. The push-thumbnail path
  // (refreshStoredSnapshotFor, which a detection still follows), explicit /event-image force
  // (forceRefreshEventImage) and live streaming are untouched.
  const localEventRefresh = ctx.cfg?.localEventRefresh !== false; // EUFY_LOCAL_EVENT_REFRESH, from loadConfig().cfg
  const noop = () => {};
  const pushThumbnailOnly = (sn) => onDetectionRefresh(sn, { localCover: false });
  const noopAsync = async () => {};
  return {
    warmFaceRoster: localEventRefresh ? warmFaceRoster : noopAsync,
    warmLastEventImages: localEventRefresh ? warmLastEventImages : noopAsync,
    refreshLastEventImageFor,
    refreshStoredSnapshotFor,
    onDetectionRefresh: localEventRefresh ? onDetectionRefresh : pushThumbnailOnly,
    forceRefreshEventImage,
    autoHealEventImage: localEventRefresh ? autoHealEventImage : noop,
    latestTriggerType,
    withDbLock,
  };
}
