// The face-recognition roster warm-up: each connected HomeBase's `person_basic_info` table, merged into
// `ctx.state.faceNames`. Runs under the shared DB lock (see shared.mjs).
import { rosterEntry } from "../faces.mjs";

/** `warmFaceRoster` for one createWarmup; `faceNames` is `ctx.state.faceNames`, read once by the caller. */
export function createFaceRoster(ctx, { faceNames, withDbLock, awaitSessions }) {
  const { eufy } = ctx;

  /**
   * Build the face-recognition roster from each connected HomeBase's own `person_basic_info` table, read by
   * the SDK (`getStationFaces`). Faces are account-wide, so every station's rows merge into one map. Runs
   * under the DB lock: the SDK's read shares the session's `dbChunk` stream with the history reads here.
   * A station that fails just contributes nothing, and `personDetected` falls back to Unknown for its ids.
   */
  async function warmFaceRoster() {
    return withDbLock(async () => {
      for (const [stationSn] of await awaitSessions()) {
        try {
          let added = 0;
          for (const row of await eufy.getStationFaces(stationSn)) {
            const entry = rosterEntry(row);
            if (!entry) continue;
            if (!faceNames.has(entry[0])) added++;
            faceNames.set(...entry);
          }
          if (added) console.log(`[bridge] face roster: +${added} person(s) (${faceNames.size} total)`);
        } catch (e) {
          console.error(`[bridge] face roster from ${stationSn} failed: ${e?.message ?? e}`);
        }
      }
    });
  }

  return warmFaceRoster;
}
