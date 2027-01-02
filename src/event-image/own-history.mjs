// "Last event" for a camera that is its own station and is reached over WebRTC (a standalone C31 doorbell). It has
// no P2P session for station-reads.mjs to query, so its stored events and their pictures are read through the SDK.
import { hasRtcHistoryRoute, localHistoryDay } from "../motion-history.mjs";
import { cropPathOf } from "./station-reads.mjs";

// Each try reaches the camera itself, which wakes a battery one, so there are few: the event is usually stored by
// the first, and the later ones catch a slow write. Waits between tries, in ms.
export const OWN_HISTORY_SCHEDULE = [5000, 15000, 40000];
const DAY_MS = 24 * 60 * 60_000;
const READ_MS = 45_000;
const PAGE_MS = 6000;
const IMAGE_MS = 15_000;

/** The row's `start_time` as a sortable number (yyyyMMddHHmmss), or 0. */
const startOf = (row) => Number(String(row?.start_time ?? "").replace(/\D/g, "")) || 0;

/** The newest row of `sn` that names a picture by its full path, as `{ at, path }`, or undefined. */
function newestPicture(rows, sn) {
  let best;
  for (const raw of rows) {
    const row = raw?.payload ?? raw;
    if (row?.device_sn !== sn) continue;
    const path = cropPathOf(row);
    const at = startOf(row);
    if (path?.startsWith("/") && (!best || at > best.at)) best = { at, path };
  }
  return best;
}

export function createOwnHistory(ctx, { decodeCover, persistIfChanged, p2pDidOf }) {
  const { eufy } = ctx;
  const taken = new Map(); // sn -> start of the newest event whose picture was fetched
  const running = new Map(); // sn -> the read under way, which a second caller shares

  /** Whether `sn` is read this way. False when that cannot be told, which leaves it to the P2P path. */
  async function readsOwnHistory(sn) {
    if (typeof eufy.readStationHistory !== "function" || typeof eufy.readStationImage !== "function") return false;
    try {
      const own = (await eufy.getDevices()).find((d) => d.sn === sn)?.stationSn;
      return own === sn && (await hasRtcHistoryRoute(eufy, sn));
    } catch {
      return false;
    }
  }

  /** The newest stored picture of `sn` from today, else from yesterday. */
  async function findPicture(sn) {
    for (const ago of [0, DAY_MS]) {
      const day = localHistoryDay(Date.now() - ago);
      const rows = await eufy.readStationHistory(sn, day, { timeoutMs: PAGE_MS, signal: AbortSignal.timeout(READ_MS) });
      const found = newestPicture(rows, sn);
      if (found) return found;
      const first = rows[0]?.payload ?? rows[0];
      ctx.eventLog?.(
        `own history: ${sn} — no picture named in the ${rows.length} event(s) of ${day}` +
          (first ? ` (fields: ${Object.keys(first).join(",")})` : ""),
      );
    }
    return undefined;
  }

  async function read(sn) {
    try {
      const found = await findPicture(sn);
      if (!found) return false;
      if (found.at && found.at <= (taken.get(sn) ?? 0)) {
        ctx.eventLog?.(`own history: ${sn} — no event newer than ${found.at} stored yet`);
        return false;
      }
      const name = found.path.split("/").pop();
      const reply = await eufy.readStationImage(sn, found.path, { timeoutMs: IMAGE_MS });
      const jpeg = await decodeCover(reply, name, p2pDidOf(await eufy.getDevices(), sn));
      if (!jpeg) return false;
      taken.set(sn, found.at);
      const changed = persistIfChanged(sn, jpeg);
      ctx.eventLog?.(
        `own history: ${sn} → picture of event ${found.at} ${changed ? "saved" : "unchanged"} (${jpeg.length}B)`,
      );
      return changed;
    } catch (e) {
      ctx.eventLog?.(`own history: ${sn} — read failed: ${e?.message ?? e}`);
      return false;
    }
  }

  /** Fetch the newest stored picture of `sn` into last-event-<sn>.jpg; whether the image changed. */
  function refreshFromOwnHistory(sn) {
    let job = running.get(sn);
    if (!job) {
      job = read(sn).finally(() => running.delete(sn));
      running.set(sn, job);
    }
    return job;
  }

  /** Whether an event's picture was fetched for `sn` before, so a changed image is known to be a newer event's. */
  const hasBaseline = (sn) => taken.has(sn);

  return { readsOwnHistory, refreshFromOwnHistory, hasBaseline };
}
