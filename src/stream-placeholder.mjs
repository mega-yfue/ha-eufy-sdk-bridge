// Stand-in first pictures for /stream when a camera has no kept live keyframe yet (never watched here).
//
// Instant start (stream-primer.mjs) answers /stream with the camera's last live keyframe, so Home Assistant's
// go2rtc gets its RTSP DESCRIBE reply within its fixed 5 s while a battery camera wakes. A camera nobody has
// watched through this bridge has no such keyframe, and its first live view timed out before the camera
// answered. A stand-in keyframe fills that gap: a dark screen with "Waking up the camera…", 640x360, its
// parameter sets in band so it decodes on its own.
//
// The consumer fixes its codec on the first picture it is sent, and go2rtc re-attaches an existing consumer
// only to a track of the same codec, so the stand-in must be in the camera's own codec. /stream sends one only
// for a model whose codec is listed in camera-codecs.mjs; any other camera waits for its live video.
//
// The H.264 one (one IDR, baseline) was generated once with:
//
//   ffmpeg -f lavfi -i "color=c=0x1c1c1c:s=640x360:d=1" \
//     -vf "drawtext=text='Waking up the camera…':fontcolor=0xbbbbbb:fontsize=28:x=(w-text_w)/2:y=(h-text_h)/2" \
//     -frames:v 1 -c:v libx264 -profile:v baseline -pix_fmt yuv420p -x264-params keyint=1:repeat-headers=1 \
//     -bsf:v h264_mp4toannexb -f h264 placeholder.h264
//
// The H.265 one (VPS+SPS+PPS and one IDR, Main profile) was generated once with ffmpeg 6.1.1 and libx265:
//
//   ffmpeg -f lavfi -i "color=c=0x1c1c1c:s=640x360:d=1" \
//     -vf "drawtext=text='Waking up the camera…':fontcolor=0xbbbbbb:fontsize=28:x=(w-text_w)/2:y=(h-text_h)/2" \
//     -frames:v 1 -c:v libx265 -profile:v main -pix_fmt yuv420p -x265-params repeat-headers=1:info=0 \
//     -f hevc placeholder.h265
//
// keyint=1 is left out there: with it libx265 signals the Main Intra profile (RExt) instead of Main.
export const PLACEHOLDER_KEYFRAME = Buffer.from(
  [
    "AAAAAWdCwB7cCgL/lwEQAAADABAAAAMDIPFi+AAAAAFozg8sgAAAAQYF//9b3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2",
    "NCByMzEwOCAzMWUxOWY5IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyMyAtIGh0dHA6Ly93d3cu",
    "dmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTEgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MTow",
    "eDExMSBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0wIG1lX3JhbmdlPTE2IGNocm9tYV9t",
    "ZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0t",
    "MiB0aHJlYWRzPTExIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNl",
    "ZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTEga2V5aW50",
    "X21pbj0xIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByYz1jcmYgbWJ0cmVlPTAgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1p",
    "bj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAFliIQEvJigADNPJycnJycnJycnJycnJycn",
    "JycnJycnJycnJycnJycnJycnJycnJycnXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    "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",
    "kmsAqH/6h+CApaoADbyMGVEHaWeOGMNQS1111111111111111111111/0j/w+CCBjSZwThcIvNf3z//CRFQLypMQA8v/gRg978/v",
    "fUEv6N/8PgiABeE82osq/pz1jWtmNSGJvDJBGGuuuuuu+++uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu",
    "uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu",
    "uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu",
    "uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu",
    "uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuvA",
  ].join(""),
  "base64",
);

export const PLACEHOLDER_KEYFRAME_HEVC = Buffer.from(
  [
    "AAAAAUABDAH//wFgAAADAJAAAAMAAAMAP5WYCQAAAAFCAQEBYAAAAwCQAAADAAADAD+gBQIBaWWVmkkyvAWgIAAAAwAgAAADAyEA",
    "AAABRAHBcrRiQAAAASgBrx0wsCoDY4gqAXD3BQ//37KVR4A/omUoK0RNJAAAAwOWqXHKBRiBJ4AAAAMAB8yTDZC13cxsnQ3R6VVF",
    "z6e5EBU9LjPfRyf10GIGX65gUSKS4EdhFL2t+paWXU1UWNvZum3YAjDOwY4BGkJ+IeAwk699Y9euS3hUtRY99zb6Ms09HQSWtzoA",
    "E2vQfaHIJuiTqU1g7p7y9PCVaveWFSnoh6MzlDrkIpc0kBzoH4/WRj8Kw7A3Nq1ZwwpO5e4OSuW4OnC0oLoiVQGmKYU7NcIN5Q9P",
    "/9Bp/QVITiyHDNFYyUUqVJpPC46siffp4OdfvdaGr6FFSD/1LlI0a0hhFlpfwZDNUaVL874azLLnWyUEJlgykHFyqLApQwQgHv9k",
    "7UwZuRrnn28GXsX27Nw2+WlX2apxBK3ByvahjBRF3PV5ogVrjuxEvveWbCsQvB6OlD1fpNjQ4J0V2hEhq8ONDGsjvCeoWF9ToL1s",
    "Pwsy1mV1fEgMXNlJ4Eu7DyrV9Bmcr8XHQISzsC8PQUr5OYWTk7YCfWsw57ZS8Y0RpxuJuSdLpcCpMrIv5okv4D2idCNhttL/hcIS",
    "2XacBnbjC3OD0y93CbheTZPbfiMfAVAFvBJ534StlBjcQjLnF7c1AhRMzGnyEpqPN965jpPSy7WpHjuxf9zBV7r3PbMzEz50T44B",
    "Hvap0TaHngqMQ3Pu222NIVvkJbUlQnB/94QL4obT68iRhca4MrL2+YpBL4gAgxlkmzabP2CKnp0d91TKEeW2o4gxpkBicDHdCgYP",
    "ByQrv2VGPgf6h+6ym5SpXg0W0cRJs8WOwgX06zyKWRPLi/fCPkmHyET2DwkdtYquwqQv8jYvkSDTWZXruMmYbGJuwRLSKteMu5DO",
    "r1BokFsX3KMTa45fKLetElDJ9nh1X0zNyQYOWuuS8GyGdzMwqrsbni84Osnt1N+tVxBAk41xEe5gpGUIkZlclOVtv9UYqsu26aa8",
    "W5i0cSL9JnVjWjTme+5DzCdiiAyH69HH1VrG7T+KhmF6JEkgru59Y7hkbvr+lHRGGeMgzmMny31iaEj367Nh4Rpzwe0xPxiN5Qv/",
    "kkwj3cf1ru9Ik2GvSfP1DelFDXy6BEkPkGgfIlfkcSS9qc35hQ/I6gwtXfL2KIn599tsJpQFXe+QQM2w50bPCzCJn6OO0YdMrZwL",
    "K6v50g/OpXsiDEecemo0KSn4T65T9Xfl9Cy5KBh+H5RZf9D2KNzOBZ/cVIW3R62zcC5C5hpsZoicLbp/h+62GWADsHcOw3LKUqSc",
    "8daR3C7fMLv6EynTocA0WdvnLAmYLuZDkUMUIeENFZPukLFeHaB6dPq6kLhmeY2yN37ih4XruuLF87Gc5ZumYg3N12dpM/mlhTF2",
    "BEYtkgEvTmgdsHXVn0hOqfm8DfULsN8QeaXGMlty5cTufxsWTfmbA8p9bUwjp/ZZ7tAVkwoMm+g/boDYzWErkN6as7Eg0RKVzFVT",
    "9fBHHwA0MCE7OekWIEaVIFdU4t3+K5OOo3vP73CYa1XkHULtLDESX8vvD2suDOoZuc934ZTRm27LY0I+dgazYk1KITcPE9FDACeg",
    "hwAh8Wi1Ubo6fsKjR/NEOXGBXEduBp5jeXrvuluTsMAaT7AGDa8SAAAEfAAAAwAAAwAAAwAIaAAAAwAAAwAAAwAAAwAAAwAAAwAA",
    "AwAAAwBwwA==",
  ].join(""),
  "base64",
);

const PLACEHOLDERS = { h264: PLACEHOLDER_KEYFRAME, hevc: PLACEHOLDER_KEYFRAME_HEVC };

/** The stand-in keyframe for a live video codec ("h264" or "hevc") as `{ au, codec }`, or null for any other. */
export function placeholderFor(codec) {
  const au = PLACEHOLDERS[codec];
  return au ? { au, codec } : null;
}
