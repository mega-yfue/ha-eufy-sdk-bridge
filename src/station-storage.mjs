// A HomeBase 3's storage as station properties (bridge#238). Every STATION_STORAGE_POLL_MS the bridge reads
// each HomeBase 3's storage report (the SDK's `readStationStorage`) and adds the size, used, free, percent
// used and health of its internal storage and of its drive, and the drive's status and type, to that
// station's `state` and `device.properties`, broadcasting `propertyChanged` for each one that moved. The sizes
// are as the station reports them, MB for the internal storage and MiB for the drive. An SDK without
// `readStationStorage` reads nothing and adds nothing.

const STORAGE_MODELS = new Set(["T8030"]);
const FIRST_RETRY_MS = 60_000;
const HEALTH = { 0: "Normal", 1: "Warning", 2: "Critical", 3: "Bad" };
const DRIVE_TYPE = { 1: "SSD", 2: "HDD", 3: "eMMC", 4: "USB drive" };
const DRIVE_STATUS = {
  0: "No drive",
  1: "Ready",
  2: "Formatting",
  3: "Not partitioned",
  4: "Not a eufy drive",
  5: "Not formatted",
  6: "Another user's drive",
  7: "Bad",
  8: "Waiting for network",
  9: "Partitioned",
  10: "Mounting",
};

const specsOf = (prefix, unit, what) => [
  { name: `${prefix}Size`, unit, kind: "megabytes", description: `The ${what}'s size` },
  { name: `${prefix}Used`, unit, kind: "megabytes", description: `How much of the ${what} is used` },
  { name: `${prefix}Free`, unit, kind: "megabytes", description: `How much of the ${what} is free for recordings` },
  {
    name: `${prefix}UsedPercent`,
    unit: "%",
    kind: "percent",
    description: `How much of the ${what} is used, in percent`,
  },
  { name: `${prefix}Health`, type: "enum", kind: "enum", enumValues: HEALTH, description: `The ${what}'s health` },
];

const SPECS = [
  ...specsOf("internalStorage", "MB", "internal storage"),
  ...specsOf("drive", "MiB", "drive"),
  {
    name: "driveStatus",
    type: "enum",
    kind: "enum",
    enumValues: DRIVE_STATUS,
    description: "Whether a drive is fitted, and whether it is ready",
  },
  { name: "driveType", type: "enum", kind: "enum", enumValues: DRIVE_TYPE, description: "What kind of drive it is" },
].map((s) => ({ type: "number", ...s, writable: false }));

/**
 * One storage's figures as properties named from `prefix`. Free is what the eufy app shows as free, the
 * recording area less what is recorded, and used is the rest. Only the size for a recording area larger than
 * the storage or more recorded than the area holds, rather than a figure that can't be true.
 */
function figures(prefix, size, videoSize, videoUsed) {
  const free = videoSize - videoUsed;
  if (videoSize > size || free < 0) return { [`${prefix}Size`]: size };
  return {
    [`${prefix}Size`]: size,
    [`${prefix}Used`]: size - free,
    [`${prefix}Free`]: free,
    [`${prefix}UsedPercent`]: Math.round(((size - free) / size) * 1000) / 10,
  };
}

/** A storage report as properties, none for a storage the report doesn't carry or a field the SDK doesn't read. */
export function storageProperties({ internal, drive, driveStatus }) {
  const values = {
    driveStatus,
    ...(internal && {
      ...figures("internalStorage", internal.sizeMB, internal.videoSizeMB, internal.videoUsedMB),
      internalStorageHealth: internal.health,
    }),
    ...(drive && {
      ...figures("drive", drive.sizeMiB, drive.videoSizeMiB, drive.videoUsedMiB),
      driveHealth: drive.health,
      driveType: drive.type,
    }),
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

export function createStationStorage(ctx) {
  const { cfg, eufy } = ctx;
  const log = (...a) => console.log("[bridge:station-storage]", ...a);
  const read = new Map(); // station sn -> the properties of its last good read
  let stations = []; // the HomeBase 3 serials in the latest device list
  const failing = new Set(); // stations whose last read failed, so a failure streak is logged once
  let polling;

  const enabled = () => cfg.stationStoragePollMs > 0 && typeof eufy.readStationStorage === "function";

  /**
   * Take the HomeBase 3s from a device list the bridge has just fetched. A read never fetches one, since that
   * wakes standalone battery cameras.
   */
  function noteStorageStations(devices) {
    stations = devices.filter((d) => STORAGE_MODELS.has(d.model)).map((d) => d.sn);
  }

  /** Read each HomeBase 3 in turn, answering whether every one has been read at least once. */
  async function pollAll() {
    for (const sn of stations) {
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
        if (value !== last[name]) ctx.broadcast({ event: "propertyChanged", deviceSn: sn, property: name, value });
      }
    }
    return stations.every((sn) => read.has(sn));
  }

  /** Read every HomeBase 3 once, unless a poll is still going. */
  function pollStationStorage() {
    polling ??= pollAll().finally(() => (polling = undefined));
    return polling;
  }

  /** The station's storage figures as `{ name: value }`, empty until the first read. */
  function stationStorageState(sn) {
    return read.get(sn) ?? {};
  }

  /**
   * The storage properties of a HomeBase 3, the same twelve whatever it reports, so a host's entities don't come
   * and go with startup timing. `reported` is left out until the first read, then says whether that read
   * carried the figure; a host keeps a `false` one out of view. None for another model.
   */
  function stationStorageSpecs(sn, model) {
    if (!enabled() || !STORAGE_MODELS.has(model)) return [];
    const values = read.get(sn);
    return SPECS.map((s) => (values ? { ...s, reported: s.name in values } : s));
  }

  /**
   * Until every HomeBase 3 has been read once, read again after `waitMs`, doubling it each time, so a station
   * that is slow to connect at startup doesn't go without figures for a whole poll interval.
   */
  function retryUnread(allRead, waitMs) {
    if (allRead || waitMs * 2 > cfg.stationStoragePollMs || !ctx.state.timers.stationStorage) return;
    ctx.state.timers.stationStorageRetry = setTimeout(async () => {
      retryUnread(await pollStationStorage(), waitMs * 2);
    }, waitMs);
  }

  /** Start the periodic read (once), answering when the first read is done. No-op when it is off. */
  async function startStationStorage() {
    if (!enabled() || ctx.state.timers.stationStorage) return;
    log(`reading HomeBase 3 storage every ${Math.round(cfg.stationStoragePollMs / 1000)} s`);
    ctx.state.timers.stationStorage = setInterval(() => void pollStationStorage(), cfg.stationStoragePollMs);
    retryUnread(await pollStationStorage(), FIRST_RETRY_MS);
  }

  return { noteStorageStations, startStationStorage, pollStationStorage, stationStorageState, stationStorageSpecs };
}
