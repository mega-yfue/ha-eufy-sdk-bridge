// A cap on the live calls the bridge itself holds open to one station.
//
// An NVR or HomeBase serves only so many live calls at once: a T8N00 on firmware 1.3.3.8 streamed four cameras
// cleanly, and a fifth call timed out at its first frame. Past the limit, calls are refused or decode with missing
// reference frames. A dashboard of live tiles plus live-still bursts reaches that limit without anyone noticing.
//
// A call is counted per key, not per request: requests that share one live source (overlapping /stream requests,
// /stream and /audio of one camera on its stream client, two bursts of one camera on the control client) hold
// one slot between them. Keys are chosen by the callers (routes/stream.mjs, routes/snapshot.mjs).

/**
 * @param {object} opts
 * @param {number} opts.max live calls allowed per station; 0 (or less) means no cap, and every acquire succeeds
 * @param {(sn: string) => string | undefined} opts.stationOf the station serial a device's calls go through,
 *   or undefined when unknown; a device with no known station is not capped
 */
export function createStationCalls({ max = 0, stationOf = () => undefined } = {}) {
  const held = new Map(); // stationSn -> Map<key, holders>
  let notify;
  let changed;
  const renew = () => (changed = new Promise((resolve) => (notify = resolve)));
  renew();

  const station = (sn) => {
    try {
      return stationOf(sn) || undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * Take a slot for `key` on `sn`'s station: a release function, or null when the station is at the cap and
   * `key` holds no slot yet. Calling the release more than once has no further effect.
   */
  function tryAcquire(sn, key) {
    const st = max > 0 ? station(sn) : undefined;
    if (!st) return () => {};
    let keys = held.get(st);
    if (!keys) held.set(st, (keys = new Map()));
    if (!keys.has(key) && keys.size >= max) return null;
    keys.set(key, (keys.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = keys.get(key) - 1;
      if (left > 0) keys.set(key, left);
      else keys.delete(key);
      if (!keys.size && held.get(st) === keys) held.delete(st);
      const wake = notify;
      renew();
      wake();
    };
  }

  /** As tryAcquire, but waits up to `waitMs` for a slot to free before giving up with null. */
  async function acquire(sn, key, waitMs = 0) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const release = tryAcquire(sn, key);
      if (release) return release;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      let timer;
      await Promise.race([changed, new Promise((resolve) => (timer = setTimeout(resolve, left)))]);
      clearTimeout(timer);
    }
  }

  /** `{ station, open, max }` for `sn`'s station: the calls the bridge holds there now. */
  function usage(sn) {
    const st = station(sn);
    return { station: st, open: held.get(st)?.size ?? 0, max };
  }

  return { tryAcquire, acquire, usage };
}
