// Push a device's reachability when it flips, so a host need not poll `devices.list` / `device.state` for it.
// The facts are the summary's own (`liveness` in device-view.mjs): `p2pReachable`, `availability` and
// `lastSeenMs`. They are re-read only from state the bridge already holds (the SDK's session map, its
// `deviceState` / `deviceAvailability` caches and the last-heard clock), so a check sends nothing to a device
// and never lists devices: the device objects come from the bridge's own `deviceList()` reads.
//
// A device's first check records its facts without an event, so boot and a newly listed device are silent.
// After that an `availabilityChanged` event goes out when `p2pReachable` or `availability` differs from the
// last check. `lastSeenMs` rides along but does not trigger one on its own: it advances on every cloud report.

export function createAvailability(ctx) {
  const devices = new Map(); // sn -> the SDK Device last handed out by deviceList()
  const last = new Map(); // sn -> { p2pReachable, availability } from the previous check

  /** Read the current facts for one device; `undefined` when the device cannot be read. */
  function factsOf(dev) {
    try {
      const f = ctx.livenessOf(dev);
      return { p2pReachable: f.p2pReachable === true, availability: f.availability, lastSeenMs: f.lastSeenMs };
    } catch {
      return undefined;
    }
  }

  /** Re-check one device and broadcast `availabilityChanged` when its reachability flipped. */
  function checkAvailability(sn) {
    const dev = sn && devices.get(sn);
    if (!dev) return;
    const facts = factsOf(dev);
    if (!facts) return;
    const prev = last.get(sn);
    last.set(sn, { p2pReachable: facts.p2pReachable, availability: facts.availability });
    if (!prev || (prev.p2pReachable === facts.p2pReachable && prev.availability === facts.availability)) return;
    ctx.broadcast?.({
      event: "availabilityChanged",
      deviceSn: sn,
      p2pReachable: facts.p2pReachable,
      ...(facts.availability ? { availability: facts.availability } : {}),
      ...(typeof facts.lastSeenMs === "number" ? { lastSeenMs: facts.lastSeenMs } : {}),
    });
  }

  /** Re-check every known device: on a station session opening or closing, and on the periodic tick. */
  function checkAllAvailability() {
    for (const sn of devices.keys()) checkAvailability(sn);
  }

  /**
   * Take the device list `deviceList()` just read as the set to watch. A device seen for the first time is
   * checked at once, which records its baseline without an event; a device no longer listed is dropped.
   */
  function trackAvailability(list) {
    const listed = new Set();
    for (const dev of list ?? []) {
      if (!dev?.sn) continue;
      listed.add(dev.sn);
      const isNew = !devices.has(dev.sn);
      devices.set(dev.sn, dev);
      if (isNew) checkAvailability(dev.sn);
    }
    for (const sn of devices.keys()) if (!listed.has(sn)) forgetAvailability(sn);
  }

  /** Stop watching a device that left the account. */
  function forgetAvailability(sn) {
    devices.delete(sn);
    last.delete(sn);
  }

  return { trackAvailability, checkAvailability, checkAllAvailability, forgetAvailability };
}
