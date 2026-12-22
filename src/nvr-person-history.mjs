// Read-only historical metadata. Never replay a recording as a live detection.
// Created with Codex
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
export async function personHistory(ctx, sn) {
  const { eufy } = ctx;
  if (!ctx.cfg.nvrPersonHistory || !sn || typeof sn !== "string") throw Error("NVR person history unavailable");
  async function resolveStation() {
    const inventory = await eufy.getDevices();
    const camera = inventory.find((d) => d.sn === sn);
    const station = camera?.stationSn;
    if (
      !station ||
      !["T8E00", "T8P00"].includes(camera.model) ||
      !inventory.some((d) => d.sn === station && d.model === "T8N00")
    )
      throw Error("Unsupported NVR camera");
    return station;
  }
  const station = await resolveStation();
  return ctx.withDbLock(async () => {
    const read = async (table) => (await eufy.readStationTable(station, table)).map(row);
    const history = await read("history_record_info");
    const counts = new Map();
    for (const h of history) {
      const k = id(h.record_id);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const selected = history.filter(
      (h) =>
        h.station_sn === station &&
        h.device_sn === sn &&
        h.trigger_type === 4 &&
        id(h.record_id) &&
        counts.get(id(h.record_id)) === 1,
    );
    if (!selected.length) return [];
    const crops = await read("record_crop_picture_info");
    const people = await read("person_basic_info");
    if ((await resolveStation()) !== station) throw Error("Camera moved");
    return selected.map((h) => {
      const recordId = id(h.record_id);
      const personName = matchingName(
        crops.filter((c) => id(c.record_id) === recordId),
        people,
        sn,
      );
      return { recordId, startTime: h.start_time, timeZone: h.time_zone, ...(personName ? { personName } : {}) };
    });
  });
}
