import { currentTrace } from './pipeline-trace.js';

// 仅处理已通过鉴权的整集 GET。续页沿用原路径，既不拼接域名也不复制路径中的令牌。
// 分页上下文与请求追踪对象关联，不能把 Cookie、用户令牌或上游地址写到日志或缓存。
const requests = new WeakMap();
const pending = new Map();
const MAX_PENDING = 2;
const LIFETIME = 30000;

class MoreSegments extends Error {
  constructor(key) {
    super('Youku comment continuation');
    this.key = key;
    this.youkuContinuation = true;
  }
}

export async function withYoukuPage(url, fetchComments) {
  const trace = currentTrace();
  if (!trace) return fetchComments();
  const now = Date.now();
  for (const [key, value] of pending) if (value.until <= now) pending.delete(key);
  const cursor = url.searchParams.get('_yk');
  // 新请求先腾出槽位，避免并发续页同时保留多份整集中间结果。
  while (cursor === null && pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
  requests.set(trace, { cursor });
  try {
    return await fetchComments();
  } catch (error) {
    if (!(error instanceof MoreSegments)) throw error;
    const query = new URLSearchParams(url.search);
    query.set('_yk', error.key);
    return new Response(null, { status: 307, headers: {
      Location: '?' + query.toString(), 'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer', 'Access-Control-Allow-Origin': '*',
    } });
  } finally {
    requests.delete(trace);
  }
}

export function getYoukuPage(videoId, count) {
  const request = requests.get(currentTrace());
  if (!request || !videoId) return null;
  const saved = pending.get(request.cursor);
  const resumable = request.cursor === null
    || (saved && saved.videoId === videoId && saved.results.length === count);
  // 续页若被调度到不同实例，尽力直接获取，绝不循环重定向。
  if (!resumable) return { first: false, results: new Array(count) };
  const results = saved ? saved.results.slice() : new Array(count);
  const before = results.filter(Boolean).length;
  return {
    first: request.cursor === null,
    results,
    complete() {
      if (request.cursor !== null) pending.delete(request.cursor);
    },
    resume(rows) {
      // 每个续页都必须实际补到新分片；没有进展就返回已有结果，避免重定向循环。
      if (rows.filter(Boolean).length <= before) {
        if (request.cursor !== null) pending.delete(request.cursor);
        return;
      }
      // 先释放已消费的旧页和多余槽位，再生成下一页快照，降低整集并发时的内存峰值。
      if (request.cursor !== null) pending.delete(request.cursor);
      while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
      const key = crypto.randomUUID();
      const next = rows.map(part => part?.map(({ playat, content, propertis, extFields }) =>
        ({ playat, content, propertis, extFields: { voteUp: extFields?.voteUp } })));
      pending.set(key, { videoId, results: next, until: Date.now() + LIFETIME });
      throw new MoreSegments(key);
    },
  };
}
