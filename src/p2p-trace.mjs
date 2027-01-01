// A debug trace of the notices a station or camera sends on its own over P2P, for what the SDK has no event for
// yet: a camera that sounds its own siren announces it here and sends no push.
import { maskedShape } from "./push-trace.mjs";

/** P2P data types: an answer to a command, and a notice the device sends on its own. */
const DATA = 0;
const NOTICE = 2;

/** The notices that drive the eufy app's alarm bar. */
const ALARM_NOTICES = new Set([1164, 1201, 1202, 61025]);

/** Bytes of an alarm notice to print: its numbers come first, and nothing longer is needed to find them. */
const HEAD_BYTES = 32;

/**
 * The first bytes as hex, with every run of four or more printable characters replaced by its length, so the
 * numbers in a body can be read from a log without the serials or names beside them.
 */
export function maskedHex(data, max = HEAD_BYTES) {
  const printable = (b) => b >= 0x20 && b <= 0x7e;
  const parts = [];
  for (let i = 0; i < data.length && i < max;) {
    let end = i;
    while (end < data.length && printable(data[end])) end++;
    if (end - i >= 4) {
      parts.push(`<str ${end - i}>`);
      i = end;
    } else {
      parts.push(data[i].toString(16).padStart(2, "0"));
      i++;
    }
  }
  return parts.join(" ");
}

/**
 * One line for a P2P frame worth tracing, else `undefined`. An alarm notice shows its first bytes (see
 * {@link maskedHex}) or its JSON's masked structure. With `all`, any other notice is named with its size only.
 */
export function p2pNoticeSummary(frame, { all = false } = {}) {
  const { commandId, dataType } = frame ?? {};
  if (dataType !== DATA && dataType !== NOTICE) return undefined;
  const inner = Number.isInteger(frame.json?.cmd) ? frame.json.cmd : undefined;
  const alarm = ALARM_NOTICES.has(commandId) || ALARM_NOTICES.has(inner);
  if (!alarm && !(all && dataType === NOTICE)) return undefined;
  const data = frame.data ?? Buffer.alloc(0);
  const line =
    `p2p ${alarm ? "alarm notice" : "notice"}: cmd=${commandId}${inner === undefined ? "" : ` inner=${inner}`}` +
    ` station=${frame.stationSn ?? "?"} channel=${frame.channel} type=${dataType} sign=${frame.signCode} len=${data.length}`;
  if (!alarm) return line;
  return `${line} ${frame.json ? `json=${maskedShape(frame.json)}` : `head=[${maskedHex(data)}]`}`;
}
