// Small response/stream helpers shared by the HTTP routes (see http-routes.mjs and routes/).
import { redactSecrets } from "./redact.mjs";

export function json(res, code, body) {
  const s = redactSecrets(JSON.stringify(body));
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

export function html(res, code, body) {
  res.writeHead(code, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

export const esc = (v) => String(v).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

/**
 * The `/` landing page. The bridge is a backend (WS control + HTTP video); it has no dashboard, so the
 * add-on's ingress "Open Web UI" used to hit the catch-all 404 ("error: not found"). This renders a small
 * self-contained status page instead — inline CSS and no absolute links, so it's safe behind HA ingress —
 * and points the user at the integration, which is where their cameras actually appear.
 */
export function statusPage({
  ready,
  auth,
  sessionLost,
  pushConnected,
  pushIdleSec,
  streaming,
  idleSuspended,
  bridgeId,
}) {
  const row = (label, value, cls = "") => `<div class="row"><span>${label}</span><b class="${cls}">${value}</b></div>`;
  const dot = (ok) => `<span class="dot ${ok ? "on" : "off"}"></span>`;
  const authLine = ready
    ? `${dot(true)}Ready`
    : `${dot(false)}Not authenticated${auth?.state ? ` — ${esc(auth.state)}` : ""}`;
  const push = pushConnected ? `${dot(true)}Connected` : `${dot(false)}Idle for ${pushIdleSec}s`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="10"><title>eufy-sdk bridge</title>
<style>
:root{color-scheme:light dark}
body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#0f1115;color:#e6e6e6}
@media(prefers-color-scheme:light){body{background:#f6f7f9;color:#1b1d22}}
.card{max-width:560px;margin:0 auto;background:#171a21;border:1px solid #262b35;border-radius:12px;padding:20px 22px}
@media(prefers-color-scheme:light){.card{background:#fff;border-color:#e3e6ea}}
h1{font-size:18px;margin:0 0 2px}.sub{opacity:.6;font-size:13px;margin:0 0 16px}
.row{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid #262b35}
@media(prefers-color-scheme:light){.row{border-color:#edeff2}}
.row span{opacity:.7}.row b{font-weight:600}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;vertical-align:middle}
.dot.on{background:#3fb950}.dot.off{background:#f85149}
.warn{color:#f0883e}
.note{margin-top:18px;padding-top:14px;border-top:1px solid #262b35;font-size:13px;opacity:.8}
code{background:#262b35;padding:1px 5px;border-radius:4px}
@media(prefers-color-scheme:light){code{background:#eef0f3}}
</style></head>
<body><div class="card">
<h1>eufy-sdk bridge</h1>
<p class="sub">backend service — WS control + HTTP video + go2rtc</p>
${row("Status", authLine)}
${sessionLost ? row("Session", `${dot(false)}Lost — re-auth needed`, "warn") : ""}
${row("Push channel", push)}
${row("Active streams", streaming.length)}
${row("Idle-suspended", idleSuspended.length)}
${row("Bridge ID", esc(bridgeId ?? "—"))}
<p class="note">This is the backend bridge — there's no dashboard here. Your eufy cameras and controls appear in
Home Assistant via the <b>eufy-sdk</b> integration (<b>Settings → Devices &amp; Services</b>). Machine-readable
status: <code>/healthz</code>.</p>
</div></body></html>`;
}

/** True for the SDK's "the station's P2P session never connected" (StationUnreachableError / session timeout). */
export function isUnreachable(e) {
  return (
    e?.name === "StationUnreachableError" || /did not connect within|P2P connect timeout/.test(String(e?.message ?? e))
  );
}

/**
 * The feed's first chunk, with the feed paused so pipe() picks up from the next one. Resolves null when the
 * viewer (`res`) leaves first; rejects when the feed fails or ends before sending anything.
 */
export function firstChunk(feed, res) {
  return new Promise((resolve, reject) => {
    const settle = (fn, value) => {
      feed.off("data", onData);
      feed.off("error", onError);
      feed.off("end", onEnd);
      feed.off("close", onEnd);
      res.off("close", onLeft);
      fn(value);
    };
    const onData = (chunk) => {
      feed.pause();
      settle(resolve, chunk);
    };
    const onError = (e) => settle(reject, e);
    const onEnd = () => settle(reject, new Error("the live feed ended before its first frame"));
    const onLeft = () => settle(resolve, null);
    feed.on("error", onError);
    feed.on("end", onEnd);
    feed.on("close", onEnd);
    res.on("close", onLeft);
    if (res.destroyed) return onLeft(); // left while the feed was opening
    feed.on("data", onData);
  });
}
