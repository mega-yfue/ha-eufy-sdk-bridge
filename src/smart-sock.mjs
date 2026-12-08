// These Care devices are a wearable and its charger. The SDK currently resolves both
// to its default camera codec. Keep the camera capability and guessed parameters out
// of the bridge's public schema until a Care parameter has a verified interpretation.
const lastSeen = { name: "lastSeen", type: "string", kind: "timestamp", label: "Last report" };
const updating = { name: "firmwareUpdating", type: "bool", label: "Firmware updating" };
const updateAvailable = { name: "firmwareUpdateAvailable", type: "bool", label: "Firmware update available" };
const telemetrySpecs = [
  { name: "liveTelemetry", type: "bool", kind: "connectivity", label: "Live sock telemetry" },
  { name: "lastLiveSample", type: "string", kind: "timestamp", label: "Last live sample" },
  { name: "vitalsReporting", type: "bool", label: "Vital readings reporting" },
  { name: "heartRate", type: "number", unit: "bpm", label: "Heart rate" },
  { name: "bloodOxygen", type: "number", kind: "percent", unit: "%", label: "Blood oxygen (SpO₂)" },
  { name: "sleepState", type: "string", label: "Sleep status" },
  { name: "sleepStart", type: "string", kind: "timestamp", label: "Current sleep start" },
  { name: "sleepEnd", type: "string", kind: "timestamp", label: "Current sleep end" },
  { name: "sleepDurationRaw", type: "number", kind: "measurement", label: "Reported sleep duration (raw)" },
  { name: "movement", type: "bool", label: "Sustained movement detected" },
  { name: "movementStatus", type: "string", label: "Movement status" },
  { name: "movementCode", type: "number", label: "Movement code" },
  { name: "movementValue", type: "number", kind: "measurement", label: "Movement value" },
  { name: "wearStatus", type: "string", label: "Wear status" },
  { name: "wearCode", type: "number", label: "Wear code" },
  { name: "wearValue", type: "number", kind: "measurement", label: "Wear value" },
  { name: "wearThreshold", type: "number", kind: "measurement", label: "Movement intensity (raw)" },
  { name: "chargeCode", type: "number", label: "Charge code" },
];
export const operationalSockFields = ["battery", "charging", "rssi"];
const inactive = Object.fromEntries(telemetrySpecs.map(({ name }) => [name, null]));
inactive.liveTelemetry = false;
const sampleTtlMs = 25_000;
const baseSilenceMs = 60_000;
const baseRetryIntervalMs = 10_000;
const maxBaseBackoffMs = 10 * 60_000;
const sleepLabels = new Map([
  [1, "Moving around"],
  [3, "Drifting off to sleep"],
  [6, "Calm"],
  [8, "Wiggly"],
]);
const movementLabels = new Map([
  [0, "No sustained movement"],
  [16, "Calming movement"],
  [17, "Lots of movement"],
]);

const properties = {
  T8340: [
    { name: "battery", type: "number", kind: "percent", unit: "%" },
    { name: "charging", type: "bool" },
    { name: "rssi", type: "number", kind: "dbm", unit: "dBm", label: "Signal strength" },
    ...telemetrySpecs,
    lastSeen,
    updating,
    updateAvailable,
  ],
  T8351: [
    { name: "ipAddress", type: "string", label: "IP address" },
    { name: "localBridgeLink", type: "bool", kind: "connectivity", label: "Local bridge link" },
    lastSeen,
    updating,
    updateAvailable,
  ],
};

export function isSockSerial(sn) {
  return typeof sn === "string" && /^T(8340|8351)/.test(sn);
}

export function sockProfile(model) {
  if (model === "T8340") return { codec: "smart_sock", capabilities: ["info", "battery", "link"] };
  if (model === "T8351") return { codec: "smart_sock_base", capabilities: ["info", "link"] };
  return undefined;
}

export function sockPropertySpecs(model) {
  if (Object.hasOwn(properties, model)) return properties[model].map((prop) => ({ ...prop, writable: false }));
}

function cleanVersion(version) {
  return typeof version === "string" && /^[\w.\- ]{1,40}$/.test(version) ? version.trim() || undefined : undefined;
}

export function sockIdentity(info) {
  return {
    firmwareVersion: cleanVersion(info?.firmwareVersion),
    hardwareVersion: cleanVersion(info?.hardwareVersion),
  };
}

export function sockReportTime(ms) {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

export function sockState(model, raw, info, lastSeenMs, localLink) {
  const state = {
    firmwareUpdating: model === "T8351" ? raw.hubUpgrade : raw.devUpgrade,
    firmwareUpdateAvailable: info?.updateAvailable,
  };
  const reportedAt = sockReportTime(lastSeenMs);
  if (reportedAt) state.lastSeen = reportedAt;
  if (model === "T8340") {
    if (Number.isInteger(raw.battery) && raw.battery >= 0 && raw.battery <= 100) state.battery = raw.battery;
    if (typeof raw.charging === "boolean") state.charging = raw.charging;
    if (Number.isFinite(raw.rssi) && raw.rssi < 0 && raw.rssi >= -127) state.rssi = raw.rssi;
  } else {
    if (typeof raw.ipAddress === "string" && raw.ipAddress) state.ipAddress = raw.ipAddress;
    if (typeof localLink === "boolean") state.localBridgeLink = localLink;
  }
  for (const flag of ["firmwareUpdating", "firmwareUpdateAvailable"]) {
    if (typeof state[flag] !== "boolean") delete state[flag];
  }
  return state;
}

function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function epochSeconds(value) {
  return sockReportTime(Number.isSafeInteger(value) ? value * 1000 : 0) ?? null;
}

export function decodeSockSample(payload) {
  const heartRate = integer(payload.hr, 1, 254);
  const bloodOxygen = integer(payload.oxy, 1, 100);
  const sleepCode = integer(payload.sleep_state);
  const movementCode = integer(payload.move);
  const wearCode = integer(payload.wear);
  const values = {
    liveTelemetry: true,
    lastLiveSample: epochSeconds(payload.time),
    vitalsReporting: heartRate !== null && bloodOxygen !== null,
    heartRate,
    bloodOxygen,
    sleepState: sleepLabels.get(sleepCode) ?? (sleepCode === null ? null : String(sleepCode)),
    sleepStart: epochSeconds(payload.cur_sleep_start),
    sleepEnd: epochSeconds(payload.cur_sleep_end),
    sleepDurationRaw: integer(payload.cur_sleep_duration, 1),
    movement: movementLabels.has(movementCode) ? movementCode !== 0 : null,
    movementStatus: movementLabels.get(movementCode) ?? null,
    movementCode,
    movementValue: integer(payload.move_val),
    // Code 0 can coincide with valid readings and does not establish wear quality.
    wearStatus: [16, 17, 18].includes(wearCode) ? "Not worn properly" : null,
    wearCode,
    wearValue: integer(payload.wear_val),
    wearThreshold: integer(payload.wear_threshold),
    chargeCode: integer(payload.charge),
  };
  const battery = integer(payload.battery_vol, 0, 100);
  const rssi = integer(payload.rssi, -127, -1);
  if (battery !== null) values.battery = battery;
  if (rssi !== null) values.rssi = rssi;
  // Code 0 was observed off the dock. The cloud reports the charging flag
  // independently for other codes.
  if (values.chargeCode === 0) values.charging = false;
  return values;
}

export function createSockTelemetry(ctx, { ttlMs = sampleTtlMs, now = Date.now } = {}) {
  let socks = new Set();
  let bases = new Map();
  const samples = new Map();
  const { eufy } = ctx;
  let retryTimer;

  function publish(sn, current, previous = {}) {
    for (const [property, value] of Object.entries(current)) {
      if (previous[property] !== value) ctx.broadcast({ event: "propertyChanged", deviceSn: sn, property, value });
    }
  }

  function setSockDevices(devices) {
    socks = new Set(devices.filter(({ model }) => model === "T8340").map(({ sn }) => sn));
    const discovered = new Map();
    for (const { sn, model } of devices) {
      if (model !== "T8351") continue;
      discovered.set(sn, bases.get(sn) ?? { lastSampleAt: now(), retryAt: 0, backoffMs: baseSilenceMs });
    }
    bases = discovered;
    if (bases.size && socks.size) {
      retryTimer ??= setInterval(() => void recoverSockBases(), baseRetryIntervalMs).unref();
    }
  }

  async function recoverSockBase(sn, base) {
    const { flags } = ctx.state;
    const time = now();
    if (base.pending || time < base.retryAt) return;
    const session = eufy.getP2pSessions().get(sn);
    const silent = session?.isConnected === true;
    if (silent && time - base.lastSampleAt < baseSilenceMs) return;

    base.pending = true;
    base.retryAt = time + base.backoffMs;
    base.backoffMs = Math.min(base.backoffMs * 2, maxBaseBackoffMs);
    try {
      if (silent) {
        // The base can keep the P2P link alive while its sock stream stalls.
        ctx.eventLog?.("Sock Base link is connected but sock telemetry is silent; reopening its local session");
        await session.close();
      }
      if (bases.get(sn) === base && !flags.recovering) {
        await eufy.connectStation(sn, AbortSignal.timeout(20_000));
      }
    } catch {
      // Keep the retry schedule if the base or its network is still unavailable.
    } finally {
      base.pending = false;
    }
  }

  async function recoverSockBases() {
    if (!socks.size || ctx.state.flags.recovering) return;
    await Promise.all([...bases].map(([sn, base]) => recoverSockBase(sn, base)));
  }

  function sockTelemetry(sn) {
    const sample = samples.get(sn);
    return sample?.values ?? inactive;
  }

  function expire(sn, sample) {
    if (samples.get(sn) !== sample || !sample.values.liveTelemetry) return;
    clearTimeout(sample.timer);
    const previous = sample.values;
    sample.values = { ...inactive, lastLiveSample: previous.lastLiveSample };
    publish(sn, sample.values, previous);
    // Restore the ordinary report for operational fields overridden by live data.
    void ctx
      .describeDevice(sn)
      .then(({ state }) => {
        if (samples.get(sn) !== sample || sample.values.liveTelemetry) return;
        for (const name of operationalSockFields) {
          if (Object.hasOwn(previous, name)) publish(sn, { [name]: state[name] ?? null }, previous);
        }
      })
      .catch(() => {});
  }

  function receiveSockFrame(frame) {
    if (frame.commandId !== 1351 || frame.channel !== 255 || frame.json?.cmd !== 3503) return;
    const base = bases.get(frame.stationSn);
    const payload = frame.json.payload;
    if (!base || !payload || !socks.has(payload.sn) || !Number.isSafeInteger(payload.time)) return;
    const receivedAt = now();
    if (Math.abs(receivedAt - payload.time * 1000) > 30_000) return;
    const previous = samples.get(payload.sn);
    if (previous && payload.time <= previous.time) return;
    clearTimeout(previous?.timer);
    if (base.retryAt) ctx.eventLog?.("Sock Base live telemetry resumed");
    base.lastSampleAt = receivedAt;
    base.backoffMs = baseSilenceMs;
    base.retryAt = 0;
    const values = decodeSockSample(payload);
    const sample = { time: payload.time, stationSn: frame.stationSn, values };
    samples.set(payload.sn, sample);
    ctx.noteActivity?.(payload.sn);
    const dropped = operationalSockFields.filter(
      (name) => previous?.values[name] !== undefined && values[name] === undefined,
    );
    publish(payload.sn, values, previous?.values);
    sample.timer = setTimeout(() => expire(payload.sn, sample), ttlMs).unref();
    if (dropped.length) {
      void ctx
        .describeDevice(payload.sn)
        .then(({ state }) => {
          if (samples.get(payload.sn) !== sample || !sample.values.liveTelemetry) return;
          for (const name of dropped) publish(payload.sn, { [name]: state[name] ?? null }, previous.values);
        })
        .catch(() => {});
    }
  }

  function sockBaseClosed(sn) {
    for (const [sock, sample] of samples) if (sample.stationSn === sn) expire(sock, sample);
  }

  function stopSockTelemetry() {
    clearInterval(retryTimer);
    retryTimer = undefined;
    bases.clear();
    for (const { timer } of samples.values()) clearTimeout(timer);
    samples.clear();
  }

  return { setSockDevices, sockTelemetry, receiveSockFrame, sockBaseClosed, recoverSockBases, stopSockTelemetry };
}
