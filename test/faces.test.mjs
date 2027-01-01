import { test } from "node:test";
import assert from "node:assert/strict";
import { rosterEntry, firstJsonObject, createFaces, pushedNames } from "../src/faces.mjs";

test("rosterEntry: a named person is familiar, a stranger<n> placeholder is not", () => {
  assert.deepEqual(rosterEntry({ person_id: 5, name: "Alice", relation: "family" }), [
    5,
    { name: "Alice", familiar: true },
  ]);
  for (const name of ["stranger12", "stranger_1700000000000"])
    assert.deepEqual(rosterEntry({ person_id: 7, name }), [7, { name, familiar: false }]);
  assert.deepEqual(rosterEntry({ person_id: "9", name: "Bob" }), [9, { name: "Bob", familiar: true }]);
});

test("rosterEntry: a row without a usable id or name ⇒ undefined", () => {
  assert.equal(rosterEntry({ name: "Alice" }), undefined);
  assert.equal(rosterEntry({ person_id: 5 }), undefined);
  assert.equal(rosterEntry(undefined), undefined);
});

test("firstJsonObject: skips leading junk + trailing padding", () => {
  assert.deepEqual(firstJsonObject('garbage {"data":[1,2]} trailing{'), { data: [1, 2] });
});

test("firstJsonObject: balances nested braces and braces inside strings", () => {
  assert.deepEqual(firstJsonObject('{"a":"}","b":{"c":1}}xxx'), { a: "}", b: { c: 1 } });
});

test("firstJsonObject: no object / malformed ⇒ undefined", () => {
  assert.equal(firstJsonObject("no braces"), undefined);
  assert.equal(firstJsonObject('{"a":}'), undefined);
});

test("enrichPersonName: resolves a known person, leaves others", () => {
  const ctx = { state: { faceNames: new Map([[5, { name: "Alice", familiar: true }]]) } };
  const { enrichPersonName } = createFaces(ctx);

  assert.deepEqual(enrichPersonName("personDetected", { person_id: 5 }), {
    person_id: 5,
    person_name: "Alice",
    recognized: true,
  });
  // unknown positive id ⇒ recognized:false, no name
  assert.deepEqual(enrichPersonName("personDetected", { person_id: 99 }), { person_id: 99, recognized: false });
  // person_id <= 0 ⇒ a person but no face match
  assert.deepEqual(enrichPersonName("personDetected", { person_id: -1 }), { person_id: -1, recognized: false });
  // a non-personDetected event is passed through untouched
  const motion = { deviceSn: "CAM1" };
  assert.equal(enrichPersonName("motion", motion), motion);
});

const family = (names, extra) => ({
  deviceSn: "BELL",
  eventType: 3303,
  objects: { names },
  session_id: "s1",
  ...extra,
});

test("pushedNames: the people of a 3303 without Human, blanks and repeats; nothing from any other push", () => {
  assert.deepEqual(pushedNames(family(["Alice", "Human", " Bob ", "", "Alice", 7])), ["Alice", "Bob"]);
  assert.deepEqual(pushedNames(family(["Human"])), []);
  assert.deepEqual(pushedNames({ eventType: 3101, objects: { names: ["car"] } }), []);
  assert.deepEqual(pushedNames({ eventType: 3303, objects: ["car"] }), []);
  assert.deepEqual(pushedNames(undefined), []);
});

test("enrichPersonName: a doorbell's own push names its visitors without a roster", () => {
  const { enrichPersonName } = createFaces({ state: { faceNames: new Map() } });
  const one = enrichPersonName("personDetected", family(["Alice", "Human"]));
  assert.deepEqual([one.person_name, one.person_names, one.recognized], ["Alice", ["Alice"], true]);
  assert.equal(enrichPersonName("personDetected", family(["Alice", "Bob"])).person_name, "Alice, Bob");
  assert.equal(enrichPersonName("personDetected", family(["Human"], { session_id: "s2" })).recognized, false);
});

test("enrichPersonName: the nameless push of the same recording keeps the name, any other does not", () => {
  const { enrichPersonName } = createFaces({ state: { faceNames: new Map() } });
  enrichPersonName("personDetected", family(["Alice"], { file_path: "/a" }));
  const name = (p) => enrichPersonName("personDetected", { deviceSn: "BELL", eventType: 3102, ...p }).person_name;
  assert.equal(name({ session_id: "s1" }), "Alice");
  assert.equal(name({ session_id: "other", file_path: "/a" }), "Alice");
  assert.equal(name({ session_id: "s2", file_path: "/b" }), undefined);
  assert.equal(name({}), undefined);
  assert.equal(name({ deviceSn: "OTHER", session_id: "s1" }), undefined);
});
