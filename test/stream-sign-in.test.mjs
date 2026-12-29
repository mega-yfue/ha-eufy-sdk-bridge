// A camera's stream client hydrates the session in the shared file. When the file holds no usable one (it expired,
// or was cleared once eufy rejected it), the client logs in for itself, and on a 2FA account eufy answers with a code
// that nobody can enter there. Every retry had it send another, up to eufy's limit, while the bridge went on
// reporting `auth: ok` from the session its control client still held in memory (#228).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { LoginStatus } from "@mega-yfue/eufy-sdk";

import { createAuth } from "../src/auth.mjs";
import { loadConfig } from "../src/config.mjs";
import { lastLiveKeyframeFile } from "../src/live-still.mjs";
import { createState } from "../src/state.mjs";
import { PLACEHOLDER_KEYFRAME } from "../src/stream-placeholder.mjs";
import { streamClientFor, dropStreamClient } from "../streams.mjs";

process.env.BRIDGE_STREAM_CONSUMER_LOG_MS = "0"; // no real HTTP at :1984 from the consumer probe
const { createHttpHandler } = await import("../src/http-routes.mjs");

const KEY = Buffer.from([0, 0, 0, 1, 0x65, 0x88]);
const CAMS = ["CAM1", "CAM2", "CAM3"];

/**
 * The bridge on an account whose stored session is gone while the control client still holds it in memory.
 * `lastPicture` keeps a live picture of CAM1, which `/stream` answers with while the camera wakes.
 */
async function setup(t, { twoFactor = true, lastPicture = false } = {}) {
  const account = { stored: true, logins: 0, codes: 0 };
  const makeClient = () => {
    let session = account.stored; // hydrated at construction, like the SDK
    const signedIn = () => {
      session = account.stored = true;
      return { status: LoginStatus.Ok };
    };
    return Object.assign(new EventEmitter(), {
      get loggedIn() {
        return session;
      },
      login: async () => {
        if (session) return { status: LoginStatus.Ok };
        account.logins++;
        await sleep(5);
        if (!twoFactor) return signedIn();
        account.codes++;
        return { status: LoginStatus.TwoFactor, method: "email" };
      },
      submitVerifyCode: async () => signedIn(),
      clearSession: () => void (session = account.stored = false),
      disconnect: async () => {},
      setPollInterval: () => {},
      getDevice: async () => ({
        camera: () => ({
          openReadable: async () => {
            const feed = new PassThrough();
            feed.end(KEY);
            return feed;
          },
        }),
      }),
    });
  };

  const control = makeClient();
  account.stored = false;
  const state = createState();
  state.flags.ready = true;
  state.flags.lastLogin = { status: LoginStatus.Ok };
  const broadcasts = [];
  const failures = [];
  let eventImageDir;
  if (lastPicture) {
    eventImageDir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-sign-in-"));
    fs.writeFileSync(lastLiveKeyframeFile(eventImageDir, "CAM1"), PLACEHOLDER_KEYFRAME);
    t.after(() => fs.rmSync(eventImageDir, { recursive: true }));
  }
  const ctx = {
    ...loadConfig({
      EUFY_EMAIL: "x@y.z",
      EUFY_PASSWORD: "pw",
      STREAM_PLACEHOLDER: "0",
      STREAM_OPEN_BUDGET_MS: "200",
      STREAM_OPEN_RETRY_PAUSE_MS: "5",
    }),
    eventImageDir,
    eufy: control,
    state,
    broadcast: (m) => void broadcasts.push(m),
    completeBoot: async () => {},
    noteStreamFailure: (sn) => void failures.push(sn),
    streamClientFor: (sn, cfg) => streamClientFor(sn, cfg, makeClient),
  };
  Object.assign(ctx, createAuth(ctx));

  const handler = createHttpHandler(ctx);
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const sn of CAMS) dropStreamClient(sn);
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  };
  const recovered = async () => {
    while (state.flags.recovering) await sleep(5);
  };
  return { account, control, ctx, state, broadcasts, failures, get, recovered };
}

test("a stream client that needs a 2FA code has the bridge ask for it, and is not retried", async (t) => {
  const { account, ctx, broadcasts, failures, get, recovered } = await setup(t);
  assert.equal(ctx.authStatus().state, "ok");

  const out = await get("/stream/CAM1");
  assert.equal(out.status, 503);
  assert.equal(JSON.parse(out.body).auth.state, "require_2fa");
  assert.deepEqual(broadcasts[0], { event: "auth", state: "require_2fa", method: "email" });
  assert.deepEqual(failures, [], "the camera did not fail, so its backoff is not armed");

  await recovered();
  assert.equal(ctx.authStatus().state, "require_2fa");
  assert.equal(account.codes, 2, "one for the stream client, one for the control client that takes the answer");
});

test("while the code is outstanding no request has eufy send another, and streams open once it is entered", async (t) => {
  const { account, control, ctx, get, recovered } = await setup(t);
  await get("/stream/CAM1");
  await recovered();
  const sent = account.codes;

  for (const sn of [...CAMS, ...CAMS]) assert.equal((await get(`/stream/${sn}`)).status, 503);
  assert.equal(account.codes, sent);

  await ctx.applyLogin(await control.submitVerifyCode("123456"));
  assert.equal(ctx.authStatus().state, "ok");
  const out = await get("/stream/CAM1");
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, KEY);
});

test("while the code is outstanding a stream is refused, not answered with its last live picture", async (t) => {
  const { get, recovered } = await setup(t, { lastPicture: true });
  await assert.rejects(get("/stream/CAM1")); // this one had been answered with it already, so it is cut off
  await recovered();
  assert.equal((await get("/stream/CAM1")).status, 503);
});

test("cameras opened together share one login", async (t) => {
  const { account, get, recovered } = await setup(t);
  const outs = await Promise.all(CAMS.map((sn) => get(`/stream/${sn}`)));
  assert.deepEqual(
    outs.map((o) => o.status),
    [503, 503, 503],
  );
  await recovered();
  assert.equal(account.codes, 2, "not one per camera");
});

test("without 2FA a stream client still renews the stored session by itself, once for every camera", async (t) => {
  const { account, ctx, broadcasts, get } = await setup(t, { twoFactor: false });
  const outs = await Promise.all(CAMS.map((sn) => get(`/stream/${sn}`)));
  assert.deepEqual(
    outs.map((o) => o.status),
    [200, 200, 200],
  );
  assert.equal(account.logins, 1);
  assert.equal(ctx.authStatus().state, "ok");
  assert.ok(!broadcasts.some((b) => b.event === "auth"), "the control client is left alone");
});

test("a control re-login that fails leaves the code step up, so the user can ask for a new one", async (t) => {
  const { control, ctx, get, recovered } = await setup(t);
  control.login = async () => {
    throw new Error("Verification code sending limit exceeded.");
  };
  await get("/stream/CAM1");
  await recovered();
  assert.equal(ctx.authStatus().state, "require_2fa");
});
