// Whether a view's go2rtc RTSP restream is safe for a host to prefer over raw /stream.
//
// The restream carries the camera's live audio (go2rtc-config.mjs lists /audio beside
// /stream) and, on this branch, answers RTSP DESCRIBE immediately only when both
// primers do. Those gates are the ones in http-routes.mjs: instant start, primary
// view only, a video primer that can write bytes now, and an audio primer that can
// too. A secondary view's video is never primed, so its DESCRIBE waits on the camera. /audio
// with no saved format waits for the first live frame, and that wait holds DESCRIBE
// past the consumer's 5 s deadline even when /stream was primed. The format file is
// written by /audio and by the first audio frame of a view-0 /stream opened through
// live() (a battery camera takes that path). openReadable is video-only and does not
// write it.
import { restreamCarriesLiveAudio } from "../go2rtc-config.mjs";
import { loadAudioFormat } from "./audio-primer.mjs";
import { cameraView } from "./camera-views.mjs";
import { modelVideoCodec } from "./camera-codecs.mjs";
import { loadPrimer } from "./stream-primer.mjs";

/**
 * True exactly when `view`'s go2rtc RTSP restream carries live audio and will answer
 * RTSP DESCRIBE immediately. False in every other case.
 *
 * Video answers at once for the primary view when instant start is on and either a
 * keyframe is kept (no older than `STREAM_PRIMER_MAX_AGE_MS`) or the stand-in picture is enabled (`STREAM_PLACEHOLDER`) with a
 * data directory to serve it from and `model`'s codec is listed in camera-codecs.mjs
 * (/stream sends no stand-in to any other model). Audio answers at once only with a saved, primeable
 * ADTS format for that source (`last-audio-<id>.json`); there is no silence stand-in.
 * The file is written when `/audio` hears a frame and when a view-0 `/stream` through
 * `live()` hears one. `id` for view 0 is the serial, which is what the primers load.
 *
 * @param {object | undefined} cfg
 * @param {string | undefined} dir data directory the primers read
 * @param {string} sn
 * @param {number} view
 * @param {string | undefined} model the camera's T-code
 */
export async function restreamAudioForView(cfg, dir, sn, view, model) {
  if (!restreamCarriesLiveAudio(cfg, sn) || !cfg?.streamInstantStart || view !== 0) return false;
  const id = cameraView(sn, view).id;
  const videoReady =
    Boolean(await loadPrimer(dir, id, { maxAgeMs: cfg.streamPrimerMaxAgeMs })) ||
    Boolean(cfg.streamPlaceholder && dir && modelVideoCodec(model));
  if (!videoReady) return false;
  return (await loadAudioFormat(dir, id)) != null;
}
