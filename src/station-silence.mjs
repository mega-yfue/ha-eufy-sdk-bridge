// Recover a station that stops answering the direct `history_record_info` read on a session that still
// reports itself connected.
//
// On a local-storage account the pushes carry no thumbnail, so "Last event" advances only through that
// read. A HomeBase 3 has been seen to stop answering it ("raw 0B received" on every read) while its P2P
// heartbeat, the push channel and /healthz all stay healthy, so every camera's "Last event" freezes until
// the bridge is restarted by hand. Closing and reopening the station's P2P session brings the answers back.
//
// So: a station that has answered at least once and then leaves `threshold` reads in a row unanswered has
// its session closed and reopened (`recycle`). If it stays silent, it is reopened again after a pause that
// doubles each time, from `retryMs` up to `retryMaxMs`, until it answers. Only that station is touched: the
// other cameras, live events and doorbell rings do not depend on it, so it never ends the process. A station
// that has never answered is not counted (one that is down, or a HomeBase 2, which never answers this read).
// `threshold` 0 turns the guard off.
export function createStationSilenceGuard({
  threshold = 3,
  retryMs = 10 * 60_000,
  retryMaxMs = 2 * 60 * 60_000,
  recycle,
  log = () => {},
  now = () => Date.now(),
}) {
  const silentReads = new Map(); // stationSn -> consecutive silent reads since it was last reopened
  const reopened = new Map(); // stationSn -> { pauseMs, nextAt } for a station reopened since it last answered

  async function noteRead(stationSn, { answered, answeredBefore }) {
    if (!threshold || !stationSn) return; // a read made without naming its station is not counted
    if (answered) {
      silentReads.delete(stationSn);
      if (reopened.delete(stationSn)) log(`[bridge] station ${stationSn} answers database reads again`);
      return;
    }
    if (!answeredBefore) return;
    const count = (silentReads.get(stationSn) ?? 0) + 1;
    silentReads.set(stationSn, count);
    const last = reopened.get(stationSn);
    if (count < threshold || (last && now() < last.nextAt)) return;

    silentReads.delete(stationSn);
    const pauseMs = last ? Math.min(last.pauseMs * 2, retryMaxMs) : retryMs;
    log(
      `[bridge] station ${stationSn} ${last ? "is still not answering" : "stopped answering"} database reads ` +
        `(${count} in a row) - reopening its connection; next try in ${Math.round(pauseMs / 60_000)} min if it stays silent`,
    );
    try {
      await recycle(stationSn);
    } catch (e) {
      log(`[bridge] reopening station ${stationSn} failed: ${e?.message ?? e}`);
    }
    reopened.set(stationSn, { pauseMs, nextAt: now() + pauseMs });
  }

  return { noteRead };
}
