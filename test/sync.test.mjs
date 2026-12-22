import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "sync-logic.js"), "utf8");
const swSource = fs.readFileSync(path.join(root, "sw.js"), "utf8");

const sandbox = { console, URL, Date };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const Sync = sandbox.DeviceTestSync;
assert.ok(Sync, "DeviceTestSync missing");

const NOW = "2026-12-21T03:00:00.000Z";
const LATER = "2026-12-21T04:00:00.000Z";
const EARLIER = "2026-12-21T02:00:00.000Z";

function live(id, updatedAt, extra) {
  return Object.assign({
    id,
    company: "Samsung",
    productName: "Galaxy Watch 6",
    model: "SM-R930",
    serial: "SN 1",
    screenSize: "",
    appearance: "Normal",
    functionality: "Fully functional",
    lockState: "Unlocked",
    missingParts: "",
    missingNone: true,
    hardwareState: ["Normal"],
    finalGrade: "Like New",
    startTime: "2026-12-21T09:00",
    finishTime: "2026-12-21T09:12",
    notes: "screen scuff",
    createdAt: EARLIER,
    updatedAt,
    pending: false,
    deletedAt: null,
  }, extra || {});
}

test("v1 IndexedDB rows gain sync fields without losing notes, grades, or extra blobs", () => {
  const v1 = {
    id: "row-1",
    company: "Apple",
    productName: "iPad",
    model: "A16",
    serial: "ABC",
    appearance: "Scratch",
    functionality: "Partially functional",
    lockState: "PIN locked",
    finalGrade: "Used",
    notes: "crack by the camera",
    hardwareState: ["Faulty display"],
    missingNone: false,
    missingParts: "pencil",
    createdAt: EARLIER,
    photoBlob: "not-a-real-photo-but-keep-it",
  };
  const row = Sync.migrateStoredRecord(v1, NOW);
  assert.equal(row.id, "row-1");
  assert.equal(row.notes, "crack by the camera");
  assert.equal(row.finalGrade, "Used");
  assert.equal(row.appearance, "Scratch");
  assert.deepEqual(row.hardwareState, ["Faulty display"]);
  assert.equal(row.photoBlob, "not-a-real-photo-but-keep-it");
  assert.equal(row.updatedAt, EARLIER);
  assert.equal(row.deletedAt, null);
  assert.equal(row.pending, true);
  assert.equal(v1.pending, undefined, "migration must not mutate the original record");

  const already = Sync.migrateStoredRecord({ id: "row-2", createdAt: EARLIER, updatedAt: LATER, pending: false, deletedAt: null, notes: "keep" }, NOW);
  assert.equal(already.pending, false);
  assert.equal(already.updatedAt, LATER);
  assert.equal(already.notes, "keep");
  assert.equal(Sync.migrateStoredRecord(null, NOW), null);
});

test("soft delete keeps a pending tombstone and drops the live row", () => {
  const state = { entries: [live("a", NOW)], tombstones: [] };
  const next = Sync.softDelete(state, "a", LATER);
  assert.equal(next.ok, true);
  assert.equal(next.entries.length, 0);
  assert.equal(next.tombstones.length, 1);
  assert.equal(next.tombstones[0].deletedAt, LATER);
  assert.equal(next.tombstones[0].updatedAt, LATER);
  assert.equal(next.tombstones[0].pending, true);
  assert.equal(next.tombstones[0].notes, "screen scuff");
  assert.equal(state.entries.length, 1, "input state is not mutated");
  assert.equal(state.entries[0].deletedAt, null);
  const missing = Sync.softDelete(next, "nope", LATER);
  assert.equal(missing.ok, false);
  assert.equal(missing.tombstones.length, 1);
});

test("pull merges by updatedAt and keeps a newer pending local write", () => {
  const local = live("a", LATER, { pending: true, notes: "typed offline" });
  const other = live("b", NOW, { notes: "untouched" });
  const remote = [
    live("a", NOW, { notes: "server older" }),
    live("c", LATER, { notes: "from another device" }),
  ];
  const merged = Sync.mergePull({ entries: [local, other], tombstones: [] }, remote);
  const a = merged.entries.find((e) => e.id === "a");
  const b = merged.entries.find((e) => e.id === "b");
  const c = merged.entries.find((e) => e.id === "c");
  assert.equal(a.notes, "typed offline");
  assert.equal(a.pending, true);
  assert.equal(b.notes, "untouched");
  assert.equal(c.notes, "from another device");
  assert.equal(c.pending, false);
  assert.equal(merged.tombstones.length, 0);
});

test("a newer remote tombstone removes the live row and a newer remote row restores it", () => {
  const removed = Sync.mergePull(
    { entries: [live("a", NOW)], tombstones: [] },
    [live("a", LATER, { deletedAt: LATER, notes: "gone" })]
  );
  assert.equal(removed.entries.length, 0);
  assert.equal(removed.tombstones[0].deletedAt, LATER);
  assert.equal(removed.tombstones[0].pending, false);

  const kept = Sync.mergePull(
    { entries: [live("a", LATER, { pending: true, notes: "still editing" })], tombstones: [] },
    [live("a", NOW, { deletedAt: NOW })]
  );
  assert.equal(kept.entries.length, 1);
  assert.equal(kept.entries[0].notes, "still editing");
  assert.equal(kept.tombstones.length, 0);

  const back = Sync.mergePull(removed, [live("a", "2026-12-21T05:00:00.000Z", { deletedAt: null, notes: "restored" })]);
  assert.equal(back.entries.length, 1);
  assert.equal(back.entries[0].notes, "restored");
  assert.equal(back.entries[0].pending, false);
  assert.equal(back.tombstones.length, 0);
});

test("an unknown tombstone is remembered so a later stale copy cannot recreate it", () => {
  const merged = Sync.mergePull({ entries: [], tombstones: [] }, [live("ghost", NOW, { deletedAt: NOW })]);
  assert.equal(merged.entries.length, 0);
  assert.equal(merged.tombstones[0].id, "ghost");
  assert.equal(merged.tombstones[0].pending, false);
});

test("push results clear pending only for the write that was sent", () => {
  const state = {
    entries: [live("a", NOW, { pending: true }), live("b", LATER, { pending: true, notes: "edited during sync" })],
    tombstones: [live("c", NOW, { pending: true, deletedAt: NOW })],
  };
  const sent = { a: NOW, b: NOW, c: NOW };
  const next = Sync.applyPushResults(state, [
    { id: "a", status: "accepted" },
    { id: "b", status: "accepted" },
    { id: "c", status: "unchanged" },
  ], sent);
  assert.equal(next.entries.find((e) => e.id === "a").pending, false);
  assert.equal(next.entries.find((e) => e.id === "b").pending, true);
  assert.equal(next.entries.find((e) => e.id === "b").notes, "edited during sync");
  assert.equal(next.tombstones.find((e) => e.id === "c").pending, false);
  assert.deepEqual(Array.from(Sync.pendingPayload(next), (e) => e.id), ["b"]);
});

test("a conflict adopts the server row unless a newer local edit happened after the push", () => {
  const state = {
    entries: [live("a", NOW, { pending: true, notes: "local" }), live("b", LATER, { pending: true, notes: "newer local" })],
    tombstones: [],
  };
  const sent = { a: NOW, b: NOW };
  const next = Sync.applyPushResults(state, [
    { id: "a", status: "conflict", entry: live("a", NOW, { notes: "server won the tie" }) },
    { id: "b", status: "conflict", entry: live("b", NOW, { notes: "older server" }) },
  ], sent);
  assert.equal(next.entries.find((e) => e.id === "a").notes, "server won the tie");
  assert.equal(next.entries.find((e) => e.id === "a").pending, false);
  assert.equal(next.entries.find((e) => e.id === "b").notes, "newer local");
  assert.equal(next.entries.find((e) => e.id === "b").pending, true);
});

test("conflict can move a row into or out of the tombstone list", () => {
  const deleted = Sync.applyPushResults(
    { entries: [live("a", NOW, { pending: true })], tombstones: [] },
    [{ id: "a", status: "conflict", entry: live("a", LATER, { deletedAt: LATER }) }],
    { a: NOW }
  );
  assert.equal(deleted.entries.length, 0);
  assert.equal(deleted.tombstones[0].deletedAt, LATER);
  assert.equal(deleted.tombstones[0].pending, false);

  const restored = Sync.applyPushResults(
    deleted,
    [{ id: "a", status: "conflict", entry: live("a", "2026-12-21T06:00:00.000Z", { notes: "alive", deletedAt: null }) }],
    { a: LATER }
  );
  assert.equal(restored.tombstones.length, 0);
  assert.equal(restored.entries[0].notes, "alive");
});

test("cursor only moves forward and pushes are chunked", () => {
  assert.equal(Sync.advanceCursor(0, 4), 4);
  assert.equal(Sync.advanceCursor(8, 4), 8);
  assert.equal(Sync.advanceCursor("3", "3"), 3);
  assert.equal(Sync.advanceCursor("nope", 2), 2);
  assert.equal(Sync.advanceCursor(1, null), 1);
  const parts = Sync.chunk([{ id: "a" }, { id: "b" }, { id: "c" }], 2);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0].map((e) => e.id), ["a", "b"]);
  assert.deepEqual(parts[1].map((e) => e.id), ["c"]);
});

test("server address accepts an origin and strips an API suffix", () => {
  assert.equal(Sync.apiBase(""), "");
  assert.equal(Sync.apiBase("example.com"), "");
  assert.equal(Sync.apiBase("ftp://example.com"), "");
  assert.equal(Sync.apiBase("https://testlog.example.com"), "https://testlog.example.com");
  assert.equal(Sync.apiBase("https://testlog.example.com/"), "https://testlog.example.com");
  assert.equal(Sync.apiBase("https://testlog.example.com/api/v1/sync"), "https://testlog.example.com");
  assert.equal(Sync.apiBase("https://testlog.example.com/healthz"), "https://testlog.example.com");
  assert.equal(Sync.apiBase("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
});

test("adoptRemote forces pending false and keeps the entry fields", () => {
  const row = Sync.adoptRemote({ id: "a", notes: "n", updatedAt: NOW, hardwareState: ["Faulty port"], deletedAt: null });
  assert.equal(row.pending, false);
  assert.equal(row.notes, "n");
  assert.deepEqual(row.hardwareState, ["Faulty port"]);
  assert.equal(row.deletedAt, null);
  assert.equal(Sync.adoptRemote({ notes: "no id" }), null);
});

test("service worker source bypasses sync URLs before the cache", () => {
  assert.match(swSource, /function isUncachedAPI/);
  const fetchAt = swSource.indexOf('addEventListener("fetch"');
  assert.ok(fetchAt > 0);
  const handler = swSource.slice(fetchAt);
  assert.match(handler, /if \(isUncachedAPI\(url\)\)/);
  const bypassAt = handler.indexOf("if (isUncachedAPI(url))");
  const cacheAt = handler.indexOf("staleWhileRevalidate(request)");
  assert.ok(bypassAt > 0 && cacheAt > bypassAt);
});
