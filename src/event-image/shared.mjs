// Pieces every "Last event" / face-roster DB read shares: the one-at-a-time DB lock and the helpers that
// pick the station P2P sessions those reads run on. Created once per createWarmup (see ../warmup.mjs).

// The global setTimeout is looked up on every call, so the tests' `mock.timers` (apis: ["setTimeout"]) drives
// it; the named `setTimeout` export of node:timers/promises is not mocked by it.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fresh DB lock: `withDbLock(fn)` runs `fn` after every earlier op has settled. */
export function createDbLock() {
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
  return withDbLock;
}

/**
 * Whether what `stationSn` holds for device `sn` dates from before the device left it. A device that is its own
 * station (standalone) records nowhere else, so a HomeBase that still lists it has only its old events.
 */
export function fromFormerStation(sn, ownStation, stationSn) {
  return ownStation === sn && stationSn !== sn;
}

/** The session/account helpers the DB reads use, bound to `eufy`. */
export function createSessionHelpers(eufy) {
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
   * A device that is its own station (`sn`) gets that one only: see {@link fromFormerStation}.
   */
  function stationsToRead(sessions, sn, ownStation) {
    const pairs = [...sessions].filter(([stationSn]) => !fromFormerStation(sn, ownStation, stationSn));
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

  /** A station's `p2p_did`, the key a stored image's `eufysecurity:` wrapper is decoded with. */
  function p2pDidOf(devs, stationSn) {
    const d = devs.find((x) => (x.sn ?? x.serialNumber) === stationSn);
    return d?.p2pDid ?? d?.raw?.p2p_did;
  }

  return { accountIdOf, stationSessions, stationsToRead, awaitSessions, p2pDidOf };
}
