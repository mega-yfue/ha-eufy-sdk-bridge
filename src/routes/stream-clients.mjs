// The per-camera P2P client leases /stream, /audio and /talkback open (see createHttpHandler).
import { streamClientFor, dropStreamClient, hasStreamClient, isSignInNeeded, signInNeeded } from "../../streams.mjs";

export function createStreamClients(ctx) {
  const { eufy } = ctx;
  // Per-camera P2P client for /stream. Production uses the module cache in streams.mjs; ctx may
  // supply its own so the route can be driven without a login (tests).
  // A standalone camera is its own station (`stationSn === sn`), so no sibling camera shares its P2P
  // session. Opening a second client alongside the control client (`eufy`) creates a competing P2P
  // session that single-session standalone devices drop; reuse `eufy` for own-station devices and
  // never pass a control-client lease to `dropClient`.
  const dedicatedStreamClient = ctx.streamClientFor ?? streamClientFor;
  const dropDedicatedClient = ctx.dropStreamClient ?? dropStreamClient;
  const controlLeases = new WeakSet();
  //
  // A camera on a T8N00 NVR streams on `eufy` too. The NVR ends a camera's running view when a second client calls
  // the same camera, so a /snapshot live burst, which runs on `eufy`, would end its /stream. On one client the two
  // share one live source. The SDK keeps the station's cameras apart there (`sessionPerCamera`).
  const usesControlClient = (sn) => {
    const stationSn = eufy && sn ? eufy.deviceState?.(sn)?.stationSn : undefined;
    return Boolean(stationSn) && (stationSn === sn || String(stationSn).startsWith("T8N00"));
  };
  // The device's model T-code from the control client's device model, or undefined. getDevice is memoized
  // (client.mjs) and filled at boot; an uncached one takes 1-2 s, so the wait is capped at `waitMs` to keep
  // /stream's first answer inside the consumer's 5 s DESCRIBE wait. Past the cap the model counts as unknown.
  const deviceModel = async (sn, waitMs = 1000) => {
    let timer;
    try {
      const device = await Promise.race([
        eufy?.getDevice(sn),
        new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
      ]);
      return device?.describe?.()?.model || undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  // Until the user has signed in there is no session for a new client to hydrate: it would log in for itself, and
  // eufy would send another code while the user types the last one. A client the camera already has can go on.
  const mustSignInFirst = (sn) => Boolean(ctx.signInPending?.()) && !usesControlClient(sn) && !hasStreamClient(sn);
  const openStreamClient = (sn, c) => {
    if (usesControlClient(sn)) {
      const lease = Promise.resolve(eufy);
      controlLeases.add(lease);
      return lease;
    }
    if (mustSignInFirst(sn)) return Promise.reject(signInNeeded(sn, ctx.state.flags.lastLogin));
    const lease = dedicatedStreamClient(sn, c);
    lease.catch((e) => {
      if (isSignInNeeded(e)) ctx.onStreamSignInNeeded?.(e.login);
    });
    return lease;
  };
  const dropClient = (sn, lease) =>
    (lease && controlLeases.has(lease)) || usesControlClient(sn) ? false : dropDedicatedClient(sn, lease);
  return { openStreamClient, dropClient, deviceModel, mustSignInFirst, usesControlClient };
}
