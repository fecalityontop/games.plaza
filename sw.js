const ENCODING = "auto";
// Instead of deploying 31k individual vcsky files (over Cloudflare's
// 20k-asset limit) they live in offset-addressed packs too. The manifest
// maps each original URL to a byte range in one of the split pack parts.
const VCSKY_MOUNT = "/games/gta/vc/vcsky";
const VCSKY_PACK_BASE = VCSKY_MOUNT + "/packs/";
// Freshness is automatic, not deployment-keyed: the deployed assets are served
// with `Cache-Control: public, max-age=0, must-revalidate` and a content ETag,
// so every request revalidates. An unchanged file costs a 304; a changed file
// comes back new. There is nothing to version or bump per deploy.

const vcskyManifests = new Map();

// Pack parts are ~22 MiB each. Keep a tiny in-memory LRU for the part the
// game is streaming right now, dedupe concurrent fetches, and persist parts
// in the Cache API so a service worker restart (very common on low-memory
// machines, which otherwise re-download the same 22 MiB mid-game) doesn't
// throw them away. The persistent cache is keyed by the manifest's own content
// ETag, so a regenerated pack invalidates it automatically.
const VCSKY_PART_MEMORY_LIMIT = 2;
const VCSKY_PART_DISK_LIMIT = 10;
const VCSKY_PART_CACHE = "vcsky-parts";
const VCSKY_CACHE_VERSION_KEY = VCSKY_PACK_BASE + "en/.version";
const vcskyPartBuffers = new Map();
const vcskyPartPending = new Map();
const vcskyCachedParts = new Set();
let vcskyCacheIndex = null;
let vcskyCacheChain = Promise.resolve();
let vcskyPackVersion = null;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  // Drop stored caches from older builds, but never the heavyweight data the
  // game has already paid to download:
  // - the persisted vcsky pack parts (otherwise every future request is
  //   another 22 MiB; they self-invalidate from the manifest's ETag), and
  // - the VC shell's own bundle cache, named after the hostname, which holds
  //   the ~140 MiB engine data file. That file's name carries its engine
  //   generation (vc-sky-en-v6), so a new build uses a new key on its own;
  //   wiping the cache would only force another startup download.
  try {
    const keep = new Set([VCSKY_PART_CACHE, self.location.hostname]);
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => keep.has(k) ? Promise.resolve(false) : caches.delete(k)));
  } catch (e) {}
  await self.clients.claim();
})()));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.method !== "GET" && req.method !== "HEAD") return;
  if (url.pathname.includes(".part")) return; // part files are fetched by the handlers
  if (isVcskyFetched(url)) {
    event.respondWith(handleVcsky(req, url));
    return;
  }
  // Let the browser HTTP cache revalidate normally (the server sends
  // `must-revalidate` + ETag), so unchanged files stay cheap and changed
  // files show up without any version/token.
  event.respondWith(handle(req, url));
});

function isVcskyFetched(url) {
  const p = url.pathname;
  return ["/vcsky/fetched/", VCSKY_MOUNT + "/fetched/"]
    .some((prefix) => p.startsWith(prefix));
}

// game.js rewrites the CDN URLs to /games/gta/vc/vcsky/...; the manifest was
// generated with the original /vcsky/... keys, so normalize before lookup.
function vcskyManifestKey(pathname) {
  return pathname.startsWith(VCSKY_MOUNT + "/")
    ? "/vcsky/" + pathname.slice(VCSKY_MOUNT.length + 1)
    : pathname;
}

function withCOI(res, url) {
  if (!res || res.status === 0) return res;
  // Eaglercraft 26.3 (Horizon) shares memory across threads and needs the
  // stricter policy; the rest of the site uses "credentialless".
  const strict = !!url && (url.pathname === "/games/eagler/26.3" ||
    url.pathname.startsWith("/games/eagler/26.3/"));
  const coep = strict ? "require-corp" : "credentialless";
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", coep);
  if (strict) headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function typeFor(path) {
  if (path.endsWith(".js.unityweb")) return "application/javascript";
  return "application/octet-stream";
}

function isGzip(head) {
  return !!head && head[0] === 0x1f && head[1] === 0x8b;
}

async function peek(stream) {
  const [a, b] = stream.tee();
  const reader = a.getReader();
  const { value } = await reader.read();
  reader.cancel().catch(() => {});
  return { head: value, body: b };
}

async function sniffUrl(url) {
  const res = await fetch(url);
  if (!res.ok || !res.body) return null;
  const reader = res.body.getReader();
  const { value } = await reader.read();
  reader.cancel().catch(() => {});
  return isGzip(value) ? "gzip" : null;
}

function decode(stream, enc) {
  if (!stream) return null;
  if (enc === "gzip") return stream.pipeThrough(new DecompressionStream("gzip"));
  if (enc === "br") return stream.pipeThrough(new DecompressionStream("brotli"));
  return stream;
}

function build(url, body, length, enc) {
  const h = new Headers();
  h.set("Content-Type", typeFor(url.pathname));
  h.set("Cache-Control", "public, max-age=3600");
  if (length && !enc) h.set("Content-Length", String(length));
  return new Response(decode(body, enc), { status: 200, headers: h });
}

// Split assets (files cut into .partNNN siblings because the host limits a
// single file to 25 MiB) are looked up once and remembered briefly. The bytes
// of one part are kept in memory so a disc reader asking for many small byte
// ranges does not refetch a 26 MB part for every read.
const splitParts = new Map(); // key -> { at, found: { urls, sizes, offsets, total } | null }
const splitPartBuffers = new Map();
const SPLIT_CACHE_MS = 5 * 60 * 1000;
const SPLIT_PART_MEMORY_LIMIT = 4;
const SPLIT_PROBE_BATCH = 12;

function isHtml(response) {
  return (response.headers.get("content-type") || "").includes("text/html");
}

async function probePart(url, i) {
  const partUrl = `${url.origin}${url.pathname}.part${String(i).padStart(3, "0")}`;
  try {
    const head = await fetch(partUrl, { method: "HEAD" });
    if (!head.ok) return null;
    // A SPA fallback can answer 200 with the index page for any path.
    if (isHtml(head)) return null;
    return { url: partUrl, len: Number(head.headers.get("content-length")) || 0 };
  } catch {
    return null;
  }
}

// Split files may ship a `<file>.parts.json` sidecar listing each part's byte
// length. It makes the first range request instant (no 174 HEAD probes) and
// works on hosts that omit Content-Length from part responses.
async function readPartManifest(url) {
  try {
    const response = await fetch(`${url.origin}${url.pathname}.parts.json`, { cache: "no-store" });
    if (!response.ok || isHtml(response)) return null;
    const data = await response.json();
    const sizes = Array.isArray(data) ? data : data && data.parts;
    if (!Array.isArray(sizes) || !sizes.length || sizes.length > 100000) return null;
    const urls = [];
    const offsets = [];
    let total = 0;
    for (let i = 0; i < sizes.length; i++) {
      const size = Number(sizes[i]);
      if (!Number.isSafeInteger(size) || size <= 0) return null;
      urls.push(`${url.origin}${url.pathname}.part${String(i + 1).padStart(3, "0")}`);
      offsets.push(total);
      total += size;
    }
    return { urls, sizes: sizes.map(Number), offsets, total };
  } catch {
    return null;
  }
}

async function readPartList(url) {
  const first = await probePart(url, 1);
  if (!first) return null;
  const parts = [first];
  let next = 2;
  let done = false;
  // Probe several siblings at once: a large disc can be 150+ parts, and a
  // sequential HEAD per part would make the first range read wait too long.
  while (!done) {
    const batch = [];
    for (let j = 0; j < SPLIT_PROBE_BATCH; j++)
      batch.push(probePart(url, next++));
    const results = await Promise.all(batch);
    for (const part of results) {
      if (!part) {
        done = true;
        break;
      }
      parts.push(part);
    }
  }
  return parts;
}

async function findParts(url) {
  const key = url.origin + url.pathname;
  const cached = splitParts.get(key);
  if (cached && Date.now() - cached.at < SPLIT_CACHE_MS) return cached.found;

  const manifest = await readPartManifest(url);
  if (manifest) {
    splitParts.set(key, { at: Date.now(), found: manifest });
    return manifest;
  }

  const parts = await readPartList(url);
  if (!parts) {
    splitParts.set(key, { at: Date.now(), found: null });
    return null;
  }

  const urls = [];
  const sizes = [];
  const offsets = [];
  let total = 0;
  let known = true;
  for (const part of parts) {
    urls.push(part.url);
    sizes.push(part.len);
    offsets.push(total);
    if (part.len) total += part.len;
    else known = false;
  }
  const found = { urls, sizes, offsets, total: known ? total : 0 };
  splitParts.set(key, { at: Date.now(), found });
  return found;
}

async function splitPartBuffer(partUrl) {
  const hit = splitPartBuffers.get(partUrl);
  if (hit) {
    // Refresh LRU order.
    splitPartBuffers.delete(partUrl);
    splitPartBuffers.set(partUrl, hit);
    return hit;
  }
  const res = await fetch(partUrl);
  if (!res.ok || !res.body) throw new Error(`Part ${partUrl} failed: ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  splitPartBuffers.set(partUrl, buf);
  while (splitPartBuffers.size > SPLIT_PART_MEMORY_LIMIT)
    splitPartBuffers.delete(splitPartBuffers.keys().next().value);
  return buf;
}

// Stream exactly bytes start..end out of the split parts. Static hosts ignore
// Range headers on the parts themselves, so each part is fetched whole and
// sliced here; only one part is held at a time by the stream.
function streamPartsRange(found, start, end) {
  let index = 0;
  let buffer = null;
  let partStart = 0;
  let offset = start;
  return new ReadableStream({
    async pull(controller) {
      while (offset <= end) {
        if (!buffer) {
          while (index < found.urls.length && found.offsets[index] + found.sizes[index] - 1 < offset)
            index++;
          if (index >= found.urls.length) return controller.close();
          buffer = await splitPartBuffer(found.urls[index]);
          partStart = found.offsets[index];
        }
        const from = Math.max(0, offset - partStart);
        const to = Math.min(buffer.byteLength - 1, end - partStart);
        if (to >= from) {
          controller.enqueue(buffer.subarray(from, to + 1));
          offset = partStart + to + 1;
          return;
        }
        index++;
        buffer = null;
      }
      controller.close();
    },
    cancel() {
      buffer = null;
    },
  });
}

function buildRange(url, body, total, start, end) {
  const h = new Headers();
  h.set("Content-Type", typeFor(url.pathname));
  h.set("Cache-Control", "public, max-age=3600");
  h.set("Accept-Ranges", "bytes");
  h.set("Content-Range", `bytes ${start}-${end}/${total}`);
  h.set("Content-Length", String(end - start + 1));
  return new Response(body, { status: 206, headers: h });
}

function streamParts(urls) {
  let i = 0;
  let reader = null;
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        if (!reader) {
          if (i >= urls.length) return controller.close();
          const res = await fetch(urls[i++]);
          if (!res.ok || !res.body) return controller.error(new Error(`Part ${i} failed: ${res.status}`));
          reader = res.body.getReader();
        }
        const { done, value } = await reader.read();
        if (done) {
          reader = null;
          continue;
        }
        controller.enqueue(value);
        return;
      }
    },
    cancel() {
      return reader ? reader.cancel() : undefined;
    },
  });
}

async function handle(req, url) {
  let direct;
  try {
    direct = await fetch(req);
  } catch (e) {
    try {
      direct = await fetch(req);
    } catch {
      return new Response("Network error", { status: 504, statusText: "Gateway Timeout" });
    }
  }
  const isUnity = url.pathname.endsWith(".unityweb");

  if (direct.status !== 404) {
    if (direct.status === 200 && isUnity && req.method === "GET" && direct.body) {
      let enc = ENCODING === "auto" ? null : ENCODING;
      let body = direct.body;
      if (ENCODING === "auto") {
        const p = await peek(body);
        enc = isGzip(p.head) ? "gzip" : null;
        body = p.body;
      }
      return withCOI(build(url, body, Number(direct.headers.get("content-length")) || 0, enc), url);
    }
    return withCOI(direct, url);
  }

  // Any missing file may be a split asset; check for .partNNN siblings.
  const found = await findParts(url);
  if (!found) return withCOI(direct, url);

  let enc = null;
  if (isUnity) enc = ENCODING === "auto" ? await sniffUrl(found.urls[0]) : ENCODING;

  if (req.method === "HEAD") return withCOI(build(url, null, found.total, enc), url);

  // Disc readers ask for byte ranges. Honour them so a 4 GB ISO can be read
  // on demand instead of assembled in memory first.
  if (found.total > 0) {
    const range = parseRange(req.headers.get("Range"), found.total);
    if (range === null) {
      const h = new Headers();
      h.set("Accept-Ranges", "bytes");
      h.set("Content-Range", `bytes */${found.total}`);
      return withCOI(new Response(null, { status: 416, headers: h }), url);
    }
    if (range !== "full") {
      return withCOI(buildRange(url, streamPartsRange(found, range.start, range.end),
        found.total, range.start, range.end), url);
    }
  }

  return withCOI(build(url, streamParts(found.urls), found.total, enc), url);
}

// ---------- GTA VC: vcsky/fetched packed into range-addressable parts ----------

function vcskyPartUrl(index) {
  return new URL(`${VCSKY_PACK_BASE}en/part${String(index + 1).padStart(3, "0")}.bin`, self.location.href).href;
}

// Stable part URL. The `pack` query is the manifest's content ETag, so a
// regenerated pack addresses fresh entries automatically; no manual version.
function vcskyPartRequest(index) {
  const u = new URL(vcskyPartUrl(index));
  if (vcskyPackVersion) u.searchParams.set("pack", vcskyPackVersion);
  return u.href;
}

async function vcskyManifestVersion(res, text) {
  const etag = res.headers.get("etag");
  if (etag) return etag;
  const modified = res.headers.get("last-modified");
  if (modified) return modified;
  try {
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return String(text.length);
  }
}

// Drop persisted parts when the deployed pack changed. The manifest ETag
// changes whenever the pack is regenerated, so this needs no manual bump.
async function vcskyResetForVersion(version) {
  await vcskyWithCache(async () => {
    const cache = await caches.open(VCSKY_PART_CACHE);
    const stored = await cache.match(VCSKY_CACHE_VERSION_KEY);
    if (stored && (await stored.text()) === version) return;
    const keys = await cache.keys();
    await Promise.all(keys.map((r) => cache.delete(r)));
    await cache.put(VCSKY_CACHE_VERSION_KEY,
      new Response(version, { headers: { "Content-Type": "text/plain" } }));
    vcskyCacheIndex = [];
    vcskyCachedParts.clear();
    vcskyPartBuffers.clear();
  }).catch(() => {});
}

// The Cache API doesn't order entries, so remember insertion order for a
// bounded LRU. Small JSON object at a fixed key in the same cache.
function vcskyWithCache(fn) {
  const run = vcskyCacheChain.then(fn, fn);
  vcskyCacheChain = run.then(() => {}, () => {});
  return run;
}

async function vcskyReadIndex(cache) {
  if (vcskyCacheIndex) return vcskyCacheIndex;
  try {
    const res = await cache.match(VCSKY_PACK_BASE + "en/.index.json");
    if (res) {
      const parsed = await res.json();
      if (Array.isArray(parsed)) vcskyCacheIndex = parsed;
    }
  } catch {}
  if (!vcskyCacheIndex) vcskyCacheIndex = [];
  // A restarted service worker has an empty set; trust what the index says is
  // on disk so persisted parts are used on the very first request.
  for (const i of vcskyCacheIndex) vcskyCachedParts.add(i);
  return vcskyCacheIndex;
}

async function vcskyWriteIndex(cache, order) {
  vcskyCacheIndex = order;
  try {
    await cache.put(VCSKY_PACK_BASE + "en/.index.json",
      new Response(JSON.stringify(order), { headers: { "Content-Type": "application/json" } }));
  } catch {}
}

// Move a part to the most-recently-used end of the on-disk order. Serialized
// with stores so it can't race them; failures only cost an eviction.
function vcskyTouchPart(index) {
  return vcskyWithCache(async () => {
    const cache = await caches.open(VCSKY_PART_CACHE);
    const order = await vcskyReadIndex(cache);
    const i = order.indexOf(index);
    if (i === -1) return;
    order.splice(i, 1);
    order.push(index);
    await vcskyWriteIndex(cache, order);
  }).catch(() => {});
}

// Serialized so concurrent part loads can't corrupt the order list.
function vcskyCachePart(index, cached) {
  // Store a clone so the caller keeps its own response body (cache.put()
  // consumes whatever body it is given).
  return vcskyWithCache(async () => {
    const cache = await caches.open(VCSKY_PART_CACHE);
    await cache.put(vcskyPartRequest(index), cached);
    const order = await vcskyReadIndex(cache);
    const i = order.indexOf(index);
    if (i !== -1) order.splice(i, 1);
    order.push(index);
    const evicted = order.splice(0, Math.max(0, order.length - VCSKY_PART_DISK_LIMIT));
    for (const old of evicted) {
      if (old === index) continue;
      vcskyCachedParts.delete(old);
      try { await cache.delete(vcskyPartRequest(old)); } catch {}
    }
    await vcskyWriteIndex(cache, order);
  }).then(() => { vcskyCachedParts.add(index); })
    .catch(() => {}); // quota exceeded / private mode: memory copy still works
}

async function vcskyFromCache(index) {
  try {
    const cache = await caches.open(VCSKY_PART_CACHE);
    if (!vcskyCacheIndex) await vcskyReadIndex(cache);
    if (!vcskyCachedParts.has(index)) return null;
    const res = await cache.match(vcskyPartRequest(index));
    if (!res) {
      vcskyCachedParts.delete(index);
      return null;
    }
    const buf = await res.arrayBuffer();
    vcskyTouchPart(index); // don't await: never delay the game on bookkeeping
    return buf;
  } catch {
    vcskyCachedParts.delete(index);
    return null;
  }
}

// Fetch a pack part, preferring the in-memory copy, then the persistent one,
// and only then the network. Concurrent requests for the same part share one
// in-flight promise.
function vcskyPart(index) {
  const hit = vcskyPartBuffers.get(index);
  if (hit) {
    vcskyPartBuffers.delete(index);
    vcskyPartBuffers.set(index, hit); // refresh LRU order
    return Promise.resolve(hit);
  }

  const pending = vcskyPartPending.get(index);
  if (pending) return pending;

  const promise = (async () => {
    let buf = await vcskyFromCache(index);
    if (!buf) {
      const res = await fetch(vcskyPartRequest(index));
      if (!res.ok) throw new Error(`Pack part ${index + 1} failed: ${res.status}`);
      // Persist from a clone while this request reads the original, so the
      // disk copy never delays the game.
      const copy = res.clone();
      buf = await res.arrayBuffer();
      vcskyCachePart(index, copy);
    }
    vcskyPartBuffers.set(index, buf);
    while (vcskyPartBuffers.size > VCSKY_PART_MEMORY_LIMIT) {
      vcskyPartBuffers.delete(vcskyPartBuffers.keys().next().value);
    }
    return buf;
  })();

  vcskyPartPending.set(index, promise);
  const done = () => {
    if (vcskyPartPending.get(index) === promise) vcskyPartPending.delete(index);
  };
  promise.then(done, done);
  return promise;
}

// An entry is [packOffset, storedLength, rawLength, encoding]. The pack is
// split into CHUNK-sized files, so an entry can straddle two parts. Static
// assets ignore Range headers; slice the cached part buffer(s) instead.
async function vcskyStoredBytes(manifest, entry) {
  const [offset, storedLength] = entry;
  const first = Math.floor(offset / manifest.chunkSize);
  const last = Math.floor((offset + storedLength - 1) / manifest.chunkSize);
  const indices = [];
  for (let i = first; i <= last; i++) indices.push(i);
  const buffers = await Promise.all(indices.map(vcskyPart));
  const chunks = [];
  for (let n = 0; n < indices.length; n++) {
    const i = indices[n];
    const part = new Uint8Array(buffers[n]);
    const from = i === first ? offset - i * manifest.chunkSize : 0;
    const to = i === last ? offset + storedLength - i * manifest.chunkSize : part.byteLength;
    chunks.push(part.subarray(from, to));
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(storedLength);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
  return out;
}

async function gunzip(data) {
  const ds = new DecompressionStream("gzip");
  return new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer();
}

async function handleVcsky(req, url) {
  try {
    return await handleVcskyInner(req, url);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    console.error(`[vcsky] ${url.pathname}: ${message}`);
    return withCOI(new Response(`vcsky asset unavailable: ${message}`, {
      status: 502,
      headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
    }), url);
  }
}

async function handleVcskyInner(req, url) {
  const key = vcskyManifestKey(url.pathname);
  const manifest = await vcskyManifest();
  if (!manifest) return withCOI(new Response(null, { status: 404 }), url);
  const entry = manifest.entries[key];
  if (!entry) return withCOI(new Response(null, { status: 404 }), url);

  const [, , rawLength, encoding] = entry;
  const total = encoding ? rawLength : entry[1];
  const headers = new Headers({
    "Content-Type": contentTypeFor(url.pathname),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  });
  const range = parseRange(req.headers.get("Range"), total);
  if (range === null) {
    headers.set("Content-Range", `bytes */${total}`);
    return withCOI(new Response(null, { status: 416, headers }), url);
  }
  headers.set("Content-Length", range === "full" ? String(total) : String(range.end - range.start + 1));
  if (range !== "full") headers.set("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
  if (req.method === "HEAD") {
    return withCOI(new Response(null, { status: range === "full" ? 200 : 206, headers }), url);
  }

  const start = range === "full" ? 0 : range.start;
  const end = range === "full" ? total - 1 : range.end;
  const stored = await vcskyStoredBytes(manifest, entry);
  const raw = encoding === "gzip" ? await gunzip(stored) : stored;
  return withCOI(new Response(raw.slice(start, end + 1), {
    status: range === "full" ? 200 : 206,
    headers,
  }), url);
}

function contentTypeFor(path) {
  if (path.endsWith(".mp3")) return "audio/mpeg";
  if (path.endsWith(".wav")) return "audio/wav";
  if (path.endsWith(".adf")) return "application/octet-stream";
  if (path.endsWith(".dff")) return "model/3ds";
  if (path.endsWith(".txd")) return "image/vnd.valve.source.texture";
  return "application/octet-stream";
}

async function vcskyManifest() {
  const p = VCSKY_PACK_BASE + "en/manifest.json";
  if (vcskyManifests.has(p)) return vcskyManifests.get(p);
  try {
    const u = new URL(p, self.location.href);
    // `no-cache` forces revalidation, so the manifest and the pack version
    // derived from it are current even when the browser has a copy.
    const res = await fetch(u, { cache: "no-cache" });
    if (!res.ok) return null;
    const text = await res.text();
    const manifest = JSON.parse(text);
    const version = await vcskyManifestVersion(res, text);
    if (version !== vcskyPackVersion) {
      vcskyPackVersion = version;
      await vcskyResetForVersion(version);
    }
    vcskyManifests.set(p, manifest);
    return manifest;
  } catch { return null; }
}

function parseRange(header, total, maxSpan = Infinity) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!m || (!m[1] && !m[2])) return "full";
  let start;
  let end;
  if (m[1]) {
    start = Number(m[1]);
    // `bytes=N-` means "to the end"; split assets cap it so one response
    // cannot balloon to the size of the whole disc.
    end = m[2] ? Number(m[2]) : Math.min(total - 1, start + maxSpan - 1);
  } else {
    start = Math.max(0, total - Number(m[2]));
    end = total - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return "full";
  end = Math.min(end, total - 1);
  if (start > end || start >= total) return null;
  return { start, end };
}
