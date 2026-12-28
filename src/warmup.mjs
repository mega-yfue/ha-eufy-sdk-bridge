// Startup warm-ups + the on-detection "Last event" image refresh, all reading the on-HomeBase P2P
// database. Best-effort: any failure just leaves the relevant cache smaller / the image stale. Every
// DB read here shares the session's single `dbChunk`/`image` stream, so they MUST NOT overlap — a
// shared lock (`withDbLock`) serialises the face-roster warm, the boot image warm, and every live
// refresh into one at-a-time queue. Kicked off the boot critical path (they don't gate `ready`).
import fs from "node:fs";
import { normalizePushImage } from "@mega-yfue/eufy-sdk";
import path from "node:path";
import { rosterEntry, firstJsonObject } from "./faces.mjs";
import { storedThumbnailSeenAt } from "./stored-thumbnail.mjs";
import { createStationSilenceGuard } from "./station-silence.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How long after a detection to wait before pulling the fresh cover: the HomeBase needs a moment to
// finish writing the new event's crop before `history_record_info` reports it. Also debounces a burst
// (auto-track fires many pushes) down to one refresh. Override with EVENT_IMAGE_REFRESH_DELAY_MS.
const REFRESH_DELAY_MS = Number(process.env.EVENT_IMAGE_REFRESH_DELAY_MS) || 3000;

// The HomeBase writes a new event's crop SECONDS after the motion push, and not on a fixed delay — a
// single early query gets the previous cover ("unchanged") or a crop-less record, so "Last event"
// advances its date but shows the previous image. So the local-cover refresh RETRIES until a
// genuinely-new image lands (then nudges HA once and stops): every 2s from 3s to 19s after the push, where
// the crop usually lands, then escalating to 69s. A gap of N seconds delays the image by up to N seconds.
const LOCAL_REFRESH_SCHEDULE = (
  process.env.EVENT_IMAGE_REFRESH_SCHEDULE_MS || "3000,2000,2000,2000,2000,2000,2000,2000,2000,5000,10000,15000,20000"
)
  .split(",")
  .map((n) => Number(n.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);

// The fast schedule above (~69s) often expires BEFORE the HomeBase overwrites the rolling cover with
// the new frame — which is exactly why the manual "Refresh Last Event" button (pressed later) works
// when the auto-refresh didn't. So after the fast ramp, keep polling at a steady interval up to a cap,
// so the late write is caught automatically and the button becomes unnecessary. Env-tunable.
const LOCAL_REFRESH_TAIL_MS = Number(process.env.EVENT_IMAGE_REFRESH_TAIL_MS) || 30000;
const LOCAL_REFRESH_MAX_MS = Number(process.env.EVENT_IMAGE_REFRESH_MAX_MS) || 240000;

// Even the tail (LOCAL_REFRESH_MAX_MS) can expire before the HomeBase writes the crop — a busy or
// contended P2P session drops the cover fetch entirely ("no image"), and the crop only lands minutes
// later. Pressing "Refresh Last Event" then works, which is the whole tell. So when HA next fetches a
// STALE "Last event", re-attempt the local cover in the background (see autoHealEventImage) — the same
// query the button runs, made automatic. Throttled per device to keep HA's image polling from firing a
// P2P query every time; env-tunable, 0 disables the auto-heal.
const AUTOHEAL_COOLDOWN_MS = Number(process.env.EVENT_IMAGE_AUTOHEAL_COOLDOWN_MS ?? 60000);
// The manual "Refresh Last Event" (event.refresh) answers within this long. The cover query over P2P and the
// stored-thumbnail follow can run longer than the caller waits (Home Assistant gives the call 15s), so past
// this point the reply says "not yet" and the refresh finishes in the background, nudging HA if an image
// lands (ha-eufy-sdk#73).
const FORCE_REFRESH_ANSWER_MS = Number(process.env.EVENT_IMAGE_FORCE_REFRESH_ANSWER_MS) || 10000;
// A station that has answered the direct read and then leaves this many in a row unanswered, on a session
// that still reports itself connected, has its P2P session reopened; if it stays silent for as many again,
// the bridge exits for a clean restart (see station-silence.mjs). Env-tunable, 0 disables.
const SILENT_READS = Number(process.env.EVENT_IMAGE_SILENT_READS ?? 3);
// A station that has never answered the direct read and leaves DIRECT_READ_MAX_UNANSWERED of them in a row
// unanswered (a HomeBase 2 answers none) is asked latest-info without the direct read first, which saves the
// ~14 s each unanswered read waits. The direct read is sent to it again once every DIRECT_READ_RETRY_MS, and
// a station that answers it is read the direct way from then on. Env-tunable.
const DIRECT_READ_MAX_UNANSWERED = 2;
const DIRECT_READ_RETRY_MS = Number(process.env.EVENT_IMAGE_DIRECT_READ_RETRY_MS) || 10 * 60_000;

/** The leading tag of a v8 (Local Advanced Encryption) image reply. */
const V8_TAG = "v8_eufysecurity:";

/** The `imageVault` status a stopped v8 decode reports, by the SDK step it stopped at; any other is "failed". */
const VAULT_STATUS = { "no-password": "no-password", unwrap: "wrong-password", locked: "locked" };

export function createWarmup(ctx) {
  const { eufy, eventImageDir } = ctx;
  const { faceNames } = ctx.state;
  let v8PasswordHinted = false;
  const flags = ctx.state.flags ?? {};

  /** Record the v8 decode status and broadcast it when it changes. */
  function setImageVault(status) {
    if (flags.imageVault === status) return;
    flags.imageVault = status;
    ctx.broadcast?.({ event: "imageVault", state: status });
  }
  const storedThumbSeen = ctx.state.storedThumbSeen ?? new Map();

  // ── shared serialisation for every P2P DB read (they share one dbChunk/image stream per session) ──
  let dbChain = Promise.resolve();
  function withDbLock(fn) {
    const result = dbChain.then(fn, fn); // run after the previous op settles, success or failure
    dbChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** The admin/account id the P2P DB queries key off — from a shared device's member record, else the login. */
  async function accountIdOf(devs) {
    return devs.find((d) => d.raw?.member?.admin_user_id)?.raw?.member?.admin_user_id ?? eufy.api?.auth?.userId ?? "";
  }

  /**
   * The stations' own P2P sessions, which are what the DB queries here run on. `getP2pSessions()` also
   * lists per-camera MEDIA sessions (keyed `<stationSn>#live:<channel>`), opened for a camera whose
   * station session is already streaming; those carry live media only, so a DB query on one would be
   * wasted at best and disturb that camera's stream at worst.
   */
  function stationSessions() {
    return new Map([...eufy.getP2pSessions()].filter(([key]) => !String(key).includes("#live:")));
  }

  /**
   * `sessions` as `[stationSn, session]` pairs with the device's own station first (the HomeBase it hangs off,
   * or the device itself when it is its own station), then the rest in their usual order. A station that
   * never answers the history read costs a full ~14 s wait, so asking the right one first matters.
   */
  function ownStationFirst(sessions, ownStation) {
    const pairs = [...sessions];
    if (!ownStation || !sessions.has(ownStation)) return pairs;
    return [[ownStation, sessions.get(ownStation)], ...pairs.filter(([stationSn]) => stationSn !== ownStation)];
  }

  /** Sessions come up asynchronously after login — wait (up to ~20s) for at least one to appear. */
  async function awaitSessions() {
    let sessions = stationSessions();
    for (let i = 0; i < 20 && sessions.size === 0; i++) {
      await sleep(1000);
      sessions = stationSessions();
    }
    return sessions;
  }

  // Standard "read the whole table" query the app uses (inner cmd 10000). We only need the newest few
  // rows, so `count` is modest — but ordering isn't guaranteed, so we still sort by `start_time` below.
  // Kept small (50): the direct read spans many P2P datagrams, and a big response often didn't finish
  // reassembling before we parsed it, which returned no records ("no local cover found") intermittently.
  const HISTORY_TABLE_QUERY = {
    count: 50,
    start_date: "",
    end_date: "",
    start_id: 0,
    end_id: 1,
    flag: 0,
    need_ai: 1,
    res_unzip: 1,
    update_time: "0",
    start_time: "0",
    alarm_id: "",
  };

  /**
   * The on-HomeBase per-event crop path for a `history_record_info` record.
   *
   * On HomeBase-3 local storage the record has NO dedicated crop field — only a bare `thumb_path`
   * ("snapshort.jpg") that resolves to one generic rolling image (so bytes never change), plus a
   * `storage_path` = the event's recording under a per-event directory
   * (…/<yyyymmddHHMMSS>/<…>.zxvid). The event still lives beside the video, so we join the recording's
   * DIRECTORY with the thumb filename → a path that's unique per event and actually advances. Absolute
   * crop fields (other firmwares) are used as-is; a bare thumb with no storage_path is the last resort.
   */
  function cropPathOf(rec) {
    const pl = rec?.payload ?? rec;
    const absolute = pl?.crop_hb3_path || pl?.crop_path || pl?.pic_path;
    if (typeof absolute === "string" && absolute.startsWith("/")) return absolute;

    const thumb = pl?.thumb_path || pl?.thumbnail_path || absolute;
    if (typeof thumb !== "string" || !thumb) return undefined;
    if (thumb.startsWith("/")) return thumb; // already a full path
    const storage = pl?.storage_path;
    if (typeof storage === "string" && storage.includes("/")) {
      const dir = storage.slice(0, storage.lastIndexOf("/"));
      if (dir) return `${dir}/${thumb}`; // per-event dir + thumb filename
    }
    return thumb; // bare filename fallback (generic, but better than nothing)
  }

  /** Recency key for a history record; higher = newer. `record_id` is monotonic per event; fall back to
   * the `start_time`/`end_time` datetime string (epoch ms). 0 only when the firmware gives us nothing. */
  function recordTime(rec) {
    const pl = rec?.payload ?? rec;
    const rid = Number(pl?.record_id ?? rec?.record_id);
    if (Number.isFinite(rid) && rid > 0) return rid;
    const t = Date.parse(pl?.start_time ?? pl?.end_time ?? pl?.create_time ?? "");
    return Number.isFinite(t) ? t : 0;
  }

  // Stations that have answered the direct read at least once. A station that never has (a HomeBase 2
  // sends nothing back to 10000 on either channel) falls back to the latest-info query, as does one that
  // answers with zero rows, so a station whose direct read merely dropped once never swaps to the older form.
  const directReadAnswered = new Set();
  // Per station that has never answered the direct read: how many in a row went unanswered on a connected
  // session, and when the last one was sent.
  const directReadUnanswered = new Map();
  const directReadAskedAt = new Map();

  /** Whether the direct read is skipped for this station now (see DIRECT_READ_MAX_UNANSWERED). */
  function directReadSkipped(stationSn) {
    if (!stationSn || directReadAnswered.has(stationSn)) return false;
    if ((directReadUnanswered.get(stationSn) ?? 0) < DIRECT_READ_MAX_UNANSWERED) return false;
    return Date.now() - (directReadAskedAt.get(stationSn) ?? 0) < DIRECT_READ_RETRY_MS;
  }
  // Per device, the latest-info crop path last seen, and per station, how many latest-info queries in a
  // row went unanswered. One that has answered keeps being asked: a T8200 can miss three in a row and
  // answer the next. One that has not is asked at most every LATEST_INFO_RETRY_MS after three misses, never
  // given up on: a T8200 silent for a while after the bridge (or the camera) restarts answers again later,
  // and a station that never answers costs one read per interval.
  const latestInfoPath = new Map();
  const latestInfoSilent = new Map();
  const latestInfoAnswered = new Set();
  const latestInfoAskedAt = new Map();
  const LATEST_INFO_MAX_SILENT = 3;
  const LATEST_INFO_RETRY_MS = Number(process.env.EVENT_IMAGE_LATEST_INFO_RETRY_MS) || 10 * 60_000;

  const silenceGuard = createStationSilenceGuard({
    threshold: Number.isFinite(SILENT_READS) ? SILENT_READS : 3,
    recycle: async (stationSn) => {
      await eufy.getP2pSessions().get(stationSn)?.close();
      await eufy.connectStation(stationSn);
      console.log(`[bridge] station ${stationSn} connection reopened`);
    },
    restart: () => process.exit(1),
    log: (message) => console.error(message),
  });

  /** Whether a station silent on the direct read should be asked latest-info now. */
  function latestInfoDue(stationSn) {
    if (latestInfoAnswered.has(stationSn) || (latestInfoSilent.get(stationSn) ?? 0) < LATEST_INFO_MAX_SILENT)
      return true;
    return Date.now() - (latestInfoAskedAt.get(stationSn) ?? 0) >= LATEST_INFO_RETRY_MS;
  }

  /**
   * The latest-info query (inner cmd **10013**, mChannel **0**), as eufy-security-client sends it. It
   * answers one entry per device, `{device_sn, payload: {crop_hb3_path, event_count}}`, where the direct
   * read answers nothing at all.
   *
   * The crop it names may be a cached "latest" that does not advance with new events, so a device's path
   * is taken only when it differs from the last one seen, where a taken path counts as seen once its
   * image is fetched (so a failed fetch is retried); the first one is taken only when no image is on disk
   * yet. A path that never changes is therefore never persisted over a
   * newer image. Each entry is logged with its `event_count`, so a log shows whether the path advances.
   * Answers `{ taken, notTaken }`, where `taken` holds the records taken and `notTaken` maps each listed
   * device whose crop was not taken to why ("unchanged", "first seen"), or `undefined` when the station sent
   * no reply. Caller must hold the DB lock.
   */
  async function queryLatestInfoCovers(session, accountId, stationSn) {
    let chunk = "";
    const onChunk = ({ text }) => (chunk += text);
    session.on("dbChunk", onChunk);
    latestInfoAskedAt.set(stationSn, Date.now());
    session.queryDatabase("history_record_info", { accountId, innerCmd: 10013, channel: 0 });
    let obj;
    for (let i = 0; i < 20 && !Array.isArray(obj?.data); i++) {
      await sleep(200);
      obj = firstJsonObject(chunk);
    }
    session.off?.("dbChunk", onChunk);

    const entries = Array.isArray(obj?.data) ? obj.data : undefined;
    if (!entries) {
      if (!latestInfoAnswered.has(stationSn))
        latestInfoSilent.set(stationSn, (latestInfoSilent.get(stationSn) ?? 0) + 1);
      return undefined;
    }
    latestInfoSilent.delete(stationSn);
    latestInfoAnswered.add(stationSn);
    const taken = [];
    const notTaken = new Map();
    for (const rec of entries) {
      const dsn = rec?.device_sn;
      const p = cropPathOf(rec);
      if (!dsn || !p) continue;
      const prev = latestInfoPath.get(dsn);
      const take = prev === undefined ? !fs.existsSync(path.join(eventImageDir, `last-event-${dsn}.jpg`)) : p !== prev;
      if (!take) latestInfoPath.set(dsn, p); // a taken path counts as seen once its image is fetched
      ctx.eventLog?.(
        `latest-info: ${dsn} event_count=${rec.payload?.event_count} crop=${p.split("/").pop()} ` +
          `(${prev === undefined ? "first seen" : p === prev ? "unchanged" : "advanced"}${take ? ", taken" : ""})`,
      );
      if (take) taken.push({ ...rec, viaLatestInfo: true });
      else notTaken.set(dsn, prev === undefined ? "first seen" : "unchanged");
    }
    return { taken, notTaken };
  }

  /** Mark a latest-info crop as seen once its image has been fetched. */
  function noteFetched(rec, filePath) {
    if (rec?.viaLatestInfo) latestInfoPath.set(rec.device_sn, filePath);
  }

  /**
   * Query each device's LATEST event cover over P2P and return `device_sn -> on-HomeBase cover path`
   * (the plain-JPEG crop the /event-image serves).
   *
   * Uses the DIRECT table read of `history_record_info` (inner cmd **10000**, mChannel **255** — the
   * station channel), NOT the old `10013`. Per the reversed P2P catalog (eufy-mega docs/p2p/faces.md)
   * 10013 is only a "sync/poke" that returns a cached "latest" snapshot which never advances as new
   * events complete — which is why the crop came back byte-identical run-to-run and "Last event" never
   * moved; ch0 also returns nothing on a HomeBase (DB reads live on 255). We then pick, per device, the
   * record with the greatest `start_time` and use its crop path.
   *
   * A station that has never answered the direct read is asked {@link queryLatestInfoCovers} instead
   * when this one comes back empty.
   *
   * Sent twice (the first can be dropped during handshake). Caller must hold the DB lock.
   *
   * `answered` says whether the station replied at all (to the direct read, or to latest-info), so a caller
   * can tell a station that has no record for a device from one that said nothing. `notTaken` maps a device
   * latest-info listed without a crop taken to why (see {@link queryLatestInfoCovers}).
   *
   * A station that has never answered the direct read and left the last DIRECT_READ_MAX_UNANSWERED unanswered
   * is not sent it (see {@link directReadSkipped}), only latest-info.
   */
  async function queryStationCovers(session, accountId, stationSn) {
    if (directReadSkipped(stationSn)) return coversFromLatestInfo(session, accountId, stationSn);
    let chunk = "";
    const onChunk = ({ text }) => (chunk += text);
    session.on("dbChunk", onChunk);
    const send = () =>
      session.isConnected &&
      session.queryDatabase("history_record_info", { accountId, innerCmd: 10000, query: HISTORY_TABLE_QUERY });
    send();
    // The resend can land after this read has finished and the caller has released the DB lock, while the
    // next read holds the station. `queryDatabase` then throws "already reading a table", and a throw in a
    // timer callback is uncaught and exits the process. So the timer is cleared when the poll ends, and a
    // resend that still collides is dropped: it only repeats a read that is already in flight.
    const resend = setTimeout(() => {
      try {
        send();
      } catch (err) {
        ctx.dbg?.(`history query resend to ${stationSn ?? "station"} skipped: ${err?.message ?? err}`);
      }
    }, 1500);

    // Poll for a FULLY-reassembled response rather than parsing once after a fixed wait: the direct read
    // can span many datagrams, and a fixed 6s window frequently closed mid-reassembly → `firstJsonObject`
    // returned nothing → "no local cover found" even though the cover existed. Exit as soon as we have a
    // parseable object carrying `data[]`; give it up to ~14s (the resend lands at 1.5s).
    let parsed;
    for (let i = 0; i < 70; i++) {
      await sleep(200);
      const obj = firstJsonObject(chunk);
      if (obj && Array.isArray(obj.data) && obj.data.length) {
        parsed = obj;
        break;
      }
    }
    clearTimeout(resend);
    session.off?.("dbChunk", onChunk);

    let records = parsed?.data ?? firstJsonObject(chunk)?.data ?? [];
    let received = `raw ${chunk.length}B received`;
    let answered = chunk.length > 0;
    let notTaken;
    const answeredBefore = directReadAnswered.has(stationSn);
    if (chunk.length) {
      directReadAnswered.add(stationSn);
      directReadUnanswered.delete(stationSn);
      directReadAskedAt.delete(stationSn);
    } else if (stationSn && !answeredBefore && session.isConnected) {
      const unanswered = (directReadUnanswered.get(stationSn) ?? 0) + 1;
      directReadUnanswered.set(stationSn, unanswered);
      directReadAskedAt.set(stationSn, Date.now());
      if (unanswered === DIRECT_READ_MAX_UNANSWERED) {
        ctx.eventLog?.(
          `history query: ${stationSn} left ${unanswered} direct reads in a row unanswered; asking it latest-info ` +
            `only, and the direct read again every ${Math.round(DIRECT_READ_RETRY_MS / 60_000)} min`,
        );
      }
    }
    // A HomeBase 3 answers the direct read with today's rows only, so a day without events reads as zero rows.
    const answeredEmpty = !records.length && firstJsonObject(chunk)?.mIntRet === 0;
    if ((answeredEmpty || !directReadAnswered.has(stationSn)) && latestInfoDue(stationSn)) {
      const latest = await queryLatestInfoCovers(session, accountId, stationSn);
      if (latest) [records, received, answered, notTaken] = [latest.taken, undefined, true, latest.notTaken];
      else received += "; latest-info unanswered too";
    }
    if (!records.length && received) {
      // Diagnostic: distinguish "response never arrived" (chunk empty) from "arrived but unparseable /
      // no data" (chunk large) so a recurring failure points straight at transport vs shape. The station is
      // named: a refresh reads several stations in turn, and one that never answers this read (a HomeBase 2,
      // a standalone camera) otherwise looks the same as the device's own station going quiet.
      ctx.eventLog?.(`history query: no records parsed (${received})${stationSn ? ` from ${stationSn}` : ""}`);
    }
    // A read lost because the session itself dropped is the SDK's to recover, so only reads on a session
    // that still reports itself up are counted. Nothing is counted while a camera streams, so the reopen
    // never cuts off a live view.
    if (chunk.length || (session.isConnected && !ctx.state.streaming?.size)) {
      await silenceGuard.noteRead(stationSn, { answered: chunk.length > 0, answeredBefore });
    }
    return { ...coversOf(records), answered, notTaken };
  }

  /** {@link queryStationCovers} for a station whose direct read is skipped: latest-info alone, when due. */
  async function coversFromLatestInfo(session, accountId, stationSn) {
    const due = latestInfoDue(stationSn);
    const latest = due ? await queryLatestInfoCovers(session, accountId, stationSn) : undefined;
    if (!latest) {
      ctx.eventLog?.(
        `history query: no records parsed (direct read skipped; latest-info ${due ? "unanswered" : "not due"}) ` +
          `from ${stationSn}`,
      );
    }
    return { ...coversOf(latest?.taken ?? []), answered: Boolean(latest), notTaken: latest?.notTaken };
  }

  /**
   * The newest cover per device in `records`, as `{ covers, recordCount, seen }`.
   *
   * Keep the newest record per device (max start_time), then take its crop path. Ties (or a firmware
   * that omits start_time) fall back to last-wins, matching the old behaviour for that degenerate case.
   * Also track, per device, how many records mention it and the newest ts seen even when it has no crop
   * — so a stale/"unchanged" cover can be told apart from a newer record we skipped for lacking a crop.
   */
  function coversOf(records) {
    const newest = new Map(); // device_sn -> { ts, path }
    const seen = new Map(); // device_sn -> { count, maxTs, maxTsHasCrop }
    for (const rec of records) {
      const dsn = rec?.device_sn;
      if (!dsn) continue;
      const ts = recordTime(rec);
      const p = cropPathOf(rec);
      const s = seen.get(dsn) ?? { count: 0, maxTs: -1, maxTsHasCrop: false, maxTsTrigger: undefined };
      s.count += 1;
      if (ts > s.maxTs) {
        s.maxTs = ts;
        s.maxTsHasCrop = Boolean(p);
        // trigger_type on the newest record classifies it on HB3 (2=motion, 4=person). Kept even for a
        // crop-less record (a person recording the station mode didn't push still carries it).
        const tt = Number(rec?.trigger_type ?? rec?.payload?.trigger_type);
        s.maxTsTrigger = Number.isFinite(tt) ? tt : undefined;
      }
      seen.set(dsn, s);
      if (!p) continue;
      const cur = newest.get(dsn);
      if (!cur || ts >= cur.ts) newest.set(dsn, { ts, path: p, rec });
    }
    return { covers: newest, recordCount: records.length, seen };
  }

  /** A station's `p2p_did`, the key a stored image's `eufysecurity:` wrapper is decoded with. */
  function p2pDidOf(devs, stationSn) {
    const d = devs.find((x) => (x.sn ?? x.serialNumber) === stationSn);
    return d?.p2pDid ?? d?.raw?.p2p_did;
  }

  /**
   * Request one on-HomeBase cover path over P2P and return its JPEG bytes (≤8s), or undefined. A
   * HomeBase 2 answers with the image inside the `eufysecurity:` wrapper, which is unwrapped with the
   * station's `p2p_did` before the JPEG check. A reply that is still not a JPEG after that is logged with
   * its size and leading wrapper tag, so an image format the SDK cannot decode is told apart from no reply.
   */
  async function fetchImage(session, filePath, accountId, p2pDid) {
    const images = new Map();
    let undecoded;
    const onImage = ({ file, data }) => {
      const image = data ? normalizePushImage(data, p2pDid) : data;
      if (image?.[0] === 0xff && image?.[1] === 0xd8) images.set(file, image);
      else if (file === filePath && data) undecoded = Buffer.from(data);
    };
    session.on("image", onImage);
    session.requestImage(filePath, { accountId });
    for (let i = 0; i < 40 && !images.has(filePath); i++) await sleep(200);
    session.off?.("image", onImage);
    if (!images.has(filePath) && undecoded) {
      const name = filePath.split("/").pop();
      const jpeg = await decodeV8Cover(undecoded, name);
      if (jpeg) images.set(filePath, jpeg);
      else
        ctx.eventLog?.(
          `cover reply for ${name} is not a JPEG after decoding (${undecoded.length}B, starts ${wrapperTag(undecoded)})`,
        );
    }
    return images.get(filePath);
  }

  /**
   * Decode a `v8_eufysecurity:` cover with the SDK's `decodeV8Image`, which uses the owner's vault password
   * (EUFY_VAULT_PASSWORD). Returns the JPEG, or undefined when the reply is not v8 or decoding stops; the
   * step it stopped at is logged. A missing password is logged once.
   */
  async function decodeV8Cover(buf, name) {
    if (buf.subarray(0, V8_TAG.length).toString("latin1") !== V8_TAG) return undefined;
    try {
      const out = await eufy.decodeV8Image(buf);
      if (out?.jpeg?.[0] === 0xff && out.jpeg[1] === 0xd8) {
        setImageVault("ok");
        return Buffer.from(out.jpeg);
      }
      if (out?.phase !== "not-v8") setImageVault(VAULT_STATUS[out?.phase] ?? "failed");
      if (out?.phase === "no-password") {
        if (!v8PasswordHinted) {
          v8PasswordHinted = true;
          ctx.eventLog?.(
            "v8 cover: set EUFY_VAULT_PASSWORD (the app's Local Advanced Encryption password) to decode it",
          );
        }
      } else {
        ctx.eventLog?.(
          `v8 cover ${name}: not decoded, stopped at ${out?.phase ?? "unknown"}${out?.detail ? ` (${out.detail})` : ""}`,
        );
      }
    } catch (e) {
      setImageVault("failed");
      ctx.eventLog?.(`v8 cover ${name}: decode failed: ${e?.message ?? e}`);
    }
    return undefined;
  }

  /**
   * The leading tag of an image reply: the printable text up to and including its first `:` within 24 bytes
   * (`v8_eufysecurity:`), else the first 8 bytes as hex. Stops at the first `:`, so the serial and code a
   * wrapper carries after it are never logged.
   */
  function wrapperTag(buf) {
    const head = buf.subarray(0, 24).toString("latin1");
    const colon = head.indexOf(":");
    if (colon > 0 && /^[\x20-\x7e]+$/.test(head.slice(0, colon))) return `"${head.slice(0, colon + 1)}"`;
    return `0x${buf.subarray(0, 8).toString("hex")}`;
  }

  /** Persist bytes to last-event-<sn>.jpg only when they differ from what's on disk; report whether it changed. */
  function persistIfChanged(dsn, data) {
    const file = path.join(eventImageDir, `last-event-${dsn}.jpg`);
    let prev;
    try {
      prev = fs.readFileSync(file);
    } catch {
      prev = undefined;
    }
    if (prev && prev.equals(data)) return false;
    fs.writeFileSync(file, data);
    return true;
  }

  /**
   * The `trigger_type` of a device's freshest `history_record_info` record, across its connected
   * station(s), or `undefined` if nothing readable. Used by the night-vision person upgrade (#35): on
   * HomeBase 3, `2` = motion recording, `4` = person recording. Reuses the cover-refresh DB read and is
   * serialised against it.
   */
  function latestTriggerType(sn) {
    return withDbLock(async () => {
      if (!sn) return undefined;
      try {
        const sessions = stationSessions();
        if (!sessions.size) return undefined;
        const devs = await eufy.getDevices();
        const accountId = await accountIdOf(devs);
        let best = { ts: -1, trigger: undefined };
        for (const [, session] of sessions) {
          if (!session.isConnected) continue;
          const { seen } = await queryStationCovers(session, accountId);
          const s = seen?.get(sn);
          if (s && s.maxTs > best.ts) best = { ts: s.maxTs, trigger: s.maxTsTrigger };
        }
        return best.trigger;
      } catch (e) {
        console.error(`[bridge] latestTriggerType for ${sn} failed: ${e?.message ?? e}`);
        return undefined;
      }
    });
  }

  /**
   * Build the face-recognition roster from each connected HomeBase's own `person_basic_info` table, read by
   * the SDK (`getStationFaces`). Faces are account-wide, so every station's rows merge into one map. Runs
   * under the DB lock: the SDK's read shares the session's `dbChunk` stream with the history reads here.
   * A station that fails just contributes nothing, and `personDetected` falls back to Unknown for its ids.
   */
  async function warmFaceRoster() {
    return withDbLock(async () => {
      for (const [stationSn] of await awaitSessions()) {
        try {
          let added = 0;
          for (const row of await eufy.getStationFaces(stationSn)) {
            const entry = rosterEntry(row);
            if (!entry) continue;
            if (!faceNames.has(entry[0])) added++;
            faceNames.set(...entry);
          }
          if (added) console.log(`[bridge] face roster: +${added} person(s) (${faceNames.size} total)`);
        } catch (e) {
          console.error(`[bridge] face roster from ${stationSn} failed: ${e?.message ?? e}`);
        }
      }
    });
  }

  /**
   * Warm the "Last event" thumbnails from LOCAL (HomeBase) storage, so images are populated on first HA
   * load even before any live push. This is the only startup source for local-storage accounts (the cloud
   * events/list + cover_path are empty without cloud storage), and — because push notifications on such
   * accounts carry no `pic_url` — {@link refreshLastEventImageFor} is also the only LIVE source, so this
   * path and that one share the same helpers.
   */
  async function warmLastEventImages() {
    return withDbLock(async () => {
      try {
        const devs = await eufy.getDevices();
        const accountId = await accountIdOf(devs);
        for (const [stationSn, session] of await awaitSessions()) {
          for (let i = 0; i < 30 && !session.isConnected; i++) await sleep(500); // await handshake
          if (!session.isConnected) continue;

          const { covers } = await queryStationCovers(session, accountId, stationSn);
          if (!covers.size) continue;

          for (const [dsn, { path: filePath }] of covers) {
            const data = await fetchImage(session, filePath, accountId, p2pDidOf(devs, stationSn));
            if (data) noteFetched(covers.get(dsn).rec, filePath);
            else ctx.eventLog?.(`warm: ${dsn} — cover fetch returned no image (crop=${filePath.split("/").pop()})`);
            if (data && persistIfChanged(dsn, data)) {
              console.log(`[bridge] warmed last-event image for ${dsn} (${data.length}B, local)`);
            }
          }
        }
      } catch (e) {
        console.error(`[bridge] warm last-event images failed: ${e?.message ?? e}`);
      }
    });
  }

  /**
   * Pull the freshest local cover for ONE device from HomeBase storage and persist it to
   * last-event-<sn>.jpg. This is what actually advances "Last event" on a local-storage account: the SDK's
   * push-thumbnail cache (`camera.snapshotStored()`) stays empty because such accounts' pushes carry no
   * cloud `pic_url`, so /event-image would otherwise serve the boot-warmed image forever. Returns true when
   * the bytes changed (so the caller can nudge HA to re-fetch). Serialised against every other DB read.
   */
  function refreshLastEventImageFor(sn) {
    return withDbLock(async () => {
      if (!sn) return false;
      try {
        const sessions = stationSessions();
        if (!sessions.size) return false;
        const devs = await eufy.getDevices();
        const accountId = await accountIdOf(devs);
        const ownStation = devs.find((d) => d.sn === sn)?.stationSn;
        for (const [stationSn, session] of ownStationFirst(sessions, ownStation)) {
          if (!session.isConnected) continue;
          const { covers, recordCount, seen, answered, notTaken } = await queryStationCovers(
            session,
            accountId,
            stationSn,
          );
          const entry = covers.get(sn);
          // Latest-info listed the device but its crop was not taken: the station answered, and the cover it
          // names is the one already fetched (or, first seen, older than the image on disk).
          if (!entry && notTaken?.has(sn)) {
            ctx.eventLog?.(
              `local refresh: ${sn} — no new cover on station ${stationSn} (latest-info crop ${notTaken.get(sn)})`,
            );
            return false;
          }
          if (!entry) {
            // Diagnostic: did this station return records for this device at all? If it has a newer record
            // whose newest ts carries NO crop, that's "HomeBase wrote the event but not (yet) a crop";
            // if no records mention it, this simply isn't its station.
            const s = seen?.get(sn);
            if (s) {
              ctx.eventLog?.(
                `local refresh: ${sn} — no crop in its ${s.count} record(s) here ` +
                  `(newest ts=${s.maxTs}, hasCrop=${s.maxTsHasCrop}; ${recordCount} total)`,
              );
            }
            // The device's own station answered without a cover for it: its records live there and nowhere
            // else, so reading the other stations would only wait out the ones that never answer.
            if (stationSn === ownStation && answered) {
              ctx.eventLog?.(`local refresh: ${sn} — no local cover found on its station ${ownStation}`);
              return false;
            }
            continue; // this device isn't on this station — try the next
          }
          const filePath = entry.path;
          const crop = filePath.split("/").pop();
          const data = await fetchImage(session, filePath, accountId, p2pDidOf(devs, stationSn));
          if (!data) {
            ctx.eventLog?.(`local refresh: ${sn} — cover fetch returned no image (crop=${crop})`);
            return false;
          }
          noteFetched(entry.rec, filePath);
          if (persistIfChanged(sn, data)) {
            ctx.eventLog?.(
              `local refresh: ${sn} → last-event image updated (${data.length}B, local) ` +
                `[ts=${entry.ts} crop=${crop} of ${recordCount} recs]`,
            );
            return true;
          }
          ctx.eventLog?.(
            `local refresh: ${sn} — cover unchanged (${data.length}B) [ts=${entry.ts} crop=${crop} of ${recordCount} recs]`,
          );
          // One-shot structure dump on the failing path: the picked record's field names + a truncated
          // JSON, so we can find the REAL per-event crop-path field and timestamp (crop_hb3_path here is a
          // generic rolling "snapshort.jpg" and start_time reads 0). Trimmed to keep the log sane.
          try {
            const rec = entry.rec ?? {};
            const keys = Object.keys(rec).join(",");
            const pkeys = Object.keys(rec.payload ?? {}).join(",");
            ctx.eventLog?.(`local refresh: ${sn} — record keys=[${keys}] payload=[${pkeys}]`);
            ctx.eventLog?.(`local refresh: ${sn} — record sample=${JSON.stringify(rec).slice(0, 700)}`);
          } catch {
            /* best-effort diagnostic */
          }
          return false;
        }
        ctx.eventLog?.(`local refresh: ${sn} — no local cover found on any connected station`);
        return false;
      } catch (e) {
        console.error(`[bridge] local refresh for ${sn} failed: ${e?.message ?? e}`);
        return false;
      }
    });
  }

  /**
   * Advance "Last event" from the SDK's PUSHED thumbnail (cloud `pic_url`) — the path a doorbell / cloud
   * camera uses (its P2P `history_record_info` returns nothing, so {@link refreshLastEventImageFor} can't
   * help it). `StoredImageCache` downloads the thumbnail lazily and emits no "ready" event, so right after
   * the push `snapshotStored()` is often still `pending`/`download-failed`; HA's immediate fetch then gets
   * the stale disk copy and never re-fetches. So we retry across a bounded window and persist+report the
   * moment a NEW image lands, letting the caller nudge HA. `not-observed`/`invalid-image` mean there is no
   * pushed thumbnail (a pure local-storage cam) — give up immediately and let the P2P path handle it.
   *
   * While the new thumbnail downloads, `snapshotStored()` keeps returning the PREVIOUS event's image rather
   * than `pending`. With `waitForNew` (a detection just arrived), bytes equal to the image persisted before
   * the call are that previous image, so we keep polling instead of taking them as the answer.
   */
  async function refreshStoredSnapshotFor(sn, { waitForNew = false } = {}) {
    // A retained thumbnail belongs to this detection only if it first appeared after the detection began
    // and is not the image already persisted then. One seen earlier is a previous event's, and on a
    // local-storage account the disk may hold a newer HomeBase cover, so it must not be persisted over it
    // (ha-eufy-sdk-bridge#97). The first-seen record is shared with /event-image, so an image HA's own
    // fetch saw (and persisted) between polls still counts as new.
    const since = Date.now();
    let before;
    try {
      before = fs.readFileSync(path.join(eventImageDir, `last-event-${sn}.jpg`));
    } catch {
      // nothing persisted yet
    }
    let cam;
    try {
      cam = (await eufy.getDevice(sn)).camera?.();
    } catch {
      return false;
    }
    if (!cam?.snapshotStored) return false;
    for (let i = 0; i < 12; i++) {
      // ~30s total (12 × 2.5s) — long enough for a slow cloud thumbnail download to land.
      let jpeg;
      try {
        jpeg = await cam.snapshotStored();
      } catch (e) {
        const reason = e?.reason ?? e?.message ?? e;
        if (reason !== "pending" && reason !== "download-failed") return false; // not-observed / invalid
        await sleep(2500);
        continue;
      }
      const seenAt = jpeg?.length ? storedThumbnailSeenAt(storedThumbSeen, sn, jpeg) : -1;
      if (seenAt >= since && !before?.equals(jpeg)) {
        persistIfChanged(sn, jpeg);
        ctx.eventLog?.(`stored snapshot: ${sn} → last-event image updated (${jpeg.length}B, push)`);
        return true;
      }
      if (!waitForNew) return false; // only an earlier event's thumbnail — nothing new to nudge about
      await sleep(2500); // still the previous event's image: its successor is downloading
    }
    ctx.eventLog?.(`stored snapshot: ${sn} — no push thumbnail landed in time`);
    return false;
  }

  /** Nudge HA to re-pull /event-image — the detection broadcast already fetched the (stale) image, so
   *  without this HA would not update until its next poll. */
  const nudge = (sn, changed) => {
    if (changed) ctx.broadcast?.({ event: "eventImageUpdated", deviceSn: sn });
  };

  // In-flight guard per device for the local-cover retry: a burst of pushes (auto-track fires many)
  // collapses to the one loop already running for that device.
  const pendingRefresh = new Set(); // sn
  function onDetectionRefresh(sn) {
    if (!sn) return;
    // Pushed cloud thumbnail: followed on EVERY detection, outside the guard. Each detection carries its
    // own thumbnail, and the local-cover loop below can run for minutes, so a guarded follow would leave
    // every detection inside that window showing the one before it. Nudge if it lands.
    void refreshStoredSnapshotFor(sn, { waitForNew: true }).then((changed) => nudge(sn, changed));
    if (pendingRefresh.has(sn)) return;
    pendingRefresh.add(sn);
    // On-HomeBase local cover (local-storage cams): RETRY across the escalating schedule until a fresh
    // image lands — the HomeBase writes the new crop a few seconds after the push, so a single early
    // query is exactly what leaves "Last event" one image behind. Stop at the first genuine change.
    void (async () => {
      try {
        // Fast escalating ramp for the common case, then a steady tail up to LOCAL_REFRESH_MAX_MS so a
        // late crop write is still caught without the user pressing "Refresh Last Event". Stop at the
        // first genuine change.
        let elapsed = 0;
        for (let i = 0; elapsed < LOCAL_REFRESH_MAX_MS; i++) {
          const delay = i < LOCAL_REFRESH_SCHEDULE.length ? LOCAL_REFRESH_SCHEDULE[i] : LOCAL_REFRESH_TAIL_MS;
          await sleep(delay);
          elapsed += delay;
          if (await refreshLastEventImageFor(sn)) {
            nudge(sn, true);
            return;
          }
        }
        ctx.eventLog?.(
          `local refresh: ${sn} — no fresh crop after ${Math.round(elapsed / 1000)}s; ` +
            `will catch on the next detection (or press "Refresh Last Event")`,
        );
      } finally {
        pendingRefresh.delete(sn);
      }
    })();
  }

  /**
   * Force an immediate "Last event" image refresh for a device, bypassing the debounce/retry schedule —
   * runs both sources once, right now, and nudges HA if a fresh image lands. Backs the manual "Refresh
   * Last Event" control, and answers whether the image actually changed so the caller can report it.
   */
  async function forceRefreshEventImage(sn, { answerWithinMs = FORCE_REFRESH_ANSWER_MS } = {}) {
    if (!sn) return false;
    const work = Promise.all([
      refreshStoredSnapshotFor(sn).catch(() => false),
      refreshLastEventImageFor(sn).catch(() => false),
    ]).then(([stored, local]) => {
      const changed = Boolean(stored || local);
      nudge(sn, changed); // reaches HA even when the caller already had its answer
      ctx.eventLog?.(`force refresh: ${sn} → ${changed ? "image updated" : "no newer image available yet"}`);
      return changed;
    });
    let timer;
    const answer = new Promise((resolve) => {
      timer = setTimeout(() => {
        ctx.eventLog?.(`force refresh: ${sn} still running after ${answerWithinMs}ms — finishing in the background`);
        resolve(false);
      }, answerWithinMs);
    });
    try {
      return await Promise.race([work, answer]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Self-heal a stale "Last event" image when HA next fetches it. The on-detection retry
   * ({@link onDetectionRefresh}) gives up after {@link LOCAL_REFRESH_MAX_MS} if the HomeBase hasn't
   * written the crop yet (or a contended P2P session dropped the fetch); the crop then lands later and
   * the image sits stale until the next detection or a manual "Refresh Last Event". Calling this from the
   * `/event-image` route re-attempts the local cover in the BACKGROUND — the same query the button runs —
   * so a later fetch picks up the fresh image with no button press. Fire-and-forget: the HTTP response
   * still serves the current copy immediately; a genuinely-new image nudges HA to re-pull.
   *
   * Guards against churning the P2P session: it does nothing while an on-detection refresh
   * ({@link pendingRefresh}) or an earlier auto-heal is already in flight for this device, and it
   * self-throttles per device to at most one attempt per {@link AUTOHEAL_COOLDOWN_MS} (0 disables). Only the
   * local-cover path is retried, which is the one that gets stuck; a pushed-thumbnail (cloud) cam heals
   * through its own retry window.
   */
  const lastAutoHeal = new Map(); // sn -> ts of the last auto-heal attempt
  // Kept apart from pendingRefresh: this is a single attempt, so a detection that arrives during it must still
  // start its own retry loop. The DB lock keeps their cover queries from overlapping.
  const pendingAutoHeal = new Set(); // sn
  function autoHealEventImage(sn) {
    if (!sn || !AUTOHEAL_COOLDOWN_MS || pendingRefresh.has(sn) || pendingAutoHeal.has(sn)) return;
    const now = Date.now();
    if (now - (lastAutoHeal.get(sn) ?? 0) < AUTOHEAL_COOLDOWN_MS) return;
    lastAutoHeal.set(sn, now);
    pendingAutoHeal.add(sn);
    void refreshLastEventImageFor(sn)
      .then((changed) => nudge(sn, changed))
      .catch(() => {})
      .finally(() => pendingAutoHeal.delete(sn));
  }

  // EUFY_LOCAL_EVENT_REFRESH=0 (bridge #139): skip the HomeBase/local-storage P2P reads for an account
  // where they return nothing but still hammer the camera — the on-detection cover refresh, the startup
  // face-roster + last-event warm-ups, and the /event-image auto-heal. The push-thumbnail path
  // (refreshStoredSnapshotFor), explicit /event-image force (forceRefreshEventImage) and live streaming
  // are untouched.
  const localEventRefresh = ctx.cfg?.localEventRefresh !== false; // EUFY_LOCAL_EVENT_REFRESH, from loadConfig().cfg
  const noop = () => {};
  const noopAsync = async () => {};
  return {
    warmFaceRoster: localEventRefresh ? warmFaceRoster : noopAsync,
    warmLastEventImages: localEventRefresh ? warmLastEventImages : noopAsync,
    refreshLastEventImageFor,
    refreshStoredSnapshotFor,
    onDetectionRefresh: localEventRefresh ? onDetectionRefresh : noop,
    forceRefreshEventImage,
    autoHealEventImage: localEventRefresh ? autoHealEventImage : noop,
    latestTriggerType,
    withDbLock,
  };
}
