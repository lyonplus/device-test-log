/* Device Test Log — offline sync helpers.
   Loaded by index.html. No network and no DOM, so tests can run the file in Node.
   The page keeps working when this file is missing only for fields it fills itself;
   sync buttons call these functions. */
(function (root) {
  "use strict";

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function timeCmp(a, b) {
    var ta = Date.parse(a || "");
    var tb = Date.parse(b || "");
    if (isNaN(ta)) ta = 0;
    if (isNaN(tb)) tb = 0;
    if (ta === tb) return 0;
    return ta < tb ? -1 : 1;
  }

  /* Copy every field already stored so a v1 row is not dropped on the way to v2.
     Missing updatedAt is filled. Missing pending means the row has never synced.
     deletedAt stays null until something deletes the row. */
  function migrateStoredRecord(row, nowISO) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    var e = {};
    Object.keys(row).forEach(function (k) { e[k] = row[k]; });
    if (e.id == null) e.id = "";
    e.id = String(e.id);
    if (!e.createdAt) e.createdAt = nowISO || new Date().toISOString();
    if (!e.updatedAt) e.updatedAt = e.createdAt;
    if (!Object.prototype.hasOwnProperty.call(row, "deletedAt")) {
      e.deletedAt = row.deleted_at ? String(row.deleted_at) : null;
    } else if (e.deletedAt === "") {
      e.deletedAt = null;
    }
    if (!Object.prototype.hasOwnProperty.call(row, "pending")) e.pending = true;
    return e;
  }

  function adoptRemote(row) {
    if (!row || typeof row !== "object" || row.id == null || row.id === "") return null;
    var e = {};
    Object.keys(row).forEach(function (k) { e[k] = row[k]; });
    e.id = String(row.id);
    e.pending = false;
    if (e.deletedAt === "" || e.deletedAt === undefined) e.deletedAt = null;
    if (!e.updatedAt) e.updatedAt = e.createdAt || "";
    if (!e.createdAt) e.createdAt = e.updatedAt;
    return e;
  }

  /* Server URL the user typed, or "" when it is not an http(s) URL.
     A pasted /api/v1/sync or /healthz suffix is removed so the app can add it. */
  function apiBase(input) {
    var raw = String(input || "").trim();
    if (!raw) return "";
    if (!/^https?:\/\//i.test(raw)) return "";
    var u;
    try { u = new URL(raw); } catch (e) { return ""; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    var path = u.pathname.replace(/\/+$/, "");
    path = path.replace(/\/api\/v1\/sync$/, "").replace(/\/healthz$/, "");
    return u.origin + path;
  }

  function findIndex(list, id) {
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) return i;
    }
    return -1;
  }

  /* Remote wins unless this device has a pending write with a newer updatedAt.
     Tombstones move the row out of the live list. A newer remote row brings it back. */
  function mergePull(state, remoteEntries) {
    var entries = (state.entries || []).map(clone);
    var tombs = (state.tombstones || []).map(clone);
    (remoteEntries || []).forEach(function (remote) {
      if (!remote || remote.id == null || remote.id === "") return;
      var id = String(remote.id);
      var li = findIndex(entries, id);
      var ti = findIndex(tombs, id);
      var local = li >= 0 ? entries[li] : (ti >= 0 ? tombs[ti] : null);
      if (local && local.pending && timeCmp(local.updatedAt, remote.updatedAt) > 0) return;
      var e = clone(remote);
      e.id = id;
      e.pending = false;
      if (!e.deletedAt) e.deletedAt = null;
      if (li >= 0) entries.splice(li, 1);
      if (ti >= 0) tombs.splice(ti, 1);
      if (e.deletedAt) tombs.push(e);
      else entries.push(e);
    });
    return { entries: entries, tombstones: tombs };
  }

  function pendingPayload(state) {
    var out = [];
    (state.entries || []).concat(state.tombstones || []).forEach(function (e) {
      if (e && e.pending) out.push(clone(e));
    });
    return out;
  }

  /* sent maps id -> updatedAt that was posted. A local edit during the request
     has a different updatedAt and stays pending. A conflict adopts the server
     row unless that newer local edit is strictly later than the server copy. */
  function applyPushResults(state, results, sent) {
    var entries = (state.entries || []).map(clone);
    var tombs = (state.tombstones || []).map(clone);
    (results || []).forEach(function (r) {
      if (!r || r.id == null) return;
      var id = String(r.id);
      var li = findIndex(entries, id);
      var ti = findIndex(tombs, id);
      if (li < 0 && ti < 0) return;
      var local = li >= 0 ? entries[li] : tombs[ti];
      var sentAt = sent ? sent[id] : undefined;
      var editedSince = sentAt != null && sentAt !== "" && local.updatedAt !== sentAt;
      if ((r.status === "accepted" || r.status === "unchanged") && !editedSince) {
        local.pending = false;
        return;
      }
      if (r.status === "conflict" && r.entry) {
        if (editedSince && timeCmp(local.updatedAt, r.entry.updatedAt) > 0) return;
        var e = clone(r.entry);
        e.id = id;
        e.pending = false;
        if (!e.deletedAt) e.deletedAt = null;
        if (li >= 0) entries.splice(li, 1);
        if (ti >= 0) tombs.splice(ti, 1);
        if (e.deletedAt) tombs.push(e);
        else entries.push(e);
      }
    });
    return { entries: entries, tombstones: tombs };
  }

  function softDelete(state, id, nowISO) {
    var entries = (state.entries || []).map(clone);
    var tombs = (state.tombstones || []).map(clone);
    id = String(id);
    var li = findIndex(entries, id);
    var ti = findIndex(tombs, id);
    if (li < 0 && ti < 0) return { entries: entries, tombstones: tombs, ok: false };
    var e = clone(li >= 0 ? entries[li] : tombs[ti]);
    e.deletedAt = nowISO;
    e.updatedAt = nowISO;
    e.pending = true;
    if (li >= 0) entries.splice(li, 1);
    if (ti >= 0) tombs.splice(ti, 1);
    tombs.push(e);
    return { entries: entries, tombstones: tombs, ok: true };
  }

  function advanceCursor(current, next) {
    function num(v) {
      var n = typeof v === "number" ? v : parseInt(v, 10);
      if (!isFinite(n) || n < 0) return 0;
      return Math.floor(n);
    }
    var c = num(current);
    var n = num(next);
    return n > c ? n : c;
  }

  function chunk(list, size) {
    var out = [];
    var n = size > 0 ? size : list.length || 1;
    for (var i = 0; i < (list || []).length; i += n) out.push(list.slice(i, i + n));
    return out;
  }

  var api = {
    migrateStoredRecord: migrateStoredRecord,
    adoptRemote: adoptRemote,
    apiBase: apiBase,
    mergePull: mergePull,
    pendingPayload: pendingPayload,
    applyPushResults: applyPushResults,
    softDelete: softDelete,
    advanceCursor: advanceCursor,
    chunk: chunk,
    timeCmp: timeCmp
  };
  root.DeviceTestSync = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
