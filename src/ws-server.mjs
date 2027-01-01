// The WebSocket control plane: state, events, and auth over one socket. Attaches to the shared HTTP
// server so a client can reach /ws to drive 2FA/captcha before the bridge is authenticated. Owns the
// client set and the two fan-out helpers (`send`, `broadcast`) that the rest of the bridge publishes
// through — returned so server.mjs can hang them on ctx for auth.mjs / boot.mjs / http-routes.mjs.
import { WebSocketServer } from "ws";
import { listLightEffects } from "@mega-yfue/eufy-sdk";
import { SOLIX_CONTROLS, SOLIX_DISABLED } from "./solix.mjs";
import { redactSecrets } from "./redact.mjs";
import { cameraViews, cameraView, validView, viewOutputs } from "./camera-views.mjs";
import { takeScreenshot } from "./screenshot.mjs";
import { createSirenActions } from "./siren-action.mjs";
import { watchUnansweredActuation } from "./command-ack.mjs";

// How long the device lookup before a treat toss may take. The SDK sends a toss within 10 s of being asked or
// not at all, and a host gives up on a `device.action` after its own wait (15 s in the Home Assistant
// integration): a toss that reached the SDK after a slow lookup could otherwise land after the host reported
// failure, and a press made again on that report would be a second treat. Overridable as
// `ctx.tossLookupBudgetMs` (tests).
const TOSS_LOOKUP_BUDGET_MS = 3_000;

// Commands that require an authenticated eufy session — gated in one place before dispatch. (auth.* and
// solix.* run before this gate, so a client can drive 2FA/captcha and Solix while eufy is still pending.)
const AUTHED_COMMANDS = new Set([
  "devices.list",
  "device.state",
  "device.personHistory",
  "device.properties",
  "device.set",
  "device.action",
  "device.reboot",
  "event.refresh",
  "screen.take",
  "light.effects",
  "config.get",
  "config.set",
  "stream.start",
  "stream.stop",
]);

/**
 * Run one login step a client drives and log what eufy made of it. The client gets the same result in its
 * reply, but a frontend can reduce it to "not accepted" or "unknown error", and the bridge log said nothing,
 * so a wrong answer, an expired captcha and a cooldown looked the same. The answer or code is never logged.
 */
export async function loggedAuthStep(step, run, log = console) {
  let result;
  try {
    result = await run();
  } catch (e) {
    const code = e?.code != null ? ` (code ${e.code})` : "";
    const wait = Number.isFinite(e?.retryAfterMs) ? `; eufy asks to wait ${Math.ceil(e.retryAfterMs / 1000)} s` : "";
    log.error(`[bridge] login: ${step} refused by eufy${code}: ${e?.message ?? e}${wait}`);
    throw e;
  }
  const outcome =
    result?.status === "ok"
      ? "accepted, logged in"
      : result?.status === "2fa"
        ? `accepted, eufy sent a verification code${result.method ? ` by ${result.method}` : ""}`
        : result?.status === "captcha"
          ? result.retry
            ? "not accepted by eufy, a new captcha was issued (wrong or expired answer)"
            : "eufy asks for a captcha"
          : `answered with status ${result?.status}`;
  log.log(`[bridge] login: ${step} ${outcome}`);
  return result;
}

export function createWsServer(ctx, httpServer) {
  const { cfg, eufy, SCHEMA_VERSION, DEBUG, dbg } = ctx;
  const sirenActions = createSirenActions();
  const { flags, clients } = ctx.state;

  const send = (ws, obj) => {
    if (ws.readyState === ws.OPEN) ws.send(redactSecrets(JSON.stringify(obj)));
  };
  const broadcast = (obj) => {
    const s = redactSecrets(JSON.stringify(obj));
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(s);
  };

  // The client behind a /stream that is live for this camera, or null when none is (or its login failed).
  const liveClientFor = async (sn) => {
    const lease = ctx.state.activeStreams?.get(sn)?.lease;
    if (!lease) return null;
    try {
      return await lease;
    } catch {
      return null; // that session failed meanwhile: the control client takes the command
    }
  };

  // The device as seen through the session of a /stream that is live for it, or null when none is.
  const liveDeviceFor = async (sn) => {
    const live = await liveClientFor(sn);
    if (!live) return null;
    try {
      return await live.getDevice(sn);
    } catch {
      return null; // that session failed meanwhile: the control client takes the command
    }
  };

  // The smart-light effect gallery is account-wide and costs several HTTP round-trips to enumerate,
  // so fetch it once and cache it (a client can force a refresh with `{ refresh: true }`).
  let effectsCache = null;

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
  wss.on("connection", (ws) => {
    clients.add(ws);
    // On connect, tell the client the schema AND the current auth state, so a frontend knows immediately
    // whether it must drive a 2FA/captcha step before anything else works.
    send(ws, {
      event: "hello",
      schemaVersion: SCHEMA_VERSION,
      bridgeId: ctx.bridgeId,
      auth: ctx.authStatus(),
      imageVault: flags.imageVault,
    });
    ws.on("close", () => clients.delete(ws));
    ws.on("message", (raw) => handleMessage(ws, raw).catch((e) => console.error("[bridge] ws:", e)));
  });

  async function handleMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { ok: false, error: "bad json" });
    }
    const { id, cmd } = msg;
    if (DEBUG) {
      const bits = [`cmd=${cmd}`];
      if (msg.sn != null) bits.push(`sn=${msg.sn}`);
      if (msg.name != null) bits.push(`name=${msg.name}`);
      if (msg.value !== undefined) bits.push(`value=${JSON.stringify(msg.value)}`);
      dbg("ws recv", bits.join(" ")); // NB: 2FA code / captcha (msg.code/msg.captcha) never logged
    }
    const reply = (extra) => send(ws, { id, ok: true, ...extra });
    const fail = (error) => send(ws, { id, ok: false, error: String(error?.message ?? error) });
    // Reject a bad request by throwing — the outer catch renders it as { ok:false, error }, the same
    // client-visible result as `return fail(...)`, so the shared guards below don't thread a return.
    const reject = (message) => {
      throw new Error(message);
    };
    try {
      // Anker Solix control commands (table above) all share the same enable + target-device guards, so
      // dispatch them here instead of repeating those two lines in ~10 near-identical switch cases.
      const control = SOLIX_CONTROLS[cmd];
      if (control) {
        const fn = ctx[control.fn] ?? reject(SOLIX_DISABLED);
        if (!msg.deviceSn) reject(`${cmd} needs ${control.needs}`);
        for (const field of control.req ?? []) if (msg[field] == null) reject(`${cmd} needs ${control.needs}`);
        if (control.check && !control.check(msg)) reject(`${cmd} needs ${control.needs}`);
        return reply(control.out(msg, await control.run(fn, msg)));
      }

      // Everything else that isn't auth/Solix-status needs an authenticated eufy session.
      if (AUTHED_COMMANDS.has(cmd) && !flags.ready) {
        return fail("not authenticated — query auth.status and complete 2FA/captcha first");
      }

      switch (cmd) {
        // ── auth ──
        case "auth.status":
          return reply({ auth: ctx.authStatus(), bridgeId: ctx.bridgeId });
        case "auth.submit": {
          // A 2FA code (`code`) or a captcha answer (`captcha`). The pending id/token is held in the SDK.
          if (msg.captcha != null)
            await ctx.applyLogin(await loggedAuthStep("captcha answer", () => eufy.solveCaptcha(String(msg.captcha))));
          else if (msg.code != null)
            await ctx.applyLogin(
              await loggedAuthStep("verification code", () => eufy.submitVerifyCode(String(msg.code))),
            );
          else return fail("auth.submit needs { code } (2FA) or { captcha } (captcha answer)");
          return reply({ auth: ctx.authStatus() });
        }
        case "auth.retrigger":
          // Re-request a fresh challenge (new captcha image / new 2FA code).
          await ctx.applyLogin(await loggedAuthStep("new login challenge", () => eufy.login()));
          return reply({ auth: ctx.authStatus() });

        // ── Anker Solix status / challenge (not device controls — no target device / graceful when off) ──
        case "solix.status":
          return reply({ solix: ctx.solixStatus?.() ?? { enabled: false, state: "disabled", deviceCount: 0 } });
        case "solix.devices":
          return reply({ devices: ctx.solixDeviceList?.() ?? [] });
        case "solix.submitCode": {
          if (!ctx.solixSubmitCode) return fail(SOLIX_DISABLED);
          await ctx.solixSubmitCode(msg.code); // NB: the 2FA code (msg.code) is never logged
          return reply({ solix: ctx.solixStatus() });
        }

        // ── device control (require auth — gated above) ──
        case "devices.list":
          return reply({ devices: await ctx.deviceList() });
        case "device.state":
          return reply({ device: await ctx.describeDevice(msg.sn) });
        case "device.personHistory":
          return reply({ records: await ctx.personHistory(msg.sn) });
        case "device.properties": {
          const dev = await eufy.getDevice(msg.sn);
          return reply({
            sn: msg.sn,
            properties: ctx.propertySpecs(dev),
            decodedProperties: ctx.decodedProperties(dev),
          });
        }
        case "device.set": {
          const t0 = Date.now();
          // A write to a camera that is streaming goes through the stream's own P2P session, as a PTZ command
          // does (see device.action): that session is connected and has the camera awake, while the control
          // client's session to a battery camera has usually dropped or the camera slept. Some properties are
          // also tied to the streaming session itself — a camera's spotlight lights for the client that streams.
          const liveClient = await liveClientFor(msg.sn);
          const live = typeof liveClient?.setProperty === "function" ? liveClient : null;
          const via = live ? " via the live stream's session" : "";
          dbg(`device.set → setProperty sn=${msg.sn} name=${msg.name} value=${JSON.stringify(msg.value)}${via}`);
          ctx.armingConfirm?.sending(msg.sn, msg.name, msg.value);
          try {
            await (live ?? eufy).setProperty(msg.sn, msg.name, msg.value);
            dbg(`device.set OK sn=${msg.sn} name=${msg.name} (${Date.now() - t0}ms)${via}`);
          } catch (e) {
            ctx.armingConfirm?.failed(msg.sn, msg.name);
            console.error(
              `[bridge] device.set FAILED sn=${msg.sn} name=${msg.name} (${Date.now() - t0}ms)${via}: ${e?.name ?? "Error"}: ${e?.message ?? e}`,
            );
            throw e; // outer catch surfaces it to the frontend (+ triggers session recovery if kicked)
          }
          return reply({});
        }
        case "device.action": {
          // Invoke a capability ACTION — a typed method that isn't a scalar writable property, so
          // `device.set` can't reach it (e.g. smart_light setColor({red,green,blue}) / setEffect(id)).
          // `{ sn, action, args? }`; args is the positional argument list. Only capability-surface
          // methods are reachable — the same controls the SDK intends a caller to invoke.
          const action = String(msg.action ?? "");
          const args = Array.isArray(msg.args) ? msg.args : [];
          const received = Date.now();
          const dev = await eufy.getDevice(msg.sn);
          // Capability surfaces that expose actions. Add more accessors here as needed.
          const ptz = dev.ptz?.();
          const siren = dev.siren?.();
          const doorbell = dev.doorbell?.();
          const treat = dev.treat?.();
          const surfaces = [
            dev.smartLight?.(),
            dev.camera?.(),
            dev.lock?.(),
            siren,
            ptz,
            dev.smartDrop?.(),
            // RoboVac: startCleaning / pauseCleaning / resumeCleaning / returnToDock, and
            // the find-robot beep `locate(on?)` — a write `device.set` can't reach (`locating` is
            // written elsewhere, on this action).
            dev.vacuumClean?.(),
            dev.locate?.(),
            // Doorbell: `quickResponses()` lists the stored quick responses, `playQuickResponse(voiceId)` plays one.
            doorbell,
            // Dog camera: `toss(distance)` tosses one treat, sent once and never retried.
            treat,
            // Camera light: `setAutoSpotlight(on, {brightness, time})` sets the motion-activated light, a write-only
            // composite no property carries. Last, so its `on`/`off` never stand in for another capability's.
            dev.light?.(),
          ].filter(Boolean);
          // A dotted action walks a sub-API namespace: `preset.goto` is `ptz().preset().goto(id)`.
          // Every segment before the leaf ANSWERS — it hands back the namespace without acting — so it
          // takes no arguments; only the leaf is called with `args`.
          const path = action.split(".");
          const leaf = path.pop();
          let target = surfaces.find((s) => typeof s?.[path[0] ?? leaf] === "function");
          // A PTZ command for a camera that is streaming goes through the stream's own P2P session, which is
          // connected and has the camera awake. The control client keeps a session of its own, and on a
          // battery camera over 4G that one has usually dropped (idle) or the camera slept: reconnecting
          // takes ~30 s, past the caller's reply timeout, so the camera seemed not to turn at all.
          // A doorbell action goes the same way: `playQuickResponse` attaches to the client's live pull (the
          // doorbell plays only while live), and on the stream's client that is the pull already running, where
          // the control client would open a second live stream to a doorbell that is already streaming.
          let via = "";
          const liveAccessor = target && target === ptz ? "ptz" : target && target === doorbell ? "doorbell" : null;
          if (liveAccessor) {
            const liveSurface = (await liveDeviceFor(msg.sn))?.[liveAccessor]?.();
            if (typeof liveSurface?.[path[0] ?? leaf] === "function") {
              target = liveSurface;
              via = " via the live stream's session";
            }
          }
          for (const seg of path) target = typeof target?.[seg] === "function" ? target[seg]() : undefined;
          if (typeof target?.[leaf] !== "function") return fail(`no action '${action}' on ${msg.sn}`);
          const lookupMs = Date.now() - received;
          if (target === treat && leaf === "toss" && lookupMs > (ctx.tossLookupBudgetMs ?? TOSS_LOOKUP_BUDGET_MS)) {
            console.error(`[bridge] device.action toss NOT SENT sn=${msg.sn}: the device lookup took ${lookupMs}ms`);
            return fail(`toss not sent: looking up ${msg.sn} took ${lookupMs} ms`);
          }
          const t0 = Date.now();
          dbg(`device.action → ${action} sn=${msg.sn} args=${JSON.stringify(args)}${via}`);
          const actuation = watchUnansweredActuation(eufy, msg.sn);
          try {
            // The siren's `trigger`/`stop` keep the SDK 0.6.0 form on 0.7.0 too (siren-action.mjs).
            const result =
              target === siren && path.length === 0
                ? await sirenActions.invoke(msg.sn, siren, dev.describe?.(), leaf, args)
                : await target[leaf](...args);
            if (actuation.stop()) {
              throw new Error(
                `${action}: ${msg.sn} did not answer the command, so whether it moved is unknown (its state report will say)`,
              );
            }
            dbg(`device.action OK ${action} sn=${msg.sn} (${Date.now() - t0}ms)${via}`);
            return reply({ result: result ?? null });
          } catch (e) {
            actuation.stop();
            console.error(
              `[bridge] device.action FAILED ${action} sn=${msg.sn} (${Date.now() - t0}ms)${via}: ${e?.name ?? "Error"}: ${e?.message ?? e}`,
            );
            throw e;
          }
        }
        case "device.reboot": {
          // A HomeBase or a standalone camera (canReboot); the SDK throws for any other serial. The device
          // drops offline for a minute or two.
          await eufy.reboot(msg.sn);
          return reply({});
        }
        case "event.refresh": {
          // Manual "Last event" image refresh (debug/force button): pull the newest cover NOW and nudge
          // HA. Answers { changed } — true when a genuinely newer image landed.
          const changed = ctx.forceRefreshEventImage ? await ctx.forceRefreshEventImage(msg.sn) : false;
          return reply({ changed });
        }
        case "screen.take": {
          // "Take screenshot" button: a fresh still from the camera (wakes a battery camera), kept as its
          // last screen and announced with lastScreenUpdated. Answers { bytes }.
          return reply(await takeScreenshot(ctx, msg.sn, msg.view === undefined ? 0 : msg.view));
        }
        case "light.effects": {
          // The smart-light effect gallery (id + display name) for HA's effect_list. Cached; pass
          // { refresh:true } to rebuild. Only the entries the SDK can actually drive over the wire.
          if (!effectsCache || msg.refresh) {
            // The SDK exposes the gallery as a barrel export over the public `eufy.api` (MegaHttpClient)
            // — no facade forwarder needed. Widen the scan past the default 10001-10999: devices also
            // carry effects in the 20000 band (e.g. 20006 on a T8L02), and batchget returns only ids
            // that exist, so a wider window just enumerates more. NB: this is ~110 sequential batchget
            // round-trips + discover/list on a cold cache — hence the module-level cache above.
            const all = await listLightEffects(eufy.api, { idRange: [10001, 20999] });
            effectsCache = all
              .filter((e) => e.buildable)
              .map((e) => ({ id: e.lightId, name: e.name || `Effect ${e.lightId}`, colors: e.colors }));
            dbg(`light.effects → ${effectsCache.length} buildable effect(s)`);
          }
          return reply({ effects: effectsCache });
        }
        case "config.get":
          // Current effective cloud poll interval (ms). 0 means polling is disabled.
          return reply({ pollMs: eufy.pollIntervalMs });
        case "config.set": {
          // Change the cloud poll interval live. Expect a non-negative integer (ms); 0 disables.
          const ms = Number(msg.pollMs);
          if (!Number.isFinite(ms) || ms < 0) return fail("pollMs must be a non-negative number (ms)");
          eufy.setPollInterval(ms);
          return reply({ pollMs: eufy.pollIntervalMs });
        }
        case "stream.start": {
          const view = msg.view === undefined ? 0 : msg.view;
          const outputResolution = msg.outputResolution;
          if (outputResolution !== undefined && outputResolution !== "1080p")
            throw new RangeError("unsupported output resolution");
          if (!validView(view)) throw new RangeError('view must be a non-negative safe integer or "all"');
          if (msg.view !== undefined || outputResolution !== undefined) {
            const device = await eufy.getDevice(msg.sn);
            const camera = device.camera?.();
            if (!camera || !cameraViews(device).includes(view)) throw new RangeError("unsupported camera view");
            if (outputResolution && !viewOutputs(view, camera).includes(outputResolution))
              throw new RangeError("unsupported output resolution");
          }
          const source = cameraView(msg.sn, view, outputResolution);
          // Returns URLs; does NOT open the camera — the media connection does that.
          return reply({
            path: source.stream,
            http: `http://${cfg.selfHost}:${cfg.port}${source.stream}`,
            rtsp: `rtsp://${cfg.selfHost}:${cfg.go2rtcRtspPort}/${source.id}`,
          });
        }
        case "stream.stop":
          return reply({}); // advisory; the media connection is the real signal

        default:
          return fail(`unknown cmd: ${cmd}`);
      }
    } catch (e) {
      // Matched by name, not `instanceof`, in case the host and the SDK hold different class objects.
      if (e?.name === "SessionExpiredError") ctx.maybeRecoverSession(e);
      return fail(e);
    }
  }

  return { send, broadcast, handleMessage };
}
