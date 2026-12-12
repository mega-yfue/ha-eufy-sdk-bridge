// A HomeBase 3's storage as station properties (bridge#238). Every STATION_STORAGE_POLL_MS the bridge reads
// each HomeBase 3's storage report (the SDK's `readStationStorage`) and adds the size, used, free and percent
// used of its internal storage and of its drive to that station's `state` and `device.properties`,
// broadcasting `propertyChanged` for each figure that moved. The figures are as the station reports them, MB
// for the internal storage and MiB for the drive; the eufy app divides the one by 1000 and the other by 1024
// and calls both GB. An SDK without `readStationStorage` reads nothing and adds nothing.

const STORAGE_MODELS = new Set(["T8030"]);

const specsOf = (prefix, unit, what) =>
  [
    { name: `${prefix}Size`, unit, kind: "megabytes", description: `The ${what}'s size` },
    { name: `${prefix}Used`, unit, kind: "megabytes", description: `How much of the ${what} is used` },
    { name: `${prefix}Free`, unit, kind: "megabytes", description: `How much of the ${what} is free for recordings` },
    {
      name: `${prefix}UsedPercent`,
      unit: "%",
      kind: "percent",
      description: `How much of the ${what} is used, in percent`,
    },
  ].map((s) => ({ ...s, type: "number", writable: false }));

const SPECS = [...specsOf("internalStorage", "MB", "internal storage"), ...specsOf("drive", "MiB", "drive")];

/**
 * One storage's figures as properties named from `prefix`. Free is what the eufy app shows as free, the
 * recording area less what is recorded, and used is the rest. None for no size, and only the size for a
 * recording area larger than the storage or more recorded than the area holds, rather than a figure that
 * can't be true.
 */
function figures(prefix, size, videoSize, videoUsed) {
  if (!(size > 0)) return {};
  const free = videoSize - videoUsed;
  if (videoSize > size || free < 0) return { [`${prefix}Size`]: size };
  return {
    [`${prefix}Size`]: size,
    [`${prefix}Used`]: size - free,
    [`${prefix}Free`]: free,
    [`${prefix}UsedPercent`]: Math.round(((size - free) / size) * 1000) / 10,
  };
}

/** A storage report's figures as properties, none for a storage the report doesn't carry. */
export function storageProperties({ internal, drive }) {
  return {
    ...(internal && figures("internalStorage", internal.sizeMB, internal.videoSizeMB, internal.videoUsedMB)),
    ...(drive && figures("drive", drive.sizeMiB, drive.videoSizeMiB, drive.videoUsedMiB)),
  };
}

export function createStationStorage(ctx) {
  const { cfg, eufy } = ctx;
  const log = (...a) => console.log("[bridge:station-storage]", ...a);
  const read = new Map(); // station sn -> the properties of its last good read
  const failing = new Set(); // stations whose last read failed, so a failure streak is logged once
  let polling;

  const enabled = () => cfg.stationStoragePollMs > 0 && typeof eufy.readStationStorage === "function";

  async function pollAll() {
    const stations = (await eufy.getDevices()).filter((d) => STORAGE_MODELS.has(d.model));
    for (const { sn } of stations) {
      let values;
      try {
        values = storageProperties(await eufy.readStationStorage(sn));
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

  /** The station's storage figures as `{ name: value }`, empty until the first read. */
  function stationStorageState(sn) {
    return read.get(sn) ?? {};
  }

  /**
   * The storage properties of a HomeBase 3, the same eight whatever it reports, so a host's entities don't come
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
