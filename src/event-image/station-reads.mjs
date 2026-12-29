// Reading a station's event records over P2P: the direct `history_record_info` table read, the latest-info
// fallback, and the per-station bookkeeping that decides which of the two a station is asked. Every read
// here runs on the session's shared `dbChunk` stream, so callers hold the DB lock.
import fs from "node:fs";
import path from "node:path";
import { firstJsonObject } from "../faces.mjs";
import { createStationSilenceGuard } from "../station-silence.mjs";
import { sleep } from "./shared.mjs";

// A station that has answered the direct read and then leaves this many in a row unanswered, on a session
// that still reports itself connected, has its P2P session reopened; if it stays silent for as many again,
// the bridge exits for a clean restart (see station-silence.mjs). Env-tunable, 0 disables.
const SILENT_READS = Number(process.env.EVENT_IMAGE_SILENT_READS ?? 3);
// A station that has never answered the direct read and leaves DIRECT_READ_MAX_UNANSWERED of them in a row
// unanswered (a HomeBase 2 answers none) is asked latest-info without the direct read first, which saves the
// ~14 s each unanswered read waits. The direct read is sent to it again once every DIRECT_READ_RETRY_MS, and
// a station that answers it is read the direct way from then on. Env-tunable.
const DIRECT_READ_MAX_UNANSWERED = 2;
const DIRECT_READ_RETRY_MS = Number(process.env.EVENT_IMAGE_DIRECT_READ_RETRY_MS) || 10 * 60_000;

/**
 * The on-HomeBase per-event crop path for a `history_record_info` record.
 *
 * On HomeBase-3 local storage the record has NO dedicated crop field — only a bare `thumb_path`
 * ("snapshort.jpg") that resolves to one generic rolling image (so bytes never change), plus a
 * `storage_path` = the event's recording under a per-event directory
 * (…/<yyyymmddHHMMSS>/<…>.zxvid). The event still lives beside the video, so we join the recording's
 * DIRECTORY with the thumb filename → a path that's unique per event and actually advances. Absolute
 * crop fields (other firmwares) are used as-is; a bare thumb with no storage_path is the last resort.
 */
function cropPathOf(rec) {
  const pl = rec?.payload ?? rec;
  const absolute = pl?.crop_hb3_path || pl?.crop_path || pl?.pic_path;
  if (typeof absolute === "string" && absolute.startsWith("/")) return absolute;

  const thumb = pl?.thumb_path || pl?.thumbnail_path || absolute;
  if (typeof thumb !== "string" || !thumb) return undefined;
  if (thumb.startsWith("/")) return thumb; // already a full path
  const storage = pl?.storage_path;
  if (typeof storage === "string" && storage.includes("/")) {
    const dir = storage.slice(0, storage.lastIndexOf("/"));
    if (dir) return `${dir}/${thumb}`; // per-event dir + thumb filename
  }
  return thumb; // bare filename fallback (generic, but better than nothing)
}

/** Recency key for a history record; higher = newer. `record_id` is monotonic per event; fall back to
 * the `start_time`/`end_time` datetime string (epoch ms). 0 only when the firmware gives us nothing. */
function recordTime(rec) {
  const pl = rec?.payload ?? rec;
  const rid = Number(pl?.record_id ?? rec?.record_id);
  if (Number.isFinite(rid) && rid > 0) return rid;
  const t = Date.parse(pl?.start_time ?? pl?.end_time ?? pl?.create_time ?? "");
  return Number.isFinite(t) ? t : 0;
}

/**
 * The newest cover per device in `records`, as `{ covers, recordCount, seen }`.
 *
 * Keep the newest record per device (max start_time), then take its crop path. Ties (or a firmware
 * that omits start_time) fall back to last-wins, matching the old behaviour for that degenerate case.
 * Also track, per device, how many records mention it and the newest ts seen even when it has no crop
 * — so a stale/"unchanged" cover can be told apart from a newer record we skipped for lacking a crop.
 */
function coversOf(records) {
  const newest = new Map(); // device_sn -> { ts, path }
  const seen = new Map(); // device_sn -> { count, maxTs, maxTsHasCrop }
  for (const rec of records) {
    const dsn = rec?.device_sn;
    if (!dsn) continue;
    const ts = recordTime(rec);
    const p = cropPathOf(rec);
    const s = seen.get(dsn) ?? { count: 0, maxTs: -1, maxTsHasCrop: false, maxTsTrigger: undefined };
    s.count += 1;
    if (ts > s.maxTs) {
      s.maxTs = ts;
      s.maxTsHasCrop = Boolean(p);
      // trigger_type on the newest record classifies it on HB3 (2=motion, 4=person). Kept even for a
      // crop-less record (a person recording the station mode didn't push still carries it).
      const tt = Number(rec?.trigger_type ?? rec?.payload?.trigger_type);
      s.maxTsTrigger = Number.isFinite(tt) ? tt : undefined;
    }
    seen.set(dsn, s);
    if (!p) continue;
    const cur = newest.get(dsn);
    if (!cur || ts >= cur.ts) newest.set(dsn, { ts, path: p, rec });
  }
  return { covers: newest, recordCount: records.length, seen };
}

/**
 * The station reads for one createWarmup, with their per-station bookkeeping (direct-read answered /
 * unanswered, latest-info seen paths and silence) and the station-silence guard. `shared` supplies the DB
 * lock and session helpers, used by {@link latestTriggerType}.
 */
export function createStationReads(ctx, { withDbLock, stationSessions, accountIdOf }) {
  const { eufy, eventImageDir } = ctx;

  // Standard "read the whole table" query the app uses (inner cmd 10000). We only need the newest few
  // rows, so `count` is modest — but ordering isn't guaranteed, so we still sort by `start_time` below.
  // Kept small (50): the direct read spans many P2P datagrams, and a big response often didn't finish
  // reassembling before we parsed it, which returned no records ("no local cover found") intermittently.
  const HISTORY_TABLE_QUERY = {
    count: 50,
    start_date: "",
    end_date: "",
    start_id: 0,
    end_id: 1,
    flag: 0,
    need_ai: 1,
    res_unzip: 1,
    update_time: "0",
    start_time: "0",
    alarm_id: "",
  };

  // Stations that have answered the direct read at least once. A station that never has (a HomeBase 2
  // sends nothing back to 10000 on either channel) falls back to the latest-info query, as does one that
  // answers with zero rows, so a station whose direct read merely dropped once never swaps to the older form.
  const directReadAnswered = new Set();
  // Per station that has never answered the direct read: how many in a row went unanswered on a connected
  // session, and when the last one was sent.
  const directReadUnanswered = new Map();
  const directReadAskedAt = new Map();

  /** Whether the direct read is skipped for this station now (see DIRECT_READ_MAX_UNANSWERED). */
  function directReadSkipped(stationSn) {
    if (!stationSn || directReadAnswered.has(stationSn)) return false;
    if ((directReadUnanswered.get(stationSn) ?? 0) < DIRECT_READ_MAX_UNANSWERED) return false;
    return Date.now() - (directReadAskedAt.get(stationSn) ?? 0) < DIRECT_READ_RETRY_MS;
  }
  // Per device, the latest-info crop path last seen, and per station, how many latest-info queries in a
  // row went unanswered. One that has answered keeps being asked: a T8200 can miss three in a row and
  // answer the next. One that has not is asked at most every LATEST_INFO_RETRY_MS after three misses, never
  // given up on: a T8200 silent for a while after the bridge (or the camera) restarts answers again later,
  // and a station that never answers costs one read per interval.
  const latestInfoPath = new Map();
  const latestInfoSilent = new Map();
  const latestInfoAnswered = new Set();
  const latestInfoAskedAt = new Map();
  const LATEST_INFO_MAX_SILENT = 3;
  const LATEST_INFO_RETRY_MS = Number(process.env.EVENT_IMAGE_LATEST_INFO_RETRY_MS) || 10 * 60_000;
  // Per device, the greatest recordTime() of any record a read has returned, with or without a crop. A
  // latest-info entry carries no record_id or start_time (recordTime 0) and is not counted.
  const newestRecordTs = new Map();

  const silenceGuard = createStationSilenceGuard({
    threshold: Number.isFinite(SILENT_READS) ? SILENT_READS : 3,
    recycle: async (stationSn) => {
      await eufy.getP2pSessions().get(stationSn)?.close();
      await eufy.connectStation(stationSn);
      console.log(`[bridge] station ${stationSn} connection reopened`);
    },
    restart: () => process.exit(1),
    log: (message) => console.error(message),
  });

  /** Whether a station silent on the direct read should be asked latest-info now. */
  function latestInfoDue(stationSn) {
    if (latestInfoAnswered.has(stationSn) || (latestInfoSilent.get(stationSn) ?? 0) < LATEST_INFO_MAX_SILENT)
      return true;
    return Date.now() - (latestInfoAskedAt.get(stationSn) ?? 0) >= LATEST_INFO_RETRY_MS;
  }

  /**
   * The latest-info query (inner cmd **10013**, mChannel **0**), as eufy-security-client sends it. It
   * answers one entry per device, `{device_sn, payload: {crop_hb3_path, event_count}}`, where the direct
   * read answers nothing at all.
   *
   * The crop it names may be a cached "latest" that does not advance with new events, so a device's path
   * is taken only when it differs from the last one seen, where a taken path counts as seen once its
   * image is fetched (so a failed fetch is retried); the first one is taken only when no image is on disk
   * yet. A path that never changes is therefore never persisted over a
   * newer image. Each entry is logged with its `event_count`, so a log shows whether the path advances.
   * Answers `{ taken, notTaken }`, where `taken` holds the records taken and `notTaken` maps each listed
   * device whose crop was not taken to why ("unchanged", "first seen"), or `undefined` when the station sent
   * no reply. Caller must hold the DB lock.
   */
  async function queryLatestInfoCovers(session, accountId, stationSn) {
    let chunk = "";
    const onChunk = ({ text }) => (chunk += text);
    session.on("dbChunk", onChunk);
    let obj;
    try {
      latestInfoAskedAt.set(stationSn, Date.now());
      session.queryDatabase("history_record_info", { accountId, innerCmd: 10013, channel: 0 });
      for (let i = 0; i < 20 && !Array.isArray(obj?.data); i++) {
        await sleep(200);
        obj = firstJsonObject(chunk);
      }
    } finally {
      session.off?.("dbChunk", onChunk);
    }

    const entries = Array.isArray(obj?.data) ? obj.data : undefined;
    if (!entries) {
      if (!latestInfoAnswered.has(stationSn))
        latestInfoSilent.set(stationSn, (latestInfoSilent.get(stationSn) ?? 0) + 1);
      return undefined;
    }
    latestInfoSilent.delete(stationSn);
    latestInfoAnswered.add(stationSn);
    const taken = [];
    const notTaken = new Map();
    for (const rec of entries) {
      const dsn = rec?.device_sn;
      const p = cropPathOf(rec);
      if (!dsn || !p) continue;
      const prev = latestInfoPath.get(dsn);
      const take = prev === undefined ? !fs.existsSync(path.join(eventImageDir, `last-event-${dsn}.jpg`)) : p !== prev;
      if (!take) latestInfoPath.set(dsn, p); // a taken path counts as seen once its image is fetched
      ctx.eventLog?.(
        `latest-info: ${dsn} event_count=${rec.payload?.event_count} crop=${p.split("/").pop()} ` +
          `(${prev === undefined ? "first seen" : p === prev ? "unchanged" : "advanced"}${take ? ", taken" : ""})`,
      );
      if (take) taken.push({ ...rec, viaLatestInfo: true });
      else notTaken.set(dsn, prev === undefined ? "first seen" : "unchanged");
    }
    return { taken, notTaken };
  }

  /** Mark a latest-info crop as seen once its image has been fetched. */
  function noteFetched(rec, filePath) {
    if (rec?.viaLatestInfo) latestInfoPath.set(rec.device_sn, filePath);
  }

  /**
   * Query each device's LATEST event cover over P2P and return `device_sn -> on-HomeBase cover path`
   * (the plain-JPEG crop the /event-image serves).
   *
   * Uses the DIRECT table read of `history_record_info` (inner cmd **10000**, mChannel **255** — the
   * station channel), NOT the old `10013`. Per the reversed P2P catalog (eufy-mega docs/p2p/faces.md)
   * 10013 is only a "sync/poke" that returns a cached "latest" snapshot which never advances as new
   * events complete — which is why the crop came back byte-identical run-to-run and "Last event" never
   * moved; ch0 also returns nothing on a HomeBase (DB reads live on 255). We then pick, per device, the
   * record with the greatest `start_time` and use its crop path.
   *
   * A station that has never answered the direct read is asked {@link queryLatestInfoCovers} instead
   * when this one comes back empty.
   *
   * Sent twice (the first can be dropped during handshake). Caller must hold the DB lock.
   *
   * `answered` says whether the station replied at all (to the direct read, or to latest-info), so a caller
   * can tell a station that has no record for a device from one that said nothing. `notTaken` maps a device
   * latest-info listed without a crop taken to why (see {@link queryLatestInfoCovers}).
   *
   * A station that has never answered the direct read and left the last DIRECT_READ_MAX_UNANSWERED unanswered
   * is not sent it (see {@link directReadSkipped}), only latest-info.
   */
  async function queryStationCovers(session, accountId, stationSn) {
    if (directReadSkipped(stationSn)) return coversFromLatestInfo(session, accountId, stationSn);
    let chunk = "";
    const onChunk = ({ text }) => (chunk += text);
    session.on("dbChunk", onChunk);
    const send = () =>
      session.isConnected &&
      session.queryDatabase("history_record_info", { accountId, innerCmd: 10000, query: HISTORY_TABLE_QUERY });
    let parsed, resend;
    try {
      send();
      // The resend can land after this read has finished and the caller has released the DB lock, while the
      // next read holds the station. `queryDatabase` then throws "already reading a table", and a throw in a
      // timer callback is uncaught and exits the process. So the timer is cleared when the poll ends, and a
      // resend that still collides is dropped: it only repeats a read that is already in flight.
      resend = setTimeout(() => {
        try {
          send();
        } catch (err) {
          ctx.dbg?.(`history query resend to ${stationSn ?? "station"} skipped: ${err?.message ?? err}`);
        }
      }, 1500);

      // Poll for a FULLY-reassembled response rather than parsing once after a fixed wait: the direct read
      // can span many datagrams, and a fixed 6s window frequently closed mid-reassembly → `firstJsonObject`
      // returned nothing → "no local cover found" even though the cover existed. Exit as soon as we have a
      // parseable object carrying `data[]`; give it up to ~14s (the resend lands at 1.5s).
      for (let i = 0; i < 70; i++) {
        await sleep(200);
        const obj = firstJsonObject(chunk);
        if (obj && Array.isArray(obj.data) && obj.data.length) {
          parsed = obj;
          break;
        }
      }
    } finally {
      clearTimeout(resend);
      session.off?.("dbChunk", onChunk);
    }

    let records = parsed?.data ?? firstJsonObject(chunk)?.data ?? [];
    let received = `raw ${chunk.length}B received`;
    let answered = chunk.length > 0;
    let notTaken;
    const answeredBefore = directReadAnswered.has(stationSn);
    if (chunk.length) {
      directReadAnswered.add(stationSn);
      directReadUnanswered.delete(stationSn);
      directReadAskedAt.delete(stationSn);
    } else if (stationSn && !answeredBefore && session.isConnected) {
      const unanswered = (directReadUnanswered.get(stationSn) ?? 0) + 1;
      directReadUnanswered.set(stationSn, unanswered);
      directReadAskedAt.set(stationSn, Date.now());
      if (unanswered === DIRECT_READ_MAX_UNANSWERED) {
        ctx.eventLog?.(
          `history query: ${stationSn} left ${unanswered} direct reads in a row unanswered; asking it latest-info ` +
            `only, and the direct read again every ${Math.round(DIRECT_READ_RETRY_MS / 60_000)} min`,
        );
      }
    }
    // A HomeBase 3 answers the direct read with today's rows only, so a day without events reads as zero rows.
    const answeredEmpty = !records.length && firstJsonObject(chunk)?.mIntRet === 0;
    if ((answeredEmpty || !directReadAnswered.has(stationSn)) && latestInfoDue(stationSn)) {
      const latest = await queryLatestInfoCovers(session, accountId, stationSn);
      if (latest) [records, received, answered, notTaken] = [latest.taken, undefined, true, latest.notTaken];
      else received += "; latest-info unanswered too";
    }
    if (!records.length && received) {
      // Diagnostic: distinguish "response never arrived" (chunk empty) from "arrived but unparseable /
      // no data" (chunk large) so a recurring failure points straight at transport vs shape. The station is
      // named: a refresh reads several stations in turn, and one that never answers this read (a HomeBase 2,
      // a standalone camera) otherwise looks the same as the device's own station going quiet.
      ctx.eventLog?.(`history query: no records parsed (${received})${stationSn ? ` from ${stationSn}` : ""}`);
    }
    // A read lost because the session itself dropped is the SDK's to recover, so only reads on a session
    // that still reports itself up are counted. Nothing is counted while a camera streams, so the reopen
    // never cuts off a live view.
    if (chunk.length || (session.isConnected && !ctx.state.streaming?.size)) {
      await silenceGuard.noteRead(stationSn, { answered: chunk.length > 0, answeredBefore });
    }
    const result = coversOf(records);
    for (const [dsn, { maxTs }] of result.seen) {
      if (maxTs > (newestRecordTs.get(dsn) ?? 0)) newestRecordTs.set(dsn, maxTs);
    }
    return { ...result, answered, notTaken };
  }

  /** The greatest recordTime() read so far for a device's records, or 0 when none has been read. */
  function newestKnownRecord(sn) {
    return newestRecordTs.get(sn) ?? 0;
  }

  /** {@link queryStationCovers} for a station whose direct read is skipped: latest-info alone, when due. */
  async function coversFromLatestInfo(session, accountId, stationSn) {
    const due = latestInfoDue(stationSn);
    const latest = due ? await queryLatestInfoCovers(session, accountId, stationSn) : undefined;
    if (!latest) {
      ctx.eventLog?.(
        `history query: no records parsed (direct read skipped; latest-info ${due ? "unanswered" : "not due"}) ` +
          `from ${stationSn}`,
      );
    }
    return { ...coversOf(latest?.taken ?? []), answered: Boolean(latest), notTaken: latest?.notTaken };
  }

  /**
   * The `trigger_type` of a device's freshest `history_record_info` record, across its connected
   * station(s), or `undefined` if nothing readable. Used by the night-vision person upgrade (#35): on
   * HomeBase 3, `2` = motion recording, `4` = person recording. Reuses the cover-refresh DB read and is
   * serialised against it.
   */
  function latestTriggerType(sn) {
    return withDbLock(async () => {
      if (!sn) return undefined;
      try {
        const sessions = stationSessions();
        if (!sessions.size) return undefined;
        const devs = await eufy.getDevices();
        const accountId = await accountIdOf(devs);
        let best = { ts: -1, trigger: undefined };
        for (const [, session] of sessions) {
          if (!session.isConnected) continue;
          const { seen } = await queryStationCovers(session, accountId);
          const s = seen?.get(sn);
          if (s && s.maxTs > best.ts) best = { ts: s.maxTs, trigger: s.maxTsTrigger };
        }
        return best.trigger;
      } catch (e) {
        console.error(`[bridge] latestTriggerType for ${sn} failed: ${e?.message ?? e}`);
        return undefined;
      }
    });
  }

  return { queryStationCovers, noteFetched, latestTriggerType, newestKnownRecord };
}
