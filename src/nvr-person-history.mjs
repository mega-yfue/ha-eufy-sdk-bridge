// Read-only historical metadata. Never replay a recording as a live detection.
function id(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : undefined;
}
const row = (r) => ({ ...r, ...r?.payload });
function matchingName(crops, people, sn) {
  if (!crops.length || crops.some((c) => c.device_sn !== sn || c.detection_type !== 2)) return;
  const ids = new Set(crops.map((c) => id(c.person_id)));
  if (ids.size !== 1 || ids.has(undefined)) return;
  const matches = people.filter((p) => ids.has(id(p.person_id)));
  if (matches.length !== 1 || typeof matches[0].name !== "string") return;
  const name = matches[0].name.trim();
  if (name && !/^(stranger\d*|unknown)$/i.test(name)) return name;
}
export class PersonHistoryError extends Error {}

async function stationFor(eufy, sn) {
  const camera = await eufy.getDevice(sn);
  const station = camera.stationSn ?? eufy.deviceState?.(sn)?.stationSn;
  if (
    !station ||
    !["T8E00", "T8P00"].includes(camera.describe().model) ||
    (await eufy.getDevice(station)).describe().model !== "T8N00"
  ) {
    throw new PersonHistoryError("Unsupported NVR camera");
  }
  return station;
}

function readStation(ctx, station) {
  const cache = ctx.state.personHistory;
  const session = ctx.state.flags.lastLogin;
  const cached = cache.get(station);
  if (cached && cached.session === session && (cached.pending || cached.expires > Date.now())) {
    return cached.promise;
  }
  const entry = { session, pending: true, expires: Date.now() + 30_000 };
  entry.promise = ctx
    .withDbLock(async () => {
      const read = async (table) => {
        try {
          return (await ctx.eufy.readStationTable(station, table)).map(row);
        } catch {
          throw new PersonHistoryError("NVR person history could not read " + table);
        }
      };
      const history = await read("history_record_info");
      const counts = new Map();
      for (const h of history) {
        const key = id(h.record_id);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const selected = history.filter(
        (h) => h.station_sn === station && h.trigger_type === 4 && id(h.record_id) && counts.get(id(h.record_id)) === 1,
      );
      if (!selected.length) return new Map();
      const crops = await read("record_crop_picture_info");
      const byRecord = Map.groupBy(crops, (crop) => id(crop.record_id));
      const people = await read("person_basic_info");
      const byCamera = new Map();
      for (const h of selected) {
        const recordId = id(h.record_id);
        const personName = matchingName(byRecord.get(recordId) ?? [], people, h.device_sn);
        if (!byCamera.has(h.device_sn)) byCamera.set(h.device_sn, []);
        byCamera
          .get(h.device_sn)
          .push({ recordId, startTime: h.start_time, timeZone: h.time_zone, ...(personName ? { personName } : {}) });
      }
      return byCamera;
    })
    .then((result) => {
      entry.pending = false;
      return result;
    })
    .catch((error) => {
      if (cache.get(station) === entry) cache.delete(station);
      throw error;
    });
  cache.set(station, entry);
  return entry.promise;
}

export async function personHistory(ctx, sn) {
  if (!ctx.cfg.nvrPersonHistory) throw new PersonHistoryError("NVR person history disabled");
  if (typeof sn !== "string" || !sn) throw new PersonHistoryError("Unsupported NVR camera");
  const flags = ctx.state.flags;
  const session = flags.lastLogin;
  const station = await stationFor(ctx.eufy, sn);
  const records = await readStation(ctx, station);
  if ((await stationFor(ctx.eufy, sn)) !== station) throw new PersonHistoryError("Camera moved");
  if (!flags.ready || flags.sessionLost || flags.lastLogin !== session) throw new PersonHistoryError("Session ended");
  return records.get(sn) ?? [];
}
