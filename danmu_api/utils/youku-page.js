import { currentTrace } from './pipeline-trace.js';

// All three providers use the same authenticated GET protocol. A cursor is a
// one-use continuation of one request, never a replacement for authentication.
const requests = new WeakMap();
const pending = new Map();
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_PAGES = 8;
const TTL = 180_000;
let used = 0;

function drop(key) {
  const item = pending.get(key);
  if (item) used -= item.bytes;
  pending.delete(key);
}

class PageSignal extends Error {
  constructor(key = null, persist = null) {
    super('Episode continuation');
    this.key = key;
    this.youkuContinuation = true;
    this.persist = persist;
  }
}

// Workers 会把同一客户端的连续请求调度到不同 isolate，模块内的 pending Map
// 无法跨 isolate 取回游标，续传就会 409。Cloudflare 的 Cache API 在同一机房
// 内共享，可作为 L2 兜底；本地 Node 测试没有 caches，仍只走内存 Map。
const CACHE_PREFIX = 'https://episode-pages.internal/';
function pageCache() {
  try {
    return typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
  } catch {
    return null;
  }
}
function cacheRequest(key) {
  return new Request(CACHE_PREFIX + key, { method: 'GET' });
}
async function writePendingCache(key, item) {
  const cache = pageCache();
  if (!cache) return;
  await cache.put(cacheRequest(key), new Response(JSON.stringify(item), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${Math.ceil(TTL / 1000)}`,
    },
  }));
}
async function readPendingCache(key) {
  const cache = pageCache();
  if (!cache) return null;
  const hit = await cache.match(cacheRequest(key));
  if (!hit) return null;
  try {
    return await hit.json();
  } catch {
    return null;
  }
}
async function deletePendingCache(key) {
  const cache = pageCache();
  if (!cache) return;
  try { await cache.delete(cacheRequest(key)); } catch { /* best effort */ }
}

function unavailable(status) {
  return Response.json({ success: false, errorCode: status,
    errorMessage: '弹幕分片未齐，请重新加载本集' }, {
    status, headers: { 'Cache-Control': 'private, no-store', 'Access-Control-Allow-Origin': '*' },
  });
}

export function missingIndex() {
  if (episodeContext()) throw new PageSignal();
  return [];
}

export function episodeContext() {
  return requests.get(currentTrace());
}

// 续传页可能落在另一个 isolate，剧集 ID→URL 的内存映射不在时，
// 用初始请求写入游标的元数据恢复资源定位。
export function episodeContinuationMeta() {
  return episodeContext()?.meta || null;
}

export function rememberEpisodeMeta(meta) {
  const ctx = episodeContext();
  if (!ctx || ctx.meta || !meta) return;
  ctx.meta = meta;
}

export async function withEpisodePage(url, resource, clientIp, admit, read) {
  const trace = currentTrace();
  if (!trace) return unavailable(503);
  const now = Date.now();
  for (const [key, value] of pending) if (value.until <= now) drop(key);
  const query = new URLSearchParams(url.search);
  const cursor = query.get('_yk');
  if (query.getAll('_yk').length > 1) return unavailable(409);
  query.delete('_yk');
  // Only the hash is kept. No token, original URL or IP is saved in pending.
  // Continuation isolates may lack the in-memory episode lookup, so recover the
  // original resource URL from the pending cursor metadata before hashing.
  const saved = cursor !== null
    ? pending.get(cursor) || await readPendingCache(cursor).catch(() => null)
    : null;
  const bindingResource = saved?.meta?.url || resource || '';
  const binding = new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(JSON.stringify([url.origin, url.pathname, query.toString(), bindingResource, clientIp])))).join('.');
  if (cursor !== null) {
    if (!saved || saved.binding !== binding || saved.until <= Date.now()) return unavailable(409);
    drop(cursor);
    await deletePendingCache(cursor);
  } else {
    const rejection = admit();
    if (rejection) return rejection;
  }
  requests.set(trace, { binding, saved, remaining: 47, metadata: new Map(), dns: new Map(), meta: saved?.meta || null });
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof PageSignal)) throw error;
    if (error.persist) await error.persist.catch(() => {});
    if (!error.key) return unavailable(503);
    query.set('_yk', error.key);
    return new Response(null, { status: 307, headers: {
      Location: '?' + query.toString(), 'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer', 'Access-Control-Allow-Origin': '*',
    } });
  } finally {
    requests.delete(trace);
  }
}

// Share metadata only within the current request (duration and episode paths).
export function episodeMetadata(key, load) {
  const ctx = episodeContext();
  if (!ctx) return load();
  if (!ctx.metadata.has(key)) ctx.metadata.set(key, load());
  return ctx.metadata.get(key);
}

function compact(source, item) {
  const { content } = item;
  if (source === 'qq') return { content, time_offset: item.time_offset,
    content_style: item.content_style, up_count: item.up_count };
  if (source === 'qiyi') return { content, showTime: item.showTime, color: item.color,
    ct: item.ct, like: item.like, color_v2: item.color_v2 };
  return { content, playat: item.playat, propertis: item.propertis,
    extFields: { voteUp: item.extFields?.voteUp } };
}

export function getEpisodePage(source, videoId, count) {
  const ctx = episodeContext();
  if (!ctx) return null;
  const { saved, binding } = ctx;
  if (!videoId || !count || (saved && (saved.source !== source || saved.videoId !== videoId
      || saved.count !== count))) throw new PageSignal();
  const results = saved ? JSON.parse(saved.json) : new Array(count);
  const before = results.filter(Array.isArray).length;
  return {
    first: !saved, results,
    resume(rows) {
      const round = (saved?.round || 0) + 1;
      if (rows.filter(Array.isArray).length <= before || round >= (ctx.blocks ? 14 : MAX_PAGES)) throw new PageSignal();
      const json = JSON.stringify(rows.map(part => part?.map(item => compact(source, item))));
      const blocks = ctx.blocks;
      const bytes = json.length * 2 + (blocks?.reduce((n, block) => n + block.length * 2, 0) || 0);
      if (bytes > MAX_BYTES) throw new PageSignal();
      while (pending.size >= 8 || used + bytes > MAX_BYTES) drop(pending.keys().next().value);
      const key = crypto.randomUUID();
      const item = { binding, fingerprint: ctx.fingerprint, source, videoId, count, json, blocks, bytes, round, until: Date.now() + TTL, meta: ctx.meta || null };
      pending.set(key, item);
      used += bytes;
      throw new PageSignal(key, writePendingCache(key, item));
    },
  };
}

// A failed segment stays missing. A successful empty array is a real result.
// Never hand incomplete rows to the regular episode cache.
export async function fetchEpisodePages(source, videoId, segments, concurrency, fetchSegment, allowFallback = false, processing = null) {
  const ctx = episodeContext();
  // Do not mix rows if an upstream index changes between requests.
  const index = segments.map(s => [s.segment_start, s.segment_end, s.url]);
  const fingerprint = new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(JSON.stringify(index)))).join('.');
  if (ctx.saved && ctx.saved.fingerprint !== fingerprint) throw new PageSignal();
  ctx.fingerprint = fingerprint;
  const page = getEpisodePage(source, videoId, segments.length);
  const { results } = page;
  // Tencent's dense timelines can exceed the CPU budget when all normalization
  // runs on the last request. Only flush complete, ordered deduplication windows.
  const incremental = Boolean(processing);
  if (ctx.saved && Boolean(ctx.saved.blocks) !== Boolean(incremental)) throw new PageSignal();
  if (incremental) ctx.blocks = ctx.saved?.blocks || [];
  const indices = segments.map((_, i) => i).filter(i => !results[i]).slice(0, incremental ? 18 : 32);
  let cursor = 0, exhausted = false;
  async function run() {
    while (cursor < indices.length && !exhausted) {
      const i = indices[cursor++];
      try {
        const rows = await fetchSegment(segments[i], ctx.dns);
        if (Array.isArray(rows)) results[i] = rows;
      } catch (error) {
        if (/too many subrequests|subrequest limit/i.test(error?.message || '')) exhausted = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, concurrency, indices.length) }, run));
  const count = results.filter(Array.isArray).length;
  if (!count && allowFallback && page.first) return null;
  if (incremental) {
    const gap = results.findIndex(part => !Array.isArray(part));
    const end = gap < 0 ? results.length : gap;
    const cutoff = gap < 0 ? Infinity
      : Math.floor(segments[gap].segment_start * 1000 / processing.bucket) * processing.bucket;
    const ready = [];
    for (let i = 0; i < end; i++) {
      const carry = [];
      for (const row of results[i]) {
        if (gap < 0 || Number(row.time_offset) < cutoff) ready.push(row);
        else carry.push(row);
      }
      results[i] = carry;
    }
    const batch = ready.length ? await processing.convert(ready) : [];
    if (gap < 0) {
      const comments = ctx.blocks.flatMap(block => JSON.parse(block)).concat(batch);
      for (let i = 0; i < comments.length; i++) comments[i].cid = i + 1;
      return comments;
    }
    if (batch.length) ctx.blocks.push(JSON.stringify(batch));
  }
  if (count !== segments.length) page.resume(results);
  return results.flat();
}
