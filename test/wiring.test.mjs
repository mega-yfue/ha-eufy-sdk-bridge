// Smoke test the module wiring with a FAKE eufy (no network, no go2rtc). Builds the same `ctx` server.mjs
// does, then drives the device view, the auth state machine, the WS command handler, and the HTTP
// /healthz route — enough to catch a broken import or a mis-referenced ctx field after the split.
import http from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createFaces } from "../src/faces.mjs";
import { createDeviceView } from "../src/device-view.mjs";
import { createWarmup } from "../src/warmup.mjs";
import { createStreamIdle } from "../src/stream-idle.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { createAuth } from "../src/auth.mjs";
import { createBoot } from "../src/boot.mjs";
import { createHttpHandler } from "../src/http-routes.mjs";
import { createWsServer } from "../src/ws-server.mjs";

function fakeEufy() {
  // Mirrors the SDK's `ptz` surface: bare no-arg movement verbs, plus a `preset()` member that
  // ANSWERS — it hands back the sub-API namespace without acting. Those are the two shapes
  // `device.action` has to route, so the fake carries both and records what it was asked to do.
  const ptzCalls = [];
  const ptzSurface = {
    left: async () => void ptzCalls.push(["left"]),
    right: async () => void ptzCalls.push(["right"]),
    up: async () => void ptzCalls.push(["up"]),
    down: async () => void ptzCalls.push(["down"]),
    preset: () => ({
      goto: async (id) => void ptzCalls.push(["preset.goto", id]),
      save: async (id) => void ptzCalls.push(["preset.save", id]),
    }),
  };
  // Mirrors the SDK's `siren` surface on a verified alarm-output device: `trigger(seconds)` and
  // `stop()`. Both ANSWER nothing — they are fire-and-forget dispatches — so the fake records what it
  // was asked to do, which is what the `device.action` routing test asserts on.
  const sirenCalls = [];
  const sirenSurface = {
    trigger: async (seconds) => void sirenCalls.push(["trigger", seconds]),
    stop: async () => void sirenCalls.push(["stop"]),
  };
  // Mirrors the SDK's `smartDrop` surface on a standalone SmartDrop: `openLid()`, a fire-and-forget
  // dispatch, recorded so the routing test can assert on it.
  const smartDropCalls = [];
  const smartDropSurface = {
    openLid: async () => void smartDropCalls.push(["openLid"]),
  };
  // Mirrors the SDK's `treat` surface on a dog camera: `toss(distance)`, sent once and never retried,
  // recorded so the routing test can assert the bridge called it exactly once.
  const treatCalls = [];
  const treatSurface = {
    toss: async (distance) => void treatCalls.push(["toss", distance]),
  };
  // Mirrors the SDK's RoboVac surfaces: `vacuumClean` (job verbs) and `locate` (the find-robot beep,
  // `locate(on = true)`), recorded so the routing test can assert on them.
  const vacuumCalls = [];
  const vacuumCleanSurface = {
    startCleaning: async () => void vacuumCalls.push(["startCleaning"]),
    pauseCleaning: async () => void vacuumCalls.push(["pauseCleaning"]),
    resumeCleaning: async () => void vacuumCalls.push(["resumeCleaning"]),
    returnToDock: async () => void vacuumCalls.push(["returnToDock"]),
  };
  const locateSurface = {
    locate: async (...args) => void vacuumCalls.push(["locate", ...args]),
  };
  const devices = {
    DOGCAM1: {
      describe: () => ({
        sn: "DOGCAM1",
        name: "Dog cam",
        model: "T7200",
        modelName: "Pet Camera",
        codec: "camera",
        capabilities: ["camera", "video", "treat"],
      }),
      getProperties: () => ({ lastTossAt: { value: 1700000000 } }),
      treat: () => treatSurface,
    },
    // A sibling dog camera the SDK has not verified the toss on: `treat` reports the last toss, but has no `toss`.
    DOGCAM2: {
      describe: () => ({
        sn: "DOGCAM2",
        name: "Other dog cam",
        model: "T7203",
        modelName: "Pet Camera",
        codec: "camera",
        capabilities: ["camera", "video", "treat"],
      }),
      getProperties: () => ({ lastTossAt: { value: 1700000000 } }),
      treat: () => ({}),
    },
    VAC1: {
      describe: () => ({
        sn: "VAC1",
        name: "Robot",
        model: "T2280",
        modelName: "Omni C20",
        codec: "vacuum",
        capabilities: ["vacuum_clean", "suction", "locate", "info"],
      }),
      getProperties: () => ({ activity: { value: "docked" } }),
      vacuumClean: () => vacuumCleanSurface,
      locate: () => locateSurface,
    },
    DROP1: {
      describe: () => ({
        sn: "DROP1",
        name: "Parcel box",
        model: "T8790",
        modelName: "SmartDrop",
        codec: "camera",
        capabilities: ["camera", "video", "battery", "smart_drop"],
      }),
      getProperties: () => ({ battery: { value: 80 } }),
      smartDrop: () => smartDropSurface,
    },
    CAM1: {
      describe: () => ({
        sn: "CAM1",
        name: "Cam",
        model: "T8410",
        modelName: "Indoor",
        codec: "camera",
        capabilities: ["camera", "video", "battery"],
      }),
      getProperties: () => ({ battery: { value: 74 }, motion: { value: false } }),
    },
    PTCAM1: {
      describe: () => ({
        sn: "PTCAM1",
        name: "Pan cam",
        model: "T8410",
        modelName: "Indoor Cam Pan & Tilt",
        codec: "camera",
        capabilities: ["camera", "video", "ptz"],
      }),
      getProperties: () => ({ battery: { value: 50 } }),
      ptz: () => ptzSurface,
    },
    SIRENCAM1: {
      describe: () => ({
        sn: "SIRENCAM1",
        name: "Siren cam",
        model: "T8114",
        modelName: "eufyCam",
        codec: "camera",
        capabilities: ["camera", "video", "siren"],
      }),
      getProperties: () => ({ battery: { value: 61 } }),
      siren: () => sirenSurface,
    },
    SENSOR1: {
      describe: () => ({
        sn: "SENSOR1",
        name: "Sensor",
        model: "T8900",
        modelName: "Entry",
        codec: "sensor",
        capabilities: ["contact", "battery"],
      }),
      getProperties: () => ({ contact: { value: true } }),
    },
  };
  return {
    ptzCalls, // what the fake ptz surface was asked to do, for the device.action test
    sirenCalls, // what the fake siren surface was asked to do, for the device.action test
    smartDropCalls, // what the fake smartDrop surface was asked to do, for the device.action test
    vacuumCalls, // what the fake vacuumClean/locate surfaces were asked to do, for the device.action test
    treatCalls, // what the fake treat surface was asked to do, for the device.action test
    pollIntervalMs: 600000,
    async getDevices() {
      return [{ sn: "CAM1" }, { sn: "PTCAM1" }, { sn: "SIRENCAM1" }, { sn: "SENSOR1" }];
    },
    async getDevice(sn) {
      const d = devices[sn];
      if (!d) throw new Error(`no device ${sn}`);
      return d;
    },
    setPollInterval(ms) {
      this.pollIntervalMs = ms;
    },
    on() {}, // event wiring is a no-op in the smoke harness (completeBoot isn't run)
  };
}

/** The same assembly server.mjs performs, against a fake client + a non-listening http server. */
function buildCtx() {
  const config = loadConfig({ EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw" });
  const state = createState();
  const eufy = fakeEufy();
  const ctx = { ...config, eufy, state };
  Object.assign(
    ctx,
    createFaces(ctx),
    createDeviceView(ctx),
    createWarmup(ctx),
    createStreamIdle(ctx),
    createWatchdog(ctx),
    createAuth(ctx),
    createBoot(ctx),
  );
  const httpServer = http.createServer(createHttpHandler(ctx));
  Object.assign(ctx, createWsServer(ctx, httpServer)); // attaches to httpServer without listening
  return { ctx, state, httpServer };
}

/** Drive one WS command through the real handler with a stub socket; return the frames it sent. */
async function wsCall(ctx, msg) {
  const sent = [];
  const ws = { readyState: 1, OPEN: 1, send: (s) => sent.push(JSON.parse(s)) };
  await ctx.handleMessage(ws, Buffer.from(JSON.stringify(msg)));
  return sent;
}

test("device view: describe shape + camera vs sensor", async () => {
  const { ctx, httpServer } = buildCtx();
  const list = await ctx.deviceList();
  const cam = list.find((d) => d.sn === "CAM1");
  const sensor = list.find((d) => d.sn === "SENSOR1");
  assert.equal(list.length, 4); // CAM1, PTCAM1, SIRENCAM1, SENSOR1
  assert.equal(cam.stream, "/stream/CAM1");
  assert.equal(cam.streaming, false); // nothing piping
  assert.equal(cam.canReboot, false);
  assert.deepEqual(cam.state, { battery: 74, motion: false });
  assert.equal(sensor.stream, undefined); // not a camera
  httpServer.close();
});

test("device view: canReboot on a standalone camera, not on one behind a HomeBase", async () => {
  const { ctx, httpServer } = buildCtx();
  const camera = (sn, stationSn) => ({
    stationSn,
    describe: () => ({ sn, name: sn, model: "T8W11C", modelName: "Indoor", codec: "camera", capabilities: ["camera"] }),
    getProperties: () => ({}),
  });
  const extra = { SOLO1: camera("SOLO1", "SOLO1"), BEHIND1: camera("BEHIND1", "HB1") };
  const getDevice = ctx.eufy.getDevice.bind(ctx.eufy);
  ctx.eufy.getDevice = async (sn) => extra[sn] ?? getDevice(sn);
  assert.equal((await ctx.describeDevice("SOLO1")).canReboot, true); // its own station: reboot() restarts it
  assert.equal((await ctx.describeDevice("BEHIND1")).canReboot, false); // would restart HomeBase HB1
  assert.equal((await ctx.describeDevice("SENSOR1")).canReboot, false); // not a camera
  httpServer.close();
});

test("device view: canToss only where the SDK's treat surface offers toss", async () => {
  const { ctx, httpServer } = buildCtx();
  assert.equal((await ctx.describeDevice("DOGCAM1")).canToss, true);
  assert.equal((await ctx.describeDevice("DOGCAM2")).canToss, false); // `treat` without `toss`
  assert.equal((await ctx.describeDevice("CAM1")).canToss, false); // no `treat` at all
  httpServer.close();
});

test("auth state machine: pending → ok → reauth", () => {
  const { ctx, state } = buildCtx();
  assert.deepEqual(ctx.authStatus(), { state: "pending" });
  state.flags.ready = true;
  assert.deepEqual(ctx.authStatus(), { state: "ok" });
  state.flags.sessionLost = true; // post-boot loss outranks ready
  assert.deepEqual(ctx.authStatus(), { state: "reauth" });
});

test("ws: auth.status, unknown cmd, and the auth gate", async () => {
  const { ctx, state, httpServer } = buildCtx();

  assert.deepEqual((await wsCall(ctx, { id: 1, cmd: "auth.status" }))[0], {
    id: 1,
    ok: true,
    auth: { state: "pending" },
  });

  const unknown = await wsCall(ctx, { id: 2, cmd: "nope" });
  assert.equal(unknown[0].ok, false);
  assert.match(unknown[0].error, /unknown cmd/);

  // device command before auth is rejected
  const gated = await wsCall(ctx, { id: 3, cmd: "devices.list" });
  assert.equal(gated[0].ok, false);
  assert.match(gated[0].error, /not authenticated/);

  // once ready, it returns the device list + config.get reads the poll interval
  state.flags.ready = true;
  const listed = await wsCall(ctx, { id: 4, cmd: "devices.list" });
  assert.equal(listed[0].ok, true);
  assert.equal(listed[0].devices.length, 4);
  assert.deepEqual((await wsCall(ctx, { id: 5, cmd: "config.get" }))[0], { id: 5, ok: true, pollMs: 600000 });
  httpServer.close();
});

test("screen.take: refused before auth, like every other device command", async () => {
  const { ctx, httpServer } = buildCtx();
  const gated = await wsCall(ctx, { id: 1, cmd: "screen.take", sn: "SIRENCAM1" });
  assert.equal(gated[0].ok, false);
  assert.match(gated[0].error, /not authenticated/);
  httpServer.close();
});

test("device.action: routes siren trigger/stop, and only where the surface exists", async () => {
  const { ctx, state, httpServer } = buildCtx();
  state.flags.ready = true;

  const triggered = await wsCall(ctx, { id: 1, cmd: "device.action", sn: "SIRENCAM1", action: "trigger", args: [10] });
  assert.equal(triggered[0].ok, true);

  const stopped = await wsCall(ctx, { id: 2, cmd: "device.action", sn: "SIRENCAM1", action: "stop" });
  assert.equal(stopped[0].ok, true);

  // The positional args reach the surface unchanged — a duration the SDK validates, not a clamp here.
  assert.deepEqual(ctx.eufy.sirenCalls, [["trigger", 10], ["stop"]]);

  // A device whose capabilities never installed a siren answers the same way an unknown verb does:
  // no surface carries the method, so the command fails instead of silently doing nothing.
  const absent = await wsCall(ctx, { id: 3, cmd: "device.action", sn: "CAM1", action: "trigger", args: [10] });
  assert.equal(absent[0].ok, false);
  assert.match(absent[0].error, /no action 'trigger'/);
  assert.deepEqual(ctx.eufy.sirenCalls, [["trigger", 10], ["stop"]]); // unchanged

  httpServer.close();
});

test("device.action: routes openLid to a SmartDrop's smartDrop surface, and only there", async () => {
  const { ctx, state, httpServer } = buildCtx();
  state.flags.ready = true;

  const opened = await wsCall(ctx, { id: 1, cmd: "device.action", sn: "DROP1", action: "openLid" });
  assert.equal(opened[0].ok, true);
  assert.deepEqual(ctx.eufy.smartDropCalls, [["openLid"]]);

  // A camera without the smart_drop capability has no surface carrying the verb, so it fails loudly.
  const absent = await wsCall(ctx, { id: 2, cmd: "device.action", sn: "CAM1", action: "openLid" });
  assert.equal(absent[0].ok, false);
  assert.match(absent[0].error, /no action 'openLid'/);
  assert.deepEqual(ctx.eufy.smartDropCalls, [["openLid"]]); // unchanged

  httpServer.close();
});

test("device.action: routes a RoboVac's job verbs and locate beep, and only on a vacuum", async () => {
  const { ctx, state, httpServer } = buildCtx();
  state.flags.ready = true;

  let id = 0;
  for (const action of ["startCleaning", "pauseCleaning", "resumeCleaning", "returnToDock"]) {
    const res = await wsCall(ctx, { id: ++id, cmd: "device.action", sn: "VAC1", action });
    assert.equal(res[0].ok, true, action);
  }
  // `locate` defaults to sounding the beep; `[false]` cancels one in progress.
  assert.equal((await wsCall(ctx, { id: ++id, cmd: "device.action", sn: "VAC1", action: "locate" }))[0].ok, true);
  const cancel = await wsCall(ctx, { id: ++id, cmd: "device.action", sn: "VAC1", action: "locate", args: [false] });
  assert.equal(cancel[0].ok, true);
  assert.deepEqual(ctx.eufy.vacuumCalls, [
    ["startCleaning"],
    ["pauseCleaning"],
    ["resumeCleaning"],
    ["returnToDock"],
    ["locate"],
    ["locate", false],
  ]);

  // A camera has no vacuum surface, so the verb fails loudly and nothing is dispatched.
  const absent = await wsCall(ctx, { id: ++id, cmd: "device.action", sn: "CAM1", action: "startCleaning" });
  assert.equal(absent[0].ok, false);
  assert.match(absent[0].error, /no action 'startCleaning'/);
  assert.equal(ctx.eufy.vacuumCalls.length, 6);

  httpServer.close();
});

test("device.action: routes toss to a dog camera's treat surface once, and only there", async () => {
  const { ctx, state, httpServer } = buildCtx();
  state.flags.ready = true;

  const tossed = await wsCall(ctx, { id: 1, cmd: "device.action", sn: "DOGCAM1", action: "toss", args: ["far"] });
  assert.equal(tossed[0].ok, true);
  // One request is one call, with the distance passed through unchanged — the SDK validates it.
  assert.deepEqual(ctx.eufy.treatCalls, [["toss", "far"]]);

  // A camera without the treat capability has no surface carrying the verb, so it fails loudly.
  const absent = await wsCall(ctx, { id: 2, cmd: "device.action", sn: "CAM1", action: "toss", args: ["far"] });
  assert.equal(absent[0].ok, false);
  assert.match(absent[0].error, /no action 'toss'/);
  assert.deepEqual(ctx.eufy.treatCalls, [["toss", "far"]]); // unchanged

  httpServer.close();
});

test("device.action: a toss whose device lookup ran past the budget is refused, and nothing is sent", async () => {
  const { ctx, state, httpServer } = buildCtx();
  state.flags.ready = true;
  ctx.tossLookupBudgetMs = 5;
  const lookUp = ctx.eufy.getDevice.bind(ctx.eufy);
  ctx.eufy.getDevice = async (sn) => {
    await new Promise((resolve) => setTimeout(resolve, 40)); // a slow lookup, past the budget
    return lookUp(sn);
  };

  const late = await wsCall(ctx, { id: 1, cmd: "device.action", sn: "DOGCAM1", action: "toss", args: ["far"] });
  assert.equal(late[0].ok, false);
  assert.match(late[0].error, /toss not sent/);
  assert.deepEqual(ctx.eufy.treatCalls, []);

  httpServer.close();
});

test("http: /healthz reports ok + auth + empty streaming", async () => {
  const { ctx, httpServer } = buildCtx();
  const handler = createHttpHandler(ctx);
  const req = { url: "/healthz", headers: { host: "localhost" }, on() {} };
  let body;
  const res = {
    writeHead() {},
    end(s) {
      body = s;
    },
  };
  await handler(req, res);
  const out = JSON.parse(body);
  assert.equal(out.ok, true);
  assert.deepEqual(out.auth, { state: "pending" });
  assert.deepEqual(out.streaming, []);
  assert.equal(out.streamIdleMs, 300000);
  assert.equal("lastActivitySec" in out, false);
  assert.equal("stalled" in out, false);
  httpServer.close();
});

test("http: / serves a self-contained status page instead of a 404 (ingress Open Web UI)", async () => {
  const { ctx, httpServer } = buildCtx();
  const handler = createHttpHandler(ctx);
  for (const url of ["/", ""]) {
    const req = { url, headers: { host: "localhost" }, on() {} };
    let code, type, body;
    const res = {
      writeHead(c, h) {
        code = c;
        type = h["content-type"];
      },
      end(s) {
        body = s;
      },
    };
    await handler(req, res);
    assert.equal(code, 200, `GET '${url}' is 200, not the catch-all 404`);
    assert.match(type, /text\/html/);
    assert.match(body, /eufy-sdk bridge/);
    assert.match(body, /Settings . Devices/); // points the user at the integration
    assert.ok(!body.includes("error"), "the status page is not the 404 body");
    assert.ok(!body.includes("<script"), "no inline scripts (ingress CSP)");
  }
  httpServer.close();
});

test("ws: device.action reaches the ptz surface, bare verbs and dotted preset paths", async () => {
  const { ctx, state, httpServer } = buildCtx();
  state.flags.ready = true;

  // A bare verb resolves straight off `dev.ptz()` — one d-pad press, no arguments.
  const left = await wsCall(ctx, { id: 1, cmd: "device.action", sn: "PTCAM1", action: "left" });
  assert.equal(left[0].ok, true);

  // A dotted action walks the namespace: `preset()` is called with nothing, `goto` gets the args.
  const goto = await wsCall(ctx, { id: 2, cmd: "device.action", sn: "PTCAM1", action: "preset.goto", args: [3] });
  assert.equal(goto[0].ok, true);
  assert.deepEqual(ctx.eufy.ptzCalls, [["left"], ["preset.goto", 3]]);

  // A verb no surface carries is refused, not thrown: `calibrate` is a raw P2P command id in the
  // SDK, never promoted to a capability member, so a host asking for it gets a clean error.
  const bogus = await wsCall(ctx, { id: 3, cmd: "device.action", sn: "PTCAM1", action: "calibrate" });
  assert.equal(bogus[0].ok, false);
  assert.match(bogus[0].error, /no action 'calibrate'/);

  // Same for a dotted path whose leaf is missing — walking the namespace must not mask the failure.
  const badLeaf = await wsCall(ctx, { id: 4, cmd: "device.action", sn: "PTCAM1", action: "preset.nope" });
  assert.equal(badLeaf[0].ok, false);
  assert.match(badLeaf[0].error, /no action 'preset.nope'/);

  // A fixed camera exposes no ptz surface at all, so movement is refused there too.
  const fixed = await wsCall(ctx, { id: 5, cmd: "device.action", sn: "CAM1", action: "left" });
  assert.equal(fixed[0].ok, false);
  assert.match(fixed[0].error, /no action 'left'/);

  httpServer.close();
});

test("ws: device.set holds a mode write for confirmation before sending it, and drops it when the send fails", async () => {
  const { ctx, state, httpServer } = buildCtx();
  state.flags.ready = true;
  const calls = [];
  ctx.armingConfirm = {
    sending: (sn, name, value) => calls.push(["sending", sn, name, value]),
    failed: (sn, name) => calls.push(["failed", sn, name]),
  };
  ctx.eufy.setProperty = async (sn, name, value) => {
    calls.push(["setProperty", sn, name, value]);
    if (sn === "BAD1") throw new Error("not reachable");
  };

  const ok = await wsCall(ctx, { id: 1, cmd: "device.set", sn: "ST1", name: "armingMode", value: 1 });
  assert.equal(ok[0].ok, true);
  const bad = await wsCall(ctx, { id: 2, cmd: "device.set", sn: "BAD1", name: "armingMode", value: 1 });
  assert.equal(bad[0].ok, false);
  assert.deepEqual(calls, [
    ["sending", "ST1", "armingMode", 1],
    ["setProperty", "ST1", "armingMode", 1],
    ["sending", "BAD1", "armingMode", 1],
    ["setProperty", "BAD1", "armingMode", 1],
    ["failed", "BAD1", "armingMode"],
  ]);

  httpServer.close();
});
