// Fetching one on-HomeBase cover image over P2P (decoding a v8 / `eufysecurity:` reply) and storing it as
// last-event-<sn>.jpg, plus the image-vault status the v8 decode reports.
import fs from "node:fs";
import { normalizePushImage } from "@mega-yfue/eufy-sdk";
import path from "node:path";
import { sleep } from "./shared.mjs";

/** The leading tag of a v8 (Local Advanced Encryption) image reply. */
const V8_TAG = "v8_eufysecurity:";

/** The `imageVault` status a stopped v8 decode reports, by the SDK step it stopped at; any other is "failed". */
const VAULT_STATUS = { "no-password": "no-password", unwrap: "wrong-password", locked: "locked" };

/**
 * The cover fetch/store helpers for one createWarmup. `flags` is `ctx.state.flags ?? {}`, read once by the
 * caller; the "missing password" hint is logged once per instance.
 */
export function createCoverStore(ctx, { flags }) {
  const { eufy, eventImageDir } = ctx;
  let v8PasswordHinted = false;

  /** Record the v8 decode status and broadcast it when it changes. */
  function setImageVault(status) {
    if (flags.imageVault === status) return;
    flags.imageVault = status;
    ctx.broadcast?.({ event: "imageVault", state: status });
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
    try {
      session.requestImage(filePath, { accountId });
      for (let i = 0; i < 40 && !images.has(filePath); i++) await sleep(200);
    } finally {
      session.off?.("image", onImage);
    }
    if (!images.has(filePath) && undecoded) {
      const name = filePath.split("/").pop();
      const jpeg = await decodeCover(undecoded, name, p2pDid);
      if (jpeg) images.set(filePath, jpeg);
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

  /** A stored image's reply as JPEG bytes, unwrapped or v8-decoded as needed, or undefined (then logged). */
  async function decodeCover(reply, name, p2pDid) {
    const image = normalizePushImage(reply, p2pDid);
    if (image?.[0] === 0xff && image?.[1] === 0xd8) return image;
    const jpeg = await decodeV8Cover(reply, name);
    if (!jpeg)
      ctx.eventLog?.(
        `cover reply for ${name} is not a JPEG after decoding (${reply.length}B, starts ${wrapperTag(reply)})`,
      );
    return jpeg;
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

  return { fetchImage, decodeCover, persistIfChanged };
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
