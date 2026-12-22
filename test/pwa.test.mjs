import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel));
}

function readText(rel) {
  return read(rel).toString("utf8");
}

const indexHtml = readText("index.html");
const namedHtml = readText("device-test-log.html");
const swSource = readText("sw.js");
const manifest = JSON.parse(readText("manifest.webmanifest"));

function shellList() {
  const match = swSource.match(/var SHELL = (\[[\s\S]*?\]);/);
  assert.ok(match, "SHELL array missing from sw.js");
  return new Function("return " + match[1])();
}

function cacheName() {
  const match = swSource.match(/var CACHE = "([^"]+)"/);
  assert.ok(match, "CACHE name missing from sw.js");
  return match[1];
}

function assertRelative(url, label) {
  assert.equal(typeof url, "string", label);
  assert.ok(url.startsWith("./"), label + " should be relative (./): " + url);
  assert.ok(!/^([a-z][a-z0-9+.-]*:)?\/\//i.test(url), label + " is not relative: " + url);
}

function decodePNG(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "PNG signature");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    offset += 4;
    const type = buf.toString("ascii", offset, offset + 4);
    offset += 4;
    const data = buf.subarray(offset, offset + len);
    offset += len;
    offset += 4; // CRC
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      assert.equal(data[12], 0, "interlaced PNG is not expected");
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  assert.ok(channels, "unsupported PNG color type " + colorType);
  assert.equal(bitDepth, 8, "expected 8-bit PNG");
  const bpp = channels;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(height * stride);

  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  let i = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[i++];
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[i++];
      const left = x >= bpp ? out[row + x - bpp] : 0;
      const up = y > 0 ? out[row - stride + x] : 0;
      const ul = y > 0 && x >= bpp ? out[row - stride + x - bpp] : 0;
      let val = v;
      if (filter === 1) val = (v + left) & 255;
      else if (filter === 2) val = (v + up) & 255;
      else if (filter === 3) val = (v + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) val = (v + paeth(left, up, ul)) & 255;
      else if (filter !== 0) throw new Error("bad PNG filter " + filter);
      out[row + x] = val;
    }
  }

  function pixel(x, y) {
    const o = y * stride + x * bpp;
    return [out[o], out[o + 1] || 0, out[o + 2] || 0, channels === 4 ? out[o + 3] : 255];
  }
  return { width, height, pixel };
}

function near(actual, expected, tol) {
  return expected.every((channel, i) => Math.abs(actual[i] - channel) <= tol);
}

test("index.html and device-test-log.html stay identical copies", () => {
  assert.equal(indexHtml, namedHtml);
  assert.match(indexHtml, /device-test-log\.html must stay byte-for-byte identical/);
});

test("manifest is a relative standalone app shell", () => {
  assert.equal(manifest.name, "Device Test Log");
  assert.equal(manifest.short_name, "Test Log");
  assert.ok(manifest.short_name.length <= 12);
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.display, "standalone");
  assert.match(manifest.theme_color, /^#[0-9a-fA-F]{6}$/);
  assert.match(manifest.background_color, /^#[0-9a-fA-F]{6}$/);
  assert.equal(manifest.theme_color.toLowerCase(), "#f4f6f8");
  assert.equal(manifest.background_color.toLowerCase(), "#f4f6f8");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const sizes = new Map();
  for (const icon of manifest.icons) {
    assertRelative(icon.src, "icon src");
    assert.equal(icon.type, "image/png");
    const file = icon.src.replace(/^\.\//, "");
    assert.ok(fs.existsSync(path.join(root, file)), "missing " + file);
    const decoded = decodePNG(read(file));
    const [w, h] = icon.sizes.split("x").map(Number);
    assert.equal(decoded.width, w, file + " width");
    assert.equal(decoded.height, h, file + " height");
    sizes.set(icon.sizes, decoded);
  }
  assert.ok(sizes.has("192x192"));
  assert.ok(sizes.has("512x512"));
  assert.ok(sizes.has("180x180"));

  for (const decoded of sizes.values()) {
    const bg = [31, 111, 235];
    assert.ok(near(decoded.pixel(0, 0), bg, 1), "icon corner should be the brand blue");
    assert.ok(near(decoded.pixel(decoded.width - 1, decoded.height - 1), bg, 1));
    const margin = Math.floor(decoded.width * 0.08);
    assert.ok(near(decoded.pixel(margin, Math.floor(decoded.height / 2)), bg, 1), "glyph stays inside the maskable safe zone");
    let white = 0;
    let green = 0;
    const step = Math.max(1, Math.floor(decoded.width / 40));
    for (let y = 0; y < decoded.height; y += step) {
      for (let x = 0; x < decoded.width; x += step) {
        const p = decoded.pixel(x, y);
        if (p[0] > 245 && p[1] > 245 && p[2] > 245) white++;
        if (p[1] > 90 && p[1] > p[0] + 40 && p[1] > p[2] + 20) green++;
      }
    }
    assert.ok(white > 5, "icon should include the white clipboard");
    assert.ok(green > 0, "icon should include a check mark");
  }
});

test("HTML advertises the PWA with relative paths and safe-area padding", () => {
  assert.match(indexHtml, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  assert.match(indexHtml, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(indexHtml, /name="mobile-web-app-capable" content="yes"/);
  assert.match(indexHtml, /name="apple-mobile-web-app-status-bar-style" content="default"/);
  assert.match(indexHtml, /name="apple-mobile-web-app-title" content="Test Log"/);
  assert.match(indexHtml, /name="theme-color" content="#f4f6f8"/);
  assert.match(indexHtml, /name="theme-color" content="#121518" media="\(prefers-color-scheme: dark\)"/);
  assert.match(indexHtml, /rel="manifest" href="\.\/manifest\.webmanifest"/);
  assert.match(indexHtml, /rel="apple-touch-icon" href="\.\/icons\/apple-touch-icon\.png"/);
  assert.match(indexHtml, /env\(safe-area-inset-top\)/);
  assert.match(indexHtml, /env\(safe-area-inset-bottom\)/);
  assert.match(indexHtml, /env\(safe-area-inset-left\)/);
  assert.match(indexHtml, /env\(safe-area-inset-right\)/);
  assert.match(indexHtml, /id="netStatus"/);
  assert.match(indexHtml, /id="updateBanner"/);
  assert.match(indexHtml, /id="updateReload"/);
  assert.match(indexHtml, /navigator\.serviceWorker\.register\("\.\/sw\.js", \{ scope: "\.\/", updateViaCache: "none" \}\)/);
  assert.match(indexHtml, /SKIP_WAITING/);
  assert.match(indexHtml, /file:\/\/ keeps working/);

  const tags = indexHtml.match(/<(?:script|link)\b[^>]*>/gi) || [];
  assert.ok(tags.length >= 3);
  for (const tag of tags) {
    const attr = tag.match(/\b(?:src|href)\s*=\s*["']([^"']+)["']/i);
    if (!attr) continue;
    assertRelative(attr[1], tag);
  }
  assert.equal(indexHtml.match(/https?:\/\//g), null, "page must not depend on a CDN or other external URL");
});

test("IndexedDB name is unchanged and v1 rows upgrade in place", () => {
  assert.match(indexHtml, /var DB_NAME = "amDeviceTestLog"/);
  assert.match(indexHtml, /var STORE = "entries"/);
  assert.match(indexHtml, /idb\.open\(DB_NAME, 2\)/);
  assert.match(indexHtml, /DeviceTestSync\.migrateStoredRecord/);
  assert.doesNotMatch(indexHtml, /deleteObjectStore/);
  assert.match(indexHtml, /version:2/);
  assert.match(indexHtml, /id="exportCsv"/);
  assert.match(indexHtml, /id="exportJson"/);
  assert.match(indexHtml, /id="importFile"/);
  assert.match(indexHtml, /id="shareCsv"/);
  assert.match(indexHtml, /id="syncSettingsBtn"/);
  assert.match(indexHtml, /id="syncNowBtn"/);
  assert.match(indexHtml, /id="syncServer"/);
  assert.match(indexHtml, /id="syncToken"/);
  assert.match(indexHtml, /src="\.\/sync-logic\.js"/);
  assert.match(indexHtml, /scheduleSync\(0\)/);
  assert.match(indexHtml, /addEventListener\("online", function\(\)\{ renderNet\(\); scheduleSync\(0\); \}\)/);
  assert.match(indexHtml, /SYNC_DEBOUNCE_MS = 1500/);
});

test("footer version and service worker cache name move together", () => {
  const version = indexHtml.match(/Device Test Log · (v[\d.-]+)/);
  assert.ok(version, "footer version");
  assert.equal(cacheName(), "device-test-log-" + version[1]);
  const shell = shellList();
  for (const item of shell) assertRelative(item, "SHELL entry");
  assert.ok(shell.includes("./index.html"));
  assert.ok(shell.includes("./device-test-log.html"));
  assert.ok(shell.includes("./manifest.webmanifest"));
  for (const icon of manifest.icons) assert.ok(shell.includes(icon.src), "precache missing " + icon.src);
  for (const item of shell) {
    assert.ok(fs.existsSync(path.join(root, item.replace(/^\.\//, ""))), "shell file missing " + item);
  }
});

function bootServiceWorker(files) {
  const origin = "https://lyonplus.github.io";
  const scriptURL = origin + "/device-test-log/sw.js";
  const dirURL = origin + "/device-test-log/";
  const cacheMaps = new Map();
  const listeners = {};
  const state = { offline: false, skipWaiting: 0, claim: 0 };

  function toAbs(input) {
    if (typeof input === "string") return new URL(input, scriptURL).href;
    if (input && input.url) return input.url;
    throw new TypeError("bad request");
  }

  function makeResponse(entry) {
    return new Response(entry.body, { status: entry.status, headers: entry.headers });
  }

  class FakeCache {
    constructor(map) {
      this.map = map;
    }
    async addAll(urls) {
      for (const url of urls) await this.add(url);
    }
    async add(url) {
      const res = await fetchImpl(toAbs(url));
      if (!res.ok) throw new TypeError("addAll failed for " + url + " status " + res.status);
      await this.put(url, res);
    }
    async put(request, response) {
      const url = toAbs(request);
      const body = await response.clone().arrayBuffer();
      const headers = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      this.map.set(url, { body, status: response.status, headers });
    }
    async match(request) {
      const hit = this.map.get(toAbs(request));
      return hit ? makeResponse(hit) : undefined;
    }
  }

  const caches = {
    async open(name) {
      if (!cacheMaps.has(name)) cacheMaps.set(name, new Map());
      return new FakeCache(cacheMaps.get(name));
    },
    async keys() {
      return [...cacheMaps.keys()];
    },
    async delete(name) {
      return cacheMaps.delete(name);
    },
    async match(request) {
      const url = toAbs(request);
      for (const map of cacheMaps.values()) {
        if (map.has(url)) return makeResponse(map.get(url));
      }
      return undefined;
    },
  };

  async function fetchImpl(input) {
    if (state.offline) throw new TypeError("offline");
    const url = new URL(toAbs(input));
    assert.equal(url.origin, origin);
    let rel = url.pathname.replace(/^\/device-test-log\//, "");
    if (rel.startsWith("/")) rel = rel.slice(1);
    if (rel === "") rel = "index.html";
    const file = files[rel];
    if (!file) return new Response("missing " + rel, { status: 404, headers: { "Content-Type": "text/plain" } });
    const headers = { "Content-Type": file.type || "application/octet-stream" };
    return new Response(file.body, { status: file.status || 200, headers });
  }

  const self = {
    location: { href: scriptURL, origin },
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    skipWaiting() {
      state.skipWaiting += 1;
      return Promise.resolve();
    },
    clients: {
      claim() {
        state.claim += 1;
        return Promise.resolve();
      },
    },
  };

  const context = vm.createContext({
    self,
    caches,
    fetch: fetchImpl,
    Response,
    Request,
    URL,
    Headers,
    Promise,
    console,
  });
  vm.runInContext(swSource, context);

  async function fire(type, event) {
    const waits = [];
    let responsePromise = null;
    let respondWithCalled = false;
    event.waitUntil = (p) => {
      waits.push(Promise.resolve(p));
    };
    event.respondWith = (p) => {
      respondWithCalled = true;
      responsePromise = p;
    };
    for (const fn of listeners[type] || []) fn(event);
    await Promise.all(waits);
    const response = responsePromise ? await responsePromise : undefined;
    return { respondWithCalled, response };
  }

  return { fire, caches, state, scriptURL, dirURL, origin };
}

function realFiles() {
  const files = {};
  for (const item of shellList()) {
    const rel = item.replace(/^\.\//, "");
    files[rel] = { body: read(rel), type: rel.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream" };
  }
  return files;
}

function request(url, extra) {
  return Object.assign(
    {
      method: "GET",
      url,
      mode: "cors",
      headers: new Headers({ accept: "*/*" }),
    },
    extra
  );
}

test("service worker precaches the shell, serves it offline, and drops old caches", async () => {
  const files = realFiles();
  const env = bootServiceWorker(files);
  const cache = cacheName();

  await env.caches.open("device-test-log-old");
  await env.fire("install", {});
  const shell = shellList();
  const opened = await env.caches.open(cache);
  for (const item of shell) {
    const hit = await opened.match(new URL(item, env.scriptURL).href);
    assert.ok(hit, "missing precache " + item);
    assert.equal(hit.status, 200);
    assert.ok((await hit.arrayBuffer()).byteLength > 20);
  }
  const directory = await opened.match(env.dirURL);
  assert.ok(directory, "directory URL should be cached from index.html");
  assert.match(Buffer.from(await directory.arrayBuffer()).toString("utf8"), /<title>Device Test Log<\/title>/);

  await env.fire("activate", {});
  assert.deepEqual(await env.caches.keys(), [cache]);
  assert.equal(env.state.claim, 1);

  env.state.offline = true;
  const nav = await env.fire("fetch", {
    request: request(env.dirURL + "?source=pwa", {
      mode: "navigate",
      headers: new Headers({ accept: "text/html" }),
    }),
  });
  assert.equal(nav.respondWithCalled, true);
  assert.equal(nav.response.status, 200);
  const html = Buffer.from(await nav.response.arrayBuffer()).toString("utf8");
  assert.match(html, /Device Test Log/);
  assert.match(html, /id="exportCsv"/);

  const icon = await env.fire("fetch", {
    request: request(new URL("./icons/icon-192.png", env.scriptURL).href),
  });
  assert.equal(icon.response.status, 200);
  assert.ok((await icon.response.arrayBuffer()).byteLength > 100);

  const named = await env.fire("fetch", {
    request: request(new URL("./device-test-log.html", env.scriptURL).href, { mode: "navigate" }),
  });
  assert.match(Buffer.from(await named.response.arrayBuffer()).toString("utf8"), /Device Test Log/);
});

test("navigation prefers the network, then updates the cached shell", async () => {
  const files = realFiles();
  const env = bootServiceWorker(files);
  await env.fire("install", {});
  files["index.html"] = {
    body: Buffer.from("<!DOCTYPE html><title>Device Test Log</title><p>v-next</p>"),
    type: "text/html",
  };
  const nav = await env.fire("fetch", {
    request: request(env.dirURL, { mode: "navigate", headers: new Headers({ accept: "text/html" }) }),
  });
  const html = Buffer.from(await nav.response.arrayBuffer()).toString("utf8");
  assert.match(html, /v-next/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const cached = await (await env.caches.open(cacheName())).match(new URL("./index.html", env.scriptURL).href);
  assert.match(Buffer.from(await cached.arrayBuffer()).toString("utf8"), /v-next/);
});

test("service worker ignores cross-origin, non-GET, and its own script", async () => {
  const env = bootServiceWorker(realFiles());
  await env.fire("install", {});
  const cross = await env.fire("fetch", {
    request: request("https://cdn.example.com/font.woff2"),
  });
  assert.equal(cross.respondWithCalled, false);

  const post = await env.fire("fetch", {
    request: request(env.dirURL, { method: "POST" }),
  });
  assert.equal(post.respondWithCalled, false);

  const script = await env.fire("fetch", { request: request(env.scriptURL) });
  assert.equal(script.respondWithCalled, false);
});

test("service worker never caches /api or /healthz", async () => {
  const files = realFiles();
  files["api/v1/sync"] = { body: Buffer.from('{"cursor":7,"entries":[{"id":"a"}]}'), type: "application/json" };
  files["healthz"] = { body: Buffer.from('{"status":"ok","db":"ok"}'), type: "application/json" };
  const env = bootServiceWorker(files);
  await env.fire("install", {});
  await env.fire("activate", {});

  const apiURL = env.origin + "/api/v1/sync?since=0";
  const healthURL = env.origin + "/healthz";
  const scopedHealth = env.origin + "/device-test-log/healthz";
  files["device-test-log/healthz"] = files["healthz"];

  const api = await env.fire("fetch", { request: request(apiURL) });
  assert.equal(api.respondWithCalled, true);
  assert.equal(api.response.status, 200);
  assert.match(Buffer.from(await api.response.arrayBuffer()).toString("utf8"), /"cursor":7/);
  assert.equal(await env.caches.match(apiURL), undefined);

  const health = await env.fire("fetch", { request: request(healthURL) });
  assert.equal(health.respondWithCalled, true);
  assert.match(Buffer.from(await health.response.arrayBuffer()).toString("utf8"), /"status":"ok"/);
  assert.equal(await env.caches.match(healthURL), undefined);

  const scoped = await env.fire("fetch", { request: request(scopedHealth) });
  assert.equal(scoped.respondWithCalled, true);
  assert.equal(await env.caches.match(scopedHealth), undefined);

  const post = await env.fire("fetch", {
    request: request(env.origin + "/api/v1/sync", { method: "POST" }),
  });
  assert.equal(post.respondWithCalled, true);

  env.state.offline = true;
  await assert.rejects(env.fire("fetch", { request: request(apiURL) }));
  await assert.rejects(env.fire("fetch", { request: request(healthURL) }));
  const keys = await env.caches.keys();
  assert.deepEqual(keys, [cacheName()]);
});

test("SKIP_WAITING asks the waiting worker to take over", async () => {
  const env = bootServiceWorker(realFiles());
  await env.fire("message", { data: { type: "SKIP_WAITING" } });
  assert.equal(env.state.skipWaiting, 1);
  await env.fire("message", { data: { type: "OTHER" } });
  assert.equal(env.state.skipWaiting, 1);
});

function extractFunction(source, name) {
  const needle = "function " + name + "(";
  const start = source.indexOf(needle);
  assert.ok(start >= 0, "missing function " + name);
  let i = source.indexOf("{", start);
  let depth = 0;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error("unclosed function " + name);
}

function gradingApi() {
  const source = [
    "hwList",
    "hwFaults",
    "hwIsNormal",
    "isFrpLock",
    "hardwareNotFunctioning",
    "suggestFinalGrade",
    "gradeBadgeClass",
  ].map((name) => extractFunction(indexHtml, name)).join("\n");
  return new Function(source + "\nreturn { suggestFinalGrade, hardwareNotFunctioning, isFrpLock, gradeBadgeClass, hwList };")();
}

function storedEntryApi() {
  const grades = indexHtml.match(/var GRADES = (\[[^\]]+\]);/);
  const aliases = indexHtml.match(/var FINAL_ALIASES = (\{.*?\});/);
  const locks = indexHtml.match(/var LOCKS = (\[[^\]]+\]);/);
  const fields = indexHtml.match(/var FIELDS = (\[[^\]]+\]);/);
  assert.ok(grades && aliases && locks && fields, "grade lists missing");
  const source = ["hwList", "uid", "canonLock", "migrateLock", "fixDT", "normalize", "canon"]
    .map((name) => extractFunction(indexHtml, name))
    .join("\n");
  return new Function(
    source +
      "\nvar GRADES = " + grades[1] +
      "\nvar FINAL_ALIASES = " + aliases[1] +
      "\nvar LOCKS = " + locks[1] +
      "\nvar FIELDS = " + fields[1] +
      "\nreturn { normalize, canon, canonLock, GRADES, FINAL_ALIASES };"
  )();
}

test("FRP is a final grade in the form, filters, stats list, and badge styles", () => {
  assert.match(indexHtml, /var GRADES = \["New","Open Box","Like New","Used","FRP","As Is"\];/);
  assert.match(indexHtml, /Device Test Log · v2026-12-21\.3/);
  assert.equal(cacheName(), "device-test-log-v2026-12-21.3");
  assert.match(indexHtml, /id="gradeHelp"/);
  assert.match(indexHtml, /aria-describedby="gradeHelp"/);
  assert.match(indexHtml, /FRP: the hardware is good, and the device is locked \(account, activation, or screen lock\)\./);
  assert.match(indexHtml, /As Is: the hardware is damaged, broken, or not functioning\./);
  assert.match(indexHtml, /A locked device with damaged hardware is still As Is\./);
  assert.match(indexHtml, /Missing parts do not change this grade\./);
  assert.match(indexHtml, /--frp:#5b21b6; --frp-bg:#f3e8ff;/);
  assert.match(indexHtml, /--frp:#e9d5ff; --frp-bg:#3b2463;/);
  assert.match(indexHtml, /\.badge\.frp\{color:var\(--frp\);font-weight:600;background:var\(--frp-bg\)\}/);
  assert.match(indexHtml, /gradeBadgeClass\(e\.finalGrade\)/);
  assert.match(indexHtml, /applyGradeRule\(true\)/);
  assert.match(indexHtml, /\["Final grade","finalGrade"\]/);
  assert.match(indexHtml, /idb\.open\(DB_NAME, 2\)/);
  assert.doesNotMatch(indexHtml, /idb\.open\(DB_NAME, 1\)/);
  assert.doesNotMatch(indexHtml, /e\.finalGrade\s*=\s*suggestFinalGrade/);
  assert.doesNotMatch(extractFunction(indexHtml, "normalize"), /suggestFinalGrade|FRP/);

  for (const id of ["finalGrade", "filterGrade"]) {
    const block = indexHtml.match(new RegExp('<select id="' + id + '"[^>]*>([\\s\\S]*?)<\\/select>'));
    assert.ok(block, id);
    const labels = [...block[1].matchAll(/<option(?: value="[^"]*")?>([^<]*)<\/option>/g)].map((m) => m[1]);
    assert.deepEqual(
      labels.filter((label) => ["New", "Open Box", "Like New", "Used", "FRP", "As Is"].includes(label)),
      ["New", "Open Box", "Like New", "Used", "FRP", "As Is"]
    );
  }
});

test("suggestFinalGrade distinguishes FRP from As Is", () => {
  const { suggestFinalGrade, gradeBadgeClass } = gradingApi();
  const lockedGood = {
    lockState: "Account locked",
    appearance: "Normal",
    functionality: "Unable to check",
    hardwareState: ["Normal"],
    missingParts: "charger",
    missingNone: false,
  };

  assert.equal(suggestFinalGrade(lockedGood), "FRP");
  assert.equal(suggestFinalGrade({ ...lockedGood, lockState: "PIN locked", functionality: "Fully functional", appearance: "Scratch" }), "FRP");
  assert.equal(suggestFinalGrade({ ...lockedGood, lockState: "Locked", functionality: "" }), "FRP");
  assert.equal(suggestFinalGrade({ ...lockedGood, lockState: "Tracked", functionality: "Unable to activate" }), "FRP");
  assert.equal(suggestFinalGrade({ ...lockedGood, missingParts: "", missingNone: true }), "FRP");
  assert.equal(gradeBadgeClass("FRP"), " frp");
  assert.equal(gradeBadgeClass("As Is"), "");

  assert.equal(suggestFinalGrade({ ...lockedGood, hardwareState: ["Faulty display"] }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, hardwareState: ["Normal", "Faulty battery / charging"] }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, hardwareState: "Normal; Faulty port" }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, hardwareState: ["Won't power on"] }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, hardwareState: ["Stuck CD slot"] }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, appearance: "Broken" }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, functionality: "Dead" }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, functionality: "Partially functional" }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, functionality: "No internet over Wi-Fi" }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, lockState: "Unable to power on", functionality: "Dead" }), "As Is");
  assert.equal(suggestFinalGrade({ ...lockedGood, lockState: "Unable to charge", functionality: "Fully functional" }), "As Is");
  assert.equal(suggestFinalGrade({
    lockState: "Unlocked",
    appearance: "Broken",
    functionality: "Fully functional",
    hardwareState: ["Normal"],
  }), "As Is");

  assert.equal(suggestFinalGrade({ ...lockedGood, lockState: "Unlocked", functionality: "Fully functional", missingParts: "charger" }), "");
  assert.equal(suggestFinalGrade({ ...lockedGood, lockState: "Unable to check", functionality: "Fully functional" }), "");
  assert.equal(suggestFinalGrade({ ...lockedGood, hardwareState: [] }), "");
  assert.equal(suggestFinalGrade({ ...lockedGood, hardwareState: null }), "");
  assert.equal(suggestFinalGrade({}), "");
});

test("saved grades and import aliases keep existing entries intact", () => {
  const { normalize, canon, canonLock, GRADES, FINAL_ALIASES } = storedEntryApi();
  const stored = normalize({
    id: "old-as-is",
    createdAt: "2024-05-01T12:00:00.000Z",
    updatedAt: "2024-05-01T12:30:00.000Z",
    productName: "Phone",
    model: "A1",
    finalGrade: "As Is",
    lockState: "Account locked",
    functionality: "Unable to check",
    appearance: "Normal",
    hardwareState: ["Normal"],
    missingParts: "charger",
    notes: "keep me",
  });
  assert.equal(stored.id, "old-as-is");
  assert.equal(stored.finalGrade, "As Is");
  assert.equal(stored.lockState, "Account locked");
  assert.equal(stored.functionality, "Unable to check");
  assert.deepEqual(stored.hardwareState, ["Normal"]);
  assert.equal(stored.missingParts, "charger");
  assert.equal(stored.notes, "keep me");
  assert.equal(stored.createdAt, "2024-05-01T12:00:00.000Z");

  const frp = normalize({
    id: "saved-frp",
    createdAt: "2024-06-01T00:00:00.000Z",
    productName: "Tablet",
    finalGrade: "FRP",
    lockState: "PIN locked",
    hardwareState: ["Faulty display"],
  });
  assert.equal(frp.finalGrade, "FRP");
  assert.deepEqual(frp.hardwareState, ["Faulty display"]);

  const custom = normalize({ id: "custom-grade", createdAt: "2024-01-01T00:00:00.000Z", productName: "Watch", finalGrade: "Refurbished" });
  assert.equal(custom.finalGrade, "Refurbished");

  assert.equal(canon("frp", GRADES, FINAL_ALIASES), "FRP");
  assert.equal(canon("FRP", GRADES, FINAL_ALIASES), "FRP");
  assert.equal(canon("factory reset protection", GRADES, FINAL_ALIASES), "FRP");
  assert.equal(canon("as-is", GRADES, FINAL_ALIASES), "As Is");
  assert.equal(canon("As Is", GRADES, FINAL_ALIASES), "As Is");
  assert.equal(canon("Open Box", GRADES, FINAL_ALIASES), "Open Box");
  assert.equal(canonLock("frp"), "Locked");
  assert.equal(canonLock("Account locked"), "Account locked");

  const oldFunc = normalize({
    id: "old-func-frp",
    createdAt: "2023-01-01T00:00:00.000Z",
    productName: "Phone",
    functionality: "frp",
    finalGrade: "As Is",
  });
  assert.equal(oldFunc.finalGrade, "As Is");
  assert.equal(oldFunc.lockState, "Locked");
  assert.equal(oldFunc.functionality, "");
});
