// Read-only historical metadata. Never replay a recording as a live detection.
function id(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : undefined;
}
const row = (r) => ({ ...r, ...r?.payload });
function matchingName(crops, people, sn) {
  if (!crops.length || crops.some((c) => c.device_sn !== sn || (c.detection_type !== 2 && c.detection_type !== "2")))
    return;
  const ids = new Set(crops.map((c) => id(c.person_id)));
  if (ids.size !== 1 || ids.has(undefined)) return;
  const matches = people.filter((p) => ids.has(id(p.person_id)));
  if (matches.length !== 1 || typeof matches[0].name !== "string") return;
  const name = matches[0].name.trim();
  if (name && !/^(stranger\d*|unknown)$/i.test(name)) return name;
}
export class PersonHistoryError extends Error {}

export function supportsPersonHistory(ctx, sn, isCamera, station) {
  return Boolean(
    ctx.cfg?.nvrPersonHistory && isCamera && station && station !== sn && ctx.eufy.familiarFacesOf?.(sn) === true,
  );
}

async function stationFor(ctx, sn) {
  const { eufy } = ctx;
  const camera = await eufy.getDevice(sn);
  const capabilities = camera.describe().capabilities ?? [];
  const station = camera.stationSn ?? eufy.deviceState?.(sn)?.stationSn;
  if (!supportsPersonHistory(ctx, sn, capabilities.includes("camera") || capabilities.includes("video"), station))
    throw new PersonHistoryError("Unsupported NVR camera");
  return station;
}

function readStation(ctx, station) {
  const cache = ctx.state.personHistory;
  const session = ctx.state.flags.lastLogin;
  const cached = cache.get(station);
  if (cached && cached.session === session && (cached.pending || cached.expires > Date.now())) {
    return cached.promise;
  }
  const entry = { session, pending: true };
  entry.promise = ctx
    .withDbLock(async () => {
      const read = async (table) => {
        try {
          return (await ctx.eufy.readStationTable(station, table)).map(row);
        } catch (cause) {
          throw new PersonHistoryError("NVR person history could not read " + table, { cause });
        }
      };
      const history = await read("history_record_info");
      const counts = new Map();
      for (const h of history) {
        const key = id(h.record_id);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const selected = history.filter(
        (h) =>
          h.station_sn === station &&
          (h.trigger_type === 4 || h.trigger_type === "4") &&
          id(h.record_id) &&
          counts.get(id(h.record_id)) === 1,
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
      if ([...byCamera.values()].some((records) => records.some((r) => !r.personName)))
        ctx.dbg?.("Person history contains recordings without an unambiguous named face");
      return byCamera;
    })
    .then((result) => {
      entry.pending = false;
      entry.expires = Date.now() + 30_000;
      return result;
    })
    .catch((error) => {
      entry.pending = false;
      entry.failed = true;
      entry.expires = Date.now() + 60_000;
      if (cached?.session !== session || !cached?.failed) {
        const cause = error.cause ?? error;
        console.warn("[bridge] person history:", error.message, cause.name, cause.message);
      }
      if (error.cause?.name === "SessionExpiredError") ctx.maybeRecoverSession?.(error.cause);
      throw error;
    });
  cache.set(station, entry);
  return entry.promise;
}

export async function personHistory(ctx, sn) {
  if (!ctx.cfg?.nvrPersonHistory) throw new PersonHistoryError("NVR person history disabled");
  if (typeof sn !== "string" || !sn) throw new PersonHistoryError("Unsupported NVR camera");
  const flags = ctx.state.flags;
  const session = flags.lastLogin;
  const station = await stationFor(ctx, sn);
  const records = await readStation(ctx, station);
  if ((await stationFor(ctx, sn)) !== station) throw new PersonHistoryError("Camera moved");
  if (!flags.ready || flags.sessionLost || flags.lastLogin !== session) throw new PersonHistoryError("Session ended");
  return records.get(sn) ?? [];
}
