// The people a station recognised in its recordings (bridge#293), for a host that gets no push. A station keeps
// this in three tables: `history_record_info` (the recordings), `record_crop_picture_info` (the faces found in
// each) and `person_basic_info` (who they are). Opt-in with EUFY_NVR_PERSON_HISTORY=1, since any client of the
// bridge can then read names. Historical metadata only: it never becomes a live event.

/** How long one station read answers every camera of that station. */
const READ_MS = 30_000;
/** How long a failed read is answered from memory before the station is asked again. */
const RETRY_MS = 60_000;

const PERSON_TRIGGER = 4;
const FACE_DETECTION = 2;

/** A positive id as a string, so a table's number and string spellings compare equal; else undefined. */
const idOf = (value) => (/^[1-9]\d*$/.test(String(value)) ? String(value) : undefined);

/**
 * Whether to offer a camera's person history: opted in, and recorded by a station that does not say it lacks
 * face recognition. The station's `is_support_familiar_face` is absent on some stations that do recognise
 * faces, so only an explicit "no" counts against it.
 */
export async function offersPersonHistory({ cfg, eufy }, sn, stationSn) {
  if (!cfg?.nvrPersonHistory || !stationSn || stationSn === sn) return false;
  try {
    const station = await eufy.getDevice(stationSn);
    return !["0", "false"].includes(String(station.thingValue?.("is_support_familiar_face")).toLowerCase());
  } catch {
    return false; // not in this account's device list, so its tables cannot be read either
  }
}

/** The one named person every face in a recording of camera `sn` belongs to, or undefined when that is unclear. */
function nameOf(faces, people, sn) {
  if (faces.some((f) => f.device_sn !== sn || Number(f.detection_type) !== FACE_DETECTION)) return undefined;
  const ids = new Set(faces.map((f) => idOf(f.person_id)));
  const [id] = ids;
  if (ids.size !== 1 || !id) return undefined;
  const matches = people.filter((p) => idOf(p.person_id) === id);
  const name = matches.length === 1 && String(matches[0].name ?? "").trim();
  return name && !/^(stranger\d*|unknown)$/i.test(name) ? name : undefined; // `stranger<n>`: a face nobody named
}

/** A station's person recordings by camera serial, from the rows of its three tables. */
export function personRecords(stationSn, history, faces, people) {
  const byRecord = Map.groupBy(history, (h) => idOf(h.record_id));
  const facesOf = Map.groupBy(faces, (f) => idOf(f.record_id));
  const byCamera = new Map();
  for (const [recordId, rows] of byRecord) {
    const [h] = rows;
    // An id two rows share cannot be tied to one camera's faces.
    if (!recordId || rows.length > 1 || h.station_sn !== stationSn || Number(h.trigger_type) !== PERSON_TRIGGER)
      continue;
    const personName = nameOf(facesOf.get(recordId) ?? [], people, h.device_sn);
    const record = { recordId, startTime: h.start_time, timeZone: h.time_zone, ...(personName && { personName }) };
    byCamera.set(h.device_sn, [...(byCamera.get(h.device_sn) ?? []), record]);
  }
  return byCamera;
}

export function createPersonHistory(ctx) {
  const { eufy } = ctx;
  const reads = new Map(); // station sn -> { promise, until, failed }

  async function readStation(stationSn) {
    const read = async (table) => (await eufy.readStationTable(stationSn, table)).map((r) => ({ ...r, ...r?.payload }));
    const history = await read("history_record_info");
    if (!history.some((h) => Number(h.trigger_type) === PERSON_TRIGGER)) return new Map();
    const faces = await read("record_crop_picture_info");
    return personRecords(stationSn, history, faces, await read("person_basic_info"));
  }

  /** A station's records by camera, one read shared by all of its cameras. A failure is shared too, for longer. */
  function stationRecords(stationSn) {
    const last = reads.get(stationSn);
    if (last && Date.now() < last.until) return last.promise;
    const entry = { until: Infinity };
    entry.promise = ctx
      .withDbLock(() => readStation(stationSn))
      .then(
        (records) => {
          entry.until = Date.now() + READ_MS;
          return records;
        },
        (e) => {
          entry.until = Date.now() + RETRY_MS;
          entry.failed = true;
          if (!last?.failed) console.warn(`[bridge] person history from ${stationSn} failed: ${e?.message ?? e}`);
          if (e?.name === "SessionExpiredError") ctx.maybeRecoverSession?.(e);
          throw new Error("the station did not answer the person history read");
        },
      );
    reads.set(stationSn, entry);
    return entry.promise;
  }

  /** Camera `sn`'s person recordings of the station's current day. */
  async function personHistory(sn) {
    const device = await eufy.getDevice(sn);
    const stationSn = device.stationSn ?? eufy.deviceState?.(sn)?.stationSn;
    const { capabilities } = device.describe();
    const isCamera = capabilities.includes("camera") || capabilities.includes("video");
    if (!isCamera || !(await offersPersonHistory(ctx, sn, stationSn)))
      throw new Error("no person history for this device");
    return (await stationRecords(stationSn)).get(sn) ?? [];
  }

  return { personHistory };
}
