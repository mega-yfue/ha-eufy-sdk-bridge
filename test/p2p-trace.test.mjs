// The debug trace of a device's own P2P notices shows an alarm notice's numbers and never a serial or a name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskedHex, p2pNoticeSummary } from "../src/p2p-trace.mjs";

const SN = "T84A1P0000000000";
const ints = (...v) => Buffer.concat(v.map((n) => ((b) => (b.writeInt32LE(n), b))(Buffer.alloc(4))));
const frame = (commandId, data, over = {}) => ({
  commandId,
  stationSn: SN,
  channel: 0,
  dataType: 2,
  signCode: 0,
  data,
  ...over,
});

test("an alarm notice shows its numbers", () => {
  assert.equal(
    p2pNoticeSummary(frame(1201, ints(3, 30))),
    `p2p alarm notice: cmd=1201 station=${SN} channel=0 type=2 sign=0 len=8 head=[03 00 00 00 1e 00 00 00]`,
  );
});

test("text in the body is replaced by its length", () => {
  const body = Buffer.concat([ints(3), Buffer.from("Synthetic Person\0"), ints(30)]);
  assert.equal(maskedHex(body), "03 00 00 00 <str 16> 00 1e 00 00 00");
});

test("text that runs past the printed bytes is still masked whole", () => {
  const line = maskedHex(Buffer.concat([Buffer.alloc(30), Buffer.from("T84A1P0000000000")]));
  assert.ok(line.endsWith("00 <str 16>"));
});

test("an alarm notice wrapped in JSON shows its structure, not its values", () => {
  const json = { cmd: 1164, payload: { name: "Synthetic Person", left: 30 } };
  const line = p2pNoticeSummary(frame(1351, Buffer.from(JSON.stringify(json)), { json }));
  assert.match(line, /alarm notice: cmd=1351 inner=1164 .*json=\{"cmd":<num>/);
  assert.ok(!line.includes("Synthetic"));
});

test("an alarm command id that comes back as an answer is traced with its type", () => {
  assert.match(p2pNoticeSummary(frame(1201, ints(0), { dataType: 0 })), /cmd=1201 .* type=0 /);
});

test("other notices are named only when all are asked for, without their contents", () => {
  const other = frame(1351, Buffer.from("Synthetic Person"));
  assert.equal(p2pNoticeSummary(other), undefined);
  assert.equal(
    p2pNoticeSummary(other, { all: true }),
    `p2p notice: cmd=1351 station=${SN} channel=0 type=2 sign=0 len=16`,
  );
});

test("video, audio and ordinary answers are never traced", () => {
  assert.equal(p2pNoticeSummary(frame(1300, Buffer.alloc(8), { dataType: 1 }), { all: true }), undefined);
  assert.equal(p2pNoticeSummary(frame(1350, Buffer.alloc(4), { dataType: 0 }), { all: true }), undefined);
  assert.equal(p2pNoticeSummary(undefined, { all: true }), undefined);
});
