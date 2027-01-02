// The recordings a HomeBase 3 keeps for each camera. The station lists them in its own
// `history_record_info` table, which its direct read answers with the current day's rows only;
// `downloadRecording` fetches one by name over the station's P2P session without waking the camera, and
// the bundled ffmpeg muxes it into an mp4 (see clip.mjs). Older recordings stay downloadable by name until
// the station's storage rolls over (about two weeks on a HomeBase 3), and `readStationHistory` lists them
// one day at a time, on an SDK that has it.
//
//   GET /recordings/<sn>          today's recordings for a camera, newest first, as JSON
//   GET /recordings/<sn>?day=YYYY-MM-DD   that day's, the same way
//   GET /recording/<sn>/<name>    one recording, as an mp4
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { muxMp4 } from "./clip.mjs";

/** A recording's name: its station-local stamp, which a HomeBase 2 can prefix with the codec (`h264_`, `h265_`). */
const NAME = /^(?:h26[45]_)?\d{14}$/;

/** The `yyyyMMddHHmmss` a recording's name ends with. */
const stampOf = (name) => name.slice(-14);

/**
 * A HomeBase 3 `storage_path`: `/zx/<volume>/CameraNN/<yyyyMM>/<name>/<name>.zxvideo`. The volume is
 * `emmcdata` (internal storage) or `hdd_dataN` (an installed drive); the SDK checks the path again against
 * the camera's channel and the recording name before it asks the station for it.
 */
const HB3_STORAGE_PATH = /^\/zx\/(?:emmcdata|hdd_data\d{1,2})\/Camera\d{2}\/\d{6}\/(\d{14})\/\1\.zxvideo$/;

/**
 * A HomeBase 3 path on an installed drive. Only these are handed to the SDK: on internal storage the SDK builds
 * the same `/zx/emmcdata/...` path itself, so a station without a drive is asked exactly as before.
 */
export const onDrive = (storagePath) =>
  typeof storagePath === "string" && HB3_STORAGE_PATH.test(storagePath) && !storagePath.startsWith("/zx/emmcdata/");

/** The folder a HomeBase 3 keeps one camera's recordings in (`/zx/<volume>/CameraNN`), from one of its paths. */
/** How long a station's snapshot serves downloads before its list is read again. */
export const SNAPSHOT_MS = 5 * 60_000;

/** How long an earlier day's list is served again without asking the station. */
export const DAY_LIST_MS = 30 * 60_000;
/** The bound on reading one day, all of its pages included. */
const DAY_READ_MS = 3 * 60_000;

/** True for a `YYYY-MM-DD` that is on the calendar. */
function isDay(day) {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day) : undefined;
  return !!at?.getTime() && at.toISOString().slice(0, 10) === day;
}

/** The `YYYY-MM-DD` it is now in the zone `±HHMM` a station's rows name, or undefined without one. */
function todayIn(zone) {
  const z = /^([+-])(\d{2})(\d{2})$/.exec(zone ?? "");
  if (!z) return undefined;
  const offsetMs = (z[1] === "-" ? -1 : 1) * (+z[2] * 60 + +z[3]) * 60_000;
  return new Date(Date.now() + offsetMs).toISOString().slice(0, 10);
}

const cameraDirOf = (storagePath) => storagePath.split("/").slice(0, 4).join("/");

/** A `YYYY-MM-DD HH:MM:SS` station-local time and its `±HHMM` zone as a Date, else undefined. */
export function stationTime(local, zone) {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(local ?? "");
  const z = /^([+-]\d{2})(\d{2})$/.exec(zone ?? "");
  if (!m || !z) return undefined;
  const at = new Date(`${m[1]}T${m[2]}${z[1]}:${z[2]}`);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** The station-local `yyyyMMddHHmmss` a recording is named for, in its row's zone, as a Date. */
export function stampTime(stamp, zone) {
  const s = String(stamp);
  return stationTime(
    `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`,
    zone,
  );
}

/**
 * One `history_record_info` row as a recording, or undefined for a row that stored no video (a lock or
 * doorbell event without a clip). `name` is what `downloadRecording` takes; `cipherId` resolves a cipher
 * id above 24 bits through its low byte, as the SDK's guide derives it.
 */
export function recordingOf(row) {
  const r = row?.payload ?? row;
  const name = r?.storage_path ? path.posix.parse(r.storage_path).name : undefined;
  if (!r?.device_sn || !NAME.test(name ?? "") || !(r.frame_num > 0)) return undefined;
  const cipher = Number(r.cipher_id) || 0;
  return {
    deviceSn: r.device_sn,
    name,
    cipherId: cipher > 0xffffff ? cipher & 0xff : cipher,
    start: stampTime(stampOf(name), r.time_zone) ?? stationTime(r.start_time, r.time_zone),
    end: stationTime(r.end_time, r.time_zone),
    frames: r.frame_num,
    trigger: r.trigger_type,
    storagePath: onDrive(r.storage_path) ? r.storage_path : undefined,
  };
}

/** Recordings by camera serial, each name once, newest first. */
function byCameraOf(recs) {
  const byCamera = new Map();
  for (const rec of recs) {
    const list = byCamera.get(rec.deviceSn) ?? [];
    if (!list.some((r) => r.name === rec.name)) list.push(rec);
    byCamera.set(rec.deviceSn, list);
  }
  for (const list of byCamera.values()) list.sort((a, b) => stampOf(b.name).localeCompare(stampOf(a.name)));
  return byCamera;
}

/** The JSON a recording is listed as. */
const listed = (rec) => ({
  name: rec.name,
  cipherId: rec.cipherId,
  start: rec.start?.toISOString(),
  end: rec.end?.toISOString(),
  frames: rec.frames,
  trigger: rec.trigger,
});

export function createRecordings(ctx) {
  const { eufy } = ctx;
  const mux = ctx.muxClip ?? muxMp4;
  const log = (...a) => ctx.eventLog?.(...a);
  /**
   * Per station, the snapshot its latest list left: `paths` maps `${sn}/${name}` of every listed recording to
   * its drive path, or null on internal storage; `dirs` maps a camera to the drive folder its newest row
   * named, or null when that row was on internal storage (a camera with no row in the list keeps its entry);
   * `zone` is the `±HHMM` its newest recording's row named, kept while a list names none; `at` is when the
   * list was read.
   */
  const snapshots = new Map();
  /** Per station, the list read in progress, shared by every caller. */
  const reads = new Map();
  /** Per `${station}/${day}`, an earlier day's list as `{ at, list }`, `list` a promise shared by every caller. */
  const days = new Map();
  /**
   * Per station, where every recording of the earlier days listed so far is kept, as a snapshot's `paths`. Kept
   * past DAY_LIST_MS: a listed recording may be asked for later, and it stays where it was recorded.
   */
  const dayPaths = new Map();
  /** Per station, when a download last started a list read of its own. */
  const lookups = new Map();
  /**
   * Per camera, the newest recording found on internal storage after its guessed drive path held nothing:
   * a recording no newer than it is asked on internal storage first (it predates the drive).
   */
  const internalUpTo = new Map();

  /** The station holds no recording at the path asked for: it answered so, the path was sent and refused. */
  const heldNothing = (e) => e?.reason === "no-data" && /holds no recording/.test(e?.message ?? "");

  /** The camera's SDK handle when it offers stored recordings: `{ cam, device }`, or `{ status, error }`. */
  async function cameraOf(sn) {
    let device;
    try {
      device = await eufy.getDevice(sn);
    } catch (e) {
      return { status: 404, error: String(e?.message ?? e) };
    }
    const cam = device.camera?.();
    if (typeof cam?.downloadRecording !== "function")
      return { status: 404, error: "no stored recordings on this device" };
    return { cam, device };
  }

  /** The station serial a camera's recordings are listed by. */
  async function stationOf(sn, device) {
    const own = device?.stationSn ?? device?.raw?.station_sn;
    if (own) return own;
    const listed = (await eufy.getDevices()).find((d) => (d.sn ?? d.serialNumber) === sn);
    return listed?.stationSn ?? listed?.raw?.station_sn;
  }

  /**
   * Every recording a station lists today, by camera serial, newest first. Callers asking while a read of
   * the same station is in progress share it. The lists are shared too: read them, do not change them.
   */
  function stationRecordings(stationSn) {
    let pending = reads.get(stationSn);
    if (!pending) {
      pending = readStation(stationSn).finally(() => reads.delete(stationSn));
      reads.set(stationSn, pending);
    }
    return pending;
  }

  async function readStation(stationSn) {
    const read = () => eufy.readStationTable(stationSn, "history_record_info");
    const rows = await (ctx.withDbLock ? ctx.withDbLock(read) : read());
    const recs = [];
    const paths = new Map();
    const dirs = new Map(snapshots.get(stationSn)?.dirs);
    const newest = new Map();
    let onAnyDrive = false;
    let zone = snapshots.get(stationSn)?.zone;
    let zoneAt = "";
    for (const row of rows) {
      const rec = recordingOf(row);
      if (!rec) continue;
      recs.push(rec);
      if (stampOf(rec.name) > zoneAt) {
        zoneAt = stampOf(rec.name);
        zone = (row.payload ?? row).time_zone ?? zone;
      }
      const key = `${rec.deviceSn}/${rec.name}`;
      if (!paths.has(key)) paths.set(key, rec.storagePath ?? null); // the row the list keeps, as below
      if (rec.storagePath) onAnyDrive = true;
      if (!(newest.get(rec.deviceSn) >= stampOf(rec.name))) {
        newest.set(rec.deviceSn, stampOf(rec.name));
        dirs.set(rec.deviceSn, rec.storagePath ? cameraDirOf(rec.storagePath) : null);
      }
    }
    // A list with recordings and none on a drive: the station has no drive now, for any of its cameras.
    if (newest.size && !onAnyDrive) for (const sn of dirs.keys()) dirs.set(sn, null);
    snapshots.set(stationSn, { paths, dirs, zone, at: Date.now() });
    return byCameraOf(recs);
  }

  /**
   * Recordings by camera of an earlier `day` on a HomeBase 3. One read answers every camera of the
   * station, so it is shared while in progress and, unless `keep` is false, for DAY_LIST_MS after it started.
   */
  function dayRecordings(stationSn, day, keep) {
    for (const [key, entry] of days) if (entry.at <= Date.now() - DAY_LIST_MS) days.delete(key);
    const key = `${stationSn}/${day}`;
    let entry = days.get(key);
    if (!entry) {
      entry = { at: Date.now(), list: readDay(stationSn, day) };
      days.set(key, entry);
      const drop = () => days.delete(key);
      entry.list.then(keep ? undefined : drop, drop);
    }
    return entry.list;
  }

  async function readDay(stationSn, day) {
    const stamp = day.replaceAll("-", "");
    const read = () => eufy.readStationHistory(stationSn, stamp, { signal: AbortSignal.timeout(DAY_READ_MS) });
    const rows = await (ctx.withDbLock ? ctx.withDbLock(read) : read());
    // the station's range can take in a row of the neighbouring day
    const byCamera = byCameraOf(rows.map(recordingOf).filter((rec) => rec && stampOf(rec.name).startsWith(stamp)));
    if (!dayPaths.has(stationSn)) dayPaths.set(stationSn, new Map());
    const paths = dayPaths.get(stationSn);
    for (const rec of [...byCamera.values()].flat()) paths.set(`${rec.deviceSn}/${rec.name}`, rec.storagePath ?? null);
    return byCamera;
  }

  /**
   * The snapshot a download on a HomeBase 3 goes by. Once it is SNAPSHOT_MS old, the station's list is read
   * again in the background and the old snapshot serves meanwhile, so a download does not wait on the
   * station's database lock; a drive put in or taken out and a camera moved are followed from the next
   * download on. Only a download with no snapshot yet waits for the read. After a read a download started,
   * failed or not, none is started again within SNAPSHOT_MS. Another station has no snapshot for a download
   * and is never read for one, as before drives were known here.
   */
  async function snapshotFor(stationSn) {
    if (!String(stationSn).startsWith("T8030")) return undefined;
    const snap = snapshots.get(stationSn);
    const now = Date.now();
    const last = Math.max(snap?.at ?? -Infinity, lookups.get(stationSn) ?? -Infinity);
    if (last <= now - SNAPSHOT_MS && !reads.has(stationSn)) {
      lookups.set(stationSn, now);
      stationRecordings(stationSn).catch((e) =>
        log(`reading ${stationSn}'s list for a download failed: ${e?.message ?? e}`),
      );
    }
    if (snap) return snap;
    await reads.get(stationSn)?.catch(() => {});
    return snapshots.get(stationSn);
  }

  /**
   * Where a station's `snap` and its earlier days' `older` paths place recording `name` of camera `sn`, as
   * `{ storagePath, guessed }`. A listed recording takes the path its row named (none on internal storage); one
   * on no list read so far is guessed in the camera's drive folder. Neither: `{}`.
   */
  function placeIn(snap, older, sn, name) {
    const key = `${sn}/${name}`;
    const named = [snap?.paths, older].find((paths) => paths?.has(key));
    if (named) return { storagePath: named.get(key) ?? undefined, guessed: false };
    const dir = snap?.dirs.get(sn);
    return dir ? { storagePath: `${dir}/${name.slice(0, 6)}/${name}/${name}.zxvideo`, guessed: true } : {};
  }

  /**
   * Download recording `name` of camera `sn` from where its station's lists place it. A guess is tried
   * on the drive and on internal storage, the likelier first; the other only when the station answered
   * that it holds nothing at the first, so no frame of an unanswered transfer can reach the second. A guess
   * the SDK refuses for the camera's channel (the camera moved) drops the camera's folder.
   */
  async function downloadAt(cam, snap, older, sn, name, cipherId) {
    const { storagePath, guessed } = placeIn(snap, older, sn, name);
    const internal = () => cam.downloadRecording({ recording: name, cipherId });
    const atDrive = () => cam.downloadRecording({ recording: name, cipherId, storagePath });
    if (!storagePath) return internal();
    if (!guessed) return atDrive();
    if (name <= (internalUpTo.get(sn) ?? "")) {
      try {
        return await internal();
      } catch (e) {
        if (!heldNothing(e)) throw e;
        log(`/recording ${sn} ${name}: nothing on internal storage, asking ${storagePath}`);
        try {
          return await atDrive();
        } catch (refused) {
          if (refused?.reason !== "invalid-recording") throw refused;
          snap.dirs.delete(sn);
          log(`/recording ${sn} ${name}: ${refused.message}; its drive folder is dropped until the next list`);
          throw e;
        }
      }
    }
    try {
      return await atDrive();
    } catch (e) {
      if (e?.reason === "invalid-recording") {
        snap.dirs.delete(sn);
        log(`/recording ${sn} ${name}: ${e.message}; its drive folder is dropped until the next list`);
        return internal();
      }
      if (!heldNothing(e)) throw e;
      log(`/recording ${sn} ${name}: nothing at ${storagePath}, asking internal storage`);
      const clip = await internal();
      if (name > (internalUpTo.get(sn) ?? "")) internalUpTo.set(sn, name);
      return clip;
    }
  }

  /**
   * `{ recordings }` for `sn` today or on `day` (`YYYY-MM-DD`, station-local), or `{ status, error }`. The station's current day is its whole-table read; an earlier one is read by day.
   */
  async function listRecordings(sn, { day } = {}) {
    if (day !== undefined && !isDay(day)) return { status: 400, error: "day is a calendar date, YYYY-MM-DD" };
    const found = await cameraOf(sn);
    if (!found.cam) return found;
    const stationSn = await stationOf(sn, found.device);
    if (!stationSn) return { status: 404, error: "no station for this device" };
    try {
      const today = () => todayIn(snapshots.get(stationSn)?.zone);
      if (day === undefined || !(day < today())) {
        const list = (await stationRecordings(stationSn)).get(sn) ?? [];
        if (day === undefined) return { recordings: list.map(listed) };
        const now = today(); // by the zone the list just read names
        if (day > now) return { status: 400, error: "day is in the future" };
        if (day === now) {
          const stamp = day.replaceAll("-", "");
          return { recordings: list.filter((rec) => stampOf(rec.name).startsWith(stamp)).map(listed) };
        }
      }
      // Which stations read a day is the SDK's to say (their product description); it rejects the others.
      if (typeof eufy.readStationHistory !== "function")
        return { status: 501, error: "this eufy-sdk version cannot list an earlier day (no readStationHistory)" };
      // No row has named the station's zone: this may be its current day, so the list is not kept.
      const byCamera = await dayRecordings(stationSn, day, today() !== undefined);
      return { recordings: (byCamera.get(sn) ?? []).map(listed) };
    } catch (e) {
      log(`/recordings ${sn} failed: ${e?.message ?? e}`);
      return { status: 502, error: String(e?.message ?? e) };
    }
  }

  /**
   * The drive path of an earlier day's recording that no list read so far names, from its day's list (a clip's name
   * starts with its date), or undefined. A bridge restart forgets the days listed before it.
   */
  async function drivePathFromDay(stationSn, sn, name) {
    if (!String(stationSn).startsWith("T8030") || typeof eufy.readStationHistory !== "function") return undefined;
    const key = `${sn}/${name}`;
    const snap = snapshots.get(stationSn);
    const day = `${name.slice(0, 4)}-${name.slice(4, 6)}-${name.slice(6, 8)}`;
    const today = todayIn(snap?.zone);
    if (snap?.paths.has(key) || dayPaths.get(stationSn)?.has(key) || !isDay(day) || day >= today) return undefined;
    try {
      await dayRecordings(stationSn, day, today !== undefined);
    } catch (e) {
      log(`/recording ${sn} ${name}: listing ${day} to find it failed: ${e?.message ?? e}`);
    }
    return dayPaths.get(stationSn)?.get(key) ?? undefined;
  }

  /** One recording of `sn` as `{ mp4 }`, or `{ status, error, reason? }`. */
  async function recordingMp4(sn, name, { cipherId = 0 } = {}) {
    if (!NAME.test(name))
      return {
        status: 400,
        error: "a recording name is its yyyyMMddHHmmss stamp, with h264_ or h265_ before it if listed so",
      };
    const found = await cameraOf(sn);
    if (!found.cam) return found;
    let snap;
    let older;
    let stationSn;
    try {
      stationSn = await stationOf(sn, found.device);
      if (stationSn) snap = await snapshotFor(stationSn);
      if (String(stationSn).startsWith("T8030")) older = dayPaths.get(stationSn);
    } catch (e) {
      log(`/recording ${sn} ${name}: finding its station failed: ${e?.message ?? e}`);
    }
    try {
      const clip = await downloadAt(found.cam, snap, older, sn, name, cipherId).catch(async (e) => {
        const storagePath = heldNothing(e) ? await drivePathFromDay(stationSn, sn, name) : undefined;
        if (!storagePath) throw e;
        log(`/recording ${sn} ${name}: its day's list names ${storagePath}, asking there`);
        return found.cam.downloadRecording({ recording: name, cipherId, storagePath });
      });
      const file = path.join(ctx.eventImageDir, `recording-${sn}-${name}-${randomUUID()}.mp4`); // one per request
      const mp4 = await muxToBuffer(clip, file);
      log(
        `/recording ${sn} ${name}: ${clip.frames} frames, ${clip.missingFrames} missing, ${clip.durationMs} ms` +
          `${clip.codec ? `, ${clip.codec}` : ""}${clip.audio?.length ? ", with audio" : ""}`,
      );
      return { mp4, clip };
    } catch (e) {
      log(`/recording ${sn} ${name} failed: ${e?.message ?? e}`);
      if (e?.reason === "no-data") return { status: 404, error: String(e.message), reason: e.reason };
      return e?.reason
        ? { status: 502, error: String(e.message), reason: e.reason }
        : { status: 500, error: String(e?.message ?? e) };
    }
  }

  /** Mux `clip` through `file` and answer the mp4's bytes, leaving nothing behind. */
  async function muxToBuffer(clip, file) {
    try {
      await mux(clip, file);
      return await fs.promises.readFile(file);
    } finally {
      await fs.promises.rm(file, { force: true });
    }
  }

  return { listRecordings, recordingMp4, stationRecordings, cameraOf, stationOf };
}
