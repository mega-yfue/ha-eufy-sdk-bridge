// Live audio for /audio/<sn>: the camera's AAC-LC as a raw ADTS byte stream, which go2rtc reads as a second
// source next to /stream's video.
//
// /stream can't carry it: openReadable() is video-only by the SDK's contract (audio is never interleaved
// into raw Annex-B). live() is the SDK's audio egress, and it joins the SAME shared pull as /stream, so
// sound costs no second P2P session. Measured on a T8200: codec id 0 (aac-lc), every frame one ADTS frame
// (16 kHz), ~15.6 frames/s — the bytes are served exactly as the station sent them.
import { Readable } from "node:stream";
import { createGapFiller } from "./audio-gaps.mjs";
import { adtsFormat } from "./audio-primer.mjs";
import { paced } from "./live-clock.mjs";

/** Content type of an /audio response: ADTS-framed AAC. */
export const ADTS_CONTENT_TYPE = "audio/aac";

const NO_LIVE_AUDIO = "NO_LIVE_AUDIO";

/**
 * True for the rejection {@link openAdts} gives when the camera serves no aac-lc audio. The camera did not
 * fail — its video may be streaming fine — so this is no reason to back off or drop its client.
 */
export const isNoLiveAudio = (e) => e?.code === NO_LIVE_AUDIO;

/**
 * True when that rejection is evidence the camera has no audio we can serve (it named another codec, or its
 * video flowed without audio), not only that none arrived in time.
 */
export const isNoAudioEvidence = (e) => isNoLiveAudio(e) && (e.reason === "codec" || e.reason === "quiet");

/**
 * Check the first audio frame for both the `aac-lc` codec and an AAC-LC ADTS header before resolving
 * with a Readable that starts with that frame. The codec label alone does not guarantee ADTS framing.
 *
 * Rejects — {@link isNoLiveAudio} — when the camera declares another codec, when video flows for `quietMs`
 * without an audio frame (a microphone that is off sends none), or when nothing arrives within `timeoutMs`.
 * Deciding before the response starts is what keeps video safe: go2rtc dials a stream's sources one after
 * another, and its ADTS reader blocks until it sees a header, so an /audio left open without bytes holds
 * every viewer's DESCRIBE — video too — while a 404 lets go2rtc carry on with video alone.
 *
 * `primed`: the response has started and carries silence, so once video flows the wait for audio lasts as long as the
 * video. A 404 is no longer possible then, and ending the response stalls the video of a viewer that was promised an
 * audio track. An NVR T8N00 sends audio for three live views at once; a fourth gets video alone.
 * `until`: the response. When it closes before any audio, the consumer is released, or it would hold the camera open.
 * `clock` (live-clock.mjs): each frame is held until its time on that clock, which the view's /stream shares.
 *
 * `onEnd(filledMs)` hears, once the Readable is closed, how much lost audio was filled with silence (audio-gaps.mjs).
 *
 * Destroying the Readable stops the consumer, which releases the shared pull.
 */
export function openAdts(
  handle,
  { quietMs = 3000, timeoutMs = 20000, primed = false, until, clock, onEnd, gaps = createGapFiller() } = {},
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let quiet;
    const stop = () => {
      try {
        handle.stop();
      } catch {
        /* already detached */
      }
    };
    const out = new Readable({
      objectMode: Boolean(clock),
      read() {}, // ~3 KB/s: nothing for backpressure to save, and pausing would hold the shared source's queue
      destroy(err, cb) {
        stop();
        onEnd?.(gaps.filledMs);
        cb(err);
      },
    });
    const settle = () => {
      settled = true;
      clearTimeout(overall);
      clearTimeout(quiet);
      handle.off?.("video", onVideo);
      until?.off("close", onLeft);
    };
    const fail = (err) => {
      if (settled) return;
      settle();
      stop();
      reject(err);
    };
    const giveUp = (why, reason) =>
      fail(Object.assign(new Error(`no live audio: ${why}`), { code: NO_LIVE_AUDIO, reason }));
    const overall = setTimeout(() => giveUp(`nothing arrived within ${timeoutMs} ms`, "timeout"), timeoutMs);
    function onVideo() {
      if (primed) return clearTimeout(overall);
      quiet ??= setTimeout(() => giveUp(`video arrived, but no audio within ${quietMs} ms`, "quiet"), quietMs);
    }
    handle.on("video", onVideo);
    const onLeft = () => giveUp("the listener left", "left");
    if (until?.destroyed) return onLeft();
    until?.once("close", onLeft);
    handle.on("audio", (frame) => {
      if (frame.codec !== "aac-lc") {
        // Before the response starts this decides it; afterwards a frame we can't serve is skipped.
        giveUp(`the camera sends ${frame.codec}; only ADTS-framed aac-lc is served`, "codec");
        return;
      }
      if (!settled && adtsFormat(frame.data)?.profile !== 1) {
        giveUp("the first audio frame has no AAC-LC ADTS header", "codec");
        return;
      }
      for (const next of [...gaps.before(frame), frame])
        out.push(clock ? { frame: next, timestampMs: Date.now() } : next.data);
      if (settled) return;
      settle();
      resolve(
        clock ? paced(out, ({ frame, timestampMs }) => clock.due("audio", frame.sourceTimestamp, timestampMs)) : out,
      );
    });
    // Upstream ended: EOF once the response is under way, "no audio" before it.
    handle.on("stop", () => (settled ? out.push(null) : giveUp("the stream stopped before any audio", "stopped")));
    handle.on("error", (err) => {
      if (settled) out.destroy(err);
      else fail(err);
    });
  });
}
