// The live video codec of the camera models whose raw feed has been checked. go2rtc-config.mjs tells
// go2rtc's ffmpeg the input format of these models instead of letting it probe, and /stream picks the
// stand-in picture in the same codec (stream-placeholder.mjs). Any other model is unknown here.

export const H264_MODELS = ["T8400", "T8410"];
export const HEVC_MODELS = ["T8170"]; // SoloCam S340 (verified HEVC Annex-B)

/** "h264" or "hevc" for a model listed above, otherwise null. */
export function modelVideoCodec(model) {
  if (H264_MODELS.includes(model)) return "h264";
  if (HEVC_MODELS.includes(model)) return "hevc";
  return null;
}
