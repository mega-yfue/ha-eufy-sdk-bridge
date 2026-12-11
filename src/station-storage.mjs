// A HomeBase 3's drive as station properties (bridge#238). Every STATION_STORAGE_POLL_MS the bridge reads
// each HomeBase 3's storage report (the SDK's `readStationStorage`) and adds the drive's size, used, free
// and percent used to that station's `state` and `device.properties`, broadcasting `propertyChanged` for
// each figure that moved. The figures are MiB, as the station reports them; the eufy app shows the same
// numbers in GiB and calls them GB. An SDK without `readStationStorage` reads nothing and adds nothing.

const STORAGE_MODELS = new Set(["T8030"]);

const SPECS = [
  { name: "driveSize", unit: "MiB", kind: "megabytes", description: "The drive's size" },
  { name: "driveUsed", unit: "MiB", kind: "megabytes", description: "How much of the drive is used" },
  { name: "driveFree", unit: "MiB", kind: "megabytes", description: "How much of the drive is free for recordings" },
  { name: "driveUsedPercent", unit: "%", kind: "percent", description: "How much of the drive is used, in percent" },
].map((s) => ({ ...s, type: "number", writable: false }));

/**
 * A drive's figures as properties. Free is what the eufy app shows as free, the recording area less what is
 * recorded, and used is the rest of the drive. None for a drive of no size, and only the size for a recording
 * area larger than the drive or more recorded than the area holds, rather than a figure that can't be true.
 */
export function driveProperties({ sizeMiB, videoSizeMiB, videoUsedMiB }) {
  if (!(sizeMiB > 0)) return {};
  const free = videoSizeMiB - videoUsedMiB;
  if (videoSizeMiB > sizeMiB || free < 0) return { driveSize: sizeMiB };
  return {
    driveSize: sizeMiB,
    driveUsed: sizeMiB - free,
    driveFree: free,
    driveUsedPercent: Math.round(((sizeMiB - free) / sizeMiB) * 1000) / 10,
  };
}

export function createStationStorage(ctx) {
  const { cfg, eufy } = ctx;
  const log = (...a) => console.log("[bridge:station-storage]", ...a);
  const read = new Map(); // station sn -> the properties of its last good read ({} when it has no drive)
  const failing = new Set(); // stations whose last read failed, so a failure streak is logged once
  let polling;

  const enabled = () => cfg.stationStoragePollMs > 0 && typeof eufy.readStationStorage === "function";

  async function pollAll() {
    const stations = (await eufy.getDevices()).filter((d) => STORAGE_MODELS.has(d.model));
    for (const { sn } of stations) {
      let values;
      try {
        const { drive } = await eufy.readStationStorage(sn);
        values = drive ? driveProperties(drive) : {};
      } catch (e) {
        if (!failing.has(sn)) log(`reading ${sn} failed: ${e?.message ?? e}`);
        failing.add(sn);
        continue;
      }
      failing.delete(sn);
      const last = read.get(sn) ?? {};
      read.set(sn, values);
      for (const name of new Set([...Object.keys(last), ...Object.keys(values)])) {
        const value = values[name] ?? null;
        if (value !== (last[name] ?? null))
          ctx.broadcast({ event: "propertyChanged", deviceSn: sn, property: name, value });
      }
    }
  }

  /** Read every HomeBase 3 once, unless a poll is still going. */
  function pollStationStorage() {
    if (!enabled()) return Promise.resolve();
    polling ??= pollAll()
      .catch((e) => log(`poll failed: ${e?.message ?? e}`))
      .finally(() => (polling = undefined));
    return polling;
  }

  /** The station's drive figures as `{ name: value }`, empty until a read has found a drive. */
  function stationStorageState(sn) {
    return read.get(sn) ?? {};
  }

  /**
   * The drive properties of a HomeBase 3, the same four whatever it reports, so a host's entities don't come
   * and go with startup timing. `reported` is left out until the first read, then says whether that read
   * carried the figure; a host keeps a `false` one out of view. None for another model.
   */
  function stationStorageSpecs(sn, model) {
    if (!enabled() || !STORAGE_MODELS.has(model)) return [];
    const values = read.get(sn);
    return SPECS.map((s) => (values ? { ...s, reported: s.name in values } : { ...s }));
  }

  /** Start the periodic read (once), answering when the first read is done. No-op when it is off. */
  function startStationStorage() {
    if (!enabled() || ctx.state.timers.stationStorage) return Promise.resolve();
    log(`reading HomeBase 3 storage every ${Math.round(cfg.stationStoragePollMs / 1000)} s`);
    ctx.state.timers.stationStorage = setInterval(() => void pollStationStorage(), cfg.stationStoragePollMs);
    return pollStationStorage();
  }

  return { startStationStorage, pollStationStorage, stationStorageState, stationStorageSpecs };
}
