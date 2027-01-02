// Opt-in T8910 motion recovery from HomeBase 3 history, including when phone notifications
// are disabled. The date-ranged read and record shape were verified on a real HomeBase 3.
// The poll emits sensor motion only; camera-cover reads keep their existing path.
import { stationTime } from "./recordings.mjs";

const READ_TIMEOUT_MS = 8_000;
const TIME_WARNING_MS = 5 * 60_000;
const RESCAN_MS = 5 * 60_000;
const PUSH_MATCH_MS = 10_000;
const PAGE_SIZE = 100;
const snOf = (d) => String(d.sn ?? d.serialNumber ?? "");
const isSensor = (sn) => typeof sn === "string" && sn.startsWith("T8910");
const isHomeBase3 = (sn) => typeof sn === "string" && sn.startsWith("T8030");
const shortSn = (sn) => `…${sn.slice(-4)}`;

/**
 * SDK 0.8.0 routes channel-255 database reads by the station's product description, not its model alone.
 * A level-1 station with a sub-device list uses RTC for these reads only if a linked child model is listed.
 * Use the SDK's public thing values and cached device list; no transport is opened to check the route.
 * If the list cannot be interpreted, skip conservatively rather than risk a full-table RTC read.
 */
export async function hasRtcHistoryRoute(eufy, stationSn) {
  const station = await eufy.getDevice(stationSn);
  const connect = station.thingValue("is_connect_webrtc");
  const level = connect === "true" ? 1 : Number(connect);
  if (level > 1) return true;
  if (level !== 1) return false;
  const list = station.thingValue("is_connect_webrtc_sub_device_list");
  if (!list) return true;
  let models;
  try {
    models = JSON.parse(list);
  } catch {
    return true;
  }
  if (!Array.isArray(models)) return true;
  return (await eufy.getDevices()).some(
    (d) => (d.stationSn ?? d.raw?.station_sn) === stationSn && snOf(d) !== stationSn && models.includes(d.model),
  );
}

/** The date query follows the bridge host's local timezone (TZ in a container). */
export function localHistoryDay(at) {
  const d = new Date(at);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("");
}

/** Prefer the row's explicit offset; use the host's local timezone only when none is supplied. */
function recordTime(row) {
  if (row.time_zone != null && row.time_zone !== "") return stationTime(row.start_time, row.time_zone)?.getTime();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(row.start_time ?? "")) return undefined;
  const at = new Date(row.start_time.replace(" ", "T")).getTime();
  return Number.isFinite(at) ? at : undefined;
}

/** The date-ranged SDK response can contain grouped tables, or unwrapped rows. */
function historyRows(raw) {
  if (!Array.isArray(raw)) throw new Error("unexpected motion history response");
  const grouped = raw.some((r) => r?.table_name != null);
  const rows = grouped
    ? raw
        .filter((r) => r?.table_name === "history_record_info")
        .flatMap((r) => {
          let payload;
          try {
            payload = typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload;
          } catch {
            throw new Error("invalid motion history JSON");
          }
          if (!Array.isArray(payload)) throw new Error("unexpected motion history payload");
          return payload;
        })
    : raw;
  return rows
    .filter((r) => Number.isSafeInteger(Number(r?.record_id)) && Number(r.record_id) > 0)
    .sort((a, b) => Number(a.record_id) - Number(b.record_id));
}

const sensorMotion = (r) => Number(r.device_type) === 10 && Number(r.trigger_type) === 1 && Number(r.video_type) === 0;

/**
 * One non-overlapping sweep, sharing the bridge's existing DB lock with cover/recording reads.
 * A first read is a baseline rather than replaying today's alarms. Keep regular push delivery
 * immediate. Match each history event with at most one push for that sensor by time, in either
 * order; never collapse two pushes or two distinct history IDs solely for being close together.
 */
export function createMotionHistory(ctx, clock = Date.now) {
  const { cfg, eufy } = ctx;
  const interval = cfg.motionHistoryPollMs;
  const states = new Map();
  const recent = new Map(); // sn -> unmatched push/history timestamps
  const skippedRtc = new Set();
  const timeWarnings = new Map();
  let stations = new Map();
  let scannedAt = -Infinity;
  let timer;
  let running = false;
  let pending;
  const gap = 3 * interval + READ_TIMEOUT_MS;
  const keepMs = gap + PUSH_MATCH_MS;
  const log = (message) => ctx.eventLog?.(`motion-history: ${message}`);

  function reset() {
    states.clear();
    recent.clear();
  }

  function prune(now) {
    for (const [sn, items] of recent) {
      const kept = items.filter((item) => now - item.seenAt <= keepMs);
      if (kept.length) recent.set(sn, kept);
      else recent.delete(sn);
    }
  }

  function match(sn, source, at, now) {
    prune(now);
    const items = recent.get(sn) ?? [];
    let best = -1;
    let distance = PUSH_MATCH_MS + 1;
    for (let i = 0; i < items.length; i++) {
      const diff = Math.abs(items[i].at - at);
      if (items[i].source !== source && diff <= PUSH_MATCH_MS && diff < distance) {
        best = i;
        distance = diff;
      }
    }
    if (best >= 0) {
      items.splice(best, 1);
      if (!items.length) recent.delete(sn);
      return true;
    }
    items.push({ source, at, seenAt: now });
    recent.set(sn, items);
    return false;
  }

  /** Called by the existing forwarded-event handler. False suppresses only a matching late push. */
  function forwardMotionPush(payload) {
    if (!interval || !isSensor(payload?.deviceSn) || !ctx.state.clients.size) return true;
    // The SDK's semantic motion event does not carry an occurrence timestamp; use receipt time.
    const now = clock();
    return !match(payload.deviceSn, "push", now, now);
  }

  async function discover(now) {
    if (now - scannedAt < RESCAN_MS) return;
    const found = new Map();
    for (const d of await eufy.getDevices()) {
      const sn = snOf(d);
      const station = d.stationSn ?? d.raw?.station_sn;
      if (!isSensor(sn) || !isHomeBase3(station)) continue;
      if (!found.has(station)) found.set(station, new Set());
      found.get(station).add(sn);
    }
    for (const sn of states.keys()) if (!found.has(sn)) states.delete(sn);
    for (const sn of skippedRtc) if (!found.has(sn)) skippedRtc.delete(sn);
    for (const sn of timeWarnings.keys()) if (!found.has(sn)) timeWarnings.delete(sn);
    stations = found;
    scannedAt = now;
  }

  async function readStation(stationSn, sensors) {
    if (await hasRtcHistoryRoute(eufy, stationSn)) {
      if (!skippedRtc.has(stationSn)) log(`skipping RTC station ${shortSn(stationSn)} (paged read unsupported)`);
      skippedRtc.add(stationSn);
      states.delete(stationSn);
      return;
    }
    skippedRtc.delete(stationSn);
    // Re-evaluate the date after waiting for the lock, not when joining its queue.
    let day;
    const raw = await ctx.withDbLock(() => {
      if (!running || !ctx.state.clients.size || ctx.state.flags?.sessionLost) return undefined;
      day = localHistoryDay(clock());
      return eufy.readStationTable(stationSn, "history_record_info", {
        innerCmd: 10011,
        timeoutMs: READ_TIMEOUT_MS,
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        query: {
          count: PAGE_SIZE,
          start_date: day,
          end_date: day,
          start_id: 0,
          end_id: 1,
          flag: 0,
          need_ai: 1,
          res_unzip: 1,
          update_time: "0",
          start_time: "0",
          alarm_id: "",
        },
      });
    });
    if (!running || !ctx.state.clients.size || ctx.state.flags?.sessionLost || !day) {
      reset();
      return;
    }
    const records = historyRows(raw);
    const now = clock();
    const maxId = records.reduce((max, r) => Math.max(max, Number(r.record_id)), 0);
    const previous = states.get(stationSn);
    // Re-baseline after a day change or a long gap; old movements must not trigger automations.
    if (!previous || previous.day !== day || now - previous.lastSuccess > gap) {
      states.set(stationSn, { day, lastId: maxId, lastSuccess: now });
      ctx.dbg?.(`motion-history: baseline for ${shortSn(stationSn)}: ${records.length} rows, lastId=${maxId}`);
      return;
    }
    const sent = new Set();
    let droppedTimes = 0;
    for (const row of records) {
      const id = Number(row.record_id);
      const sn = row.device_sn ?? row.deviceSn;
      if (id <= previous.lastId || sent.has(id) || !sensors.has(sn) || !sensorMotion(row)) continue;
      sent.add(id);
      const at = recordTime(row);
      if (!Number.isFinite(at) || now - at > gap || at - now > PUSH_MATCH_MS) {
        droppedTimes++;
        continue;
      }
      if (match(sn, "history", at, now)) continue;
      ctx.broadcast({
        event: "motion",
        deviceSn: sn,
        stationSn,
        source: "local-history",
        record_id: id,
        start_time: row.start_time,
      });
      log(`new motion sn=${shortSn(sn)} id=${id} history-age-ms=${now - at}`);
    }
    if (droppedTimes && now - (timeWarnings.get(stationSn) ?? -Infinity) >= TIME_WARNING_MS) {
      log(`dropped ${droppedTimes} row(s) with invalid or out-of-window timestamps for ${shortSn(stationSn)}`);
      timeWarnings.set(stationSn, now);
    }
    states.set(stationSn, { day, lastId: Math.max(previous.lastId, maxId), lastSuccess: now });
  }

  async function sweep() {
    if (!ctx.state.clients.size || ctx.state.flags?.sessionLost) {
      reset();
      return;
    }
    prune(clock());
    await discover(clock());
    for (const [stationSn, sensors] of stations) {
      if (!running) break;
      try {
        await readStation(stationSn, sensors);
      } catch (e) {
        log(
          `read failed for ${shortSn(stationSn)}: ${String(e?.message ?? e).replaceAll(stationSn, shortSn(stationSn))}`,
        );
      }
    }
  }

  function motionHistorySweep() {
    if (!running) return Promise.resolve();
    pending ??= sweep()
      .catch((e) => log(`sweep failed: ${e?.message ?? e}`))
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }

  async function tick() {
    await motionHistorySweep();
    // Wait the full configured interval after the read, including after errors. No timer pile-up.
    if (running) timer = setTimeout(() => void tick(), interval);
  }

  function startMotionHistory() {
    if (!interval || running) return;
    running = true;
    log(`enabled, interval=${interval}ms`);
    void tick();
  }

  function stopMotionHistory() {
    running = false;
    clearTimeout(timer);
    reset();
  }

  return { startMotionHistory, stopMotionHistory, motionHistorySweep, forwardMotionPush };
}
