import test from 'node:test';
import assert from 'node:assert/strict';
import { Globals, globals } from '../../configs/globals.js';
import { handleRequestWithTrace } from '../../worker.js';
import { getCommentCache } from '../../utils/cache-util.js';
import { extractTitleSeasonEpisode, resolveFileTitleMapping, resolveCommentCacheKey, searchEpisodes } from '../../apis/dandan-api.js';
import { getSourceByKey } from '../../sources/registry.js';

const env = { TOKEN: 'fixture', LOG_LEVEL: 'error', COMMENT_CACHE_MIN_COUNT: '0', DAN_ANY_MODE: 'lite', RATE_LIMIT_MAX_REQUESTS: '3' };
const makeUrl = video => new URL('https://example.test/fixture/api/v2/comment?format=json&url=' + encodeURIComponent(video));
const get = (url, ip) => handleRequestWithTrace(new Request(url), env, 'cloudflare', ip);
const next = (response, url) => new URL(response.headers.get('location'), url);

test('normalized configured aliases preserve season, episode and Chinese rules', async () => {
  Globals.init({ TITLE_MAPPING_TABLE: 'Fresh Off the Boat->初来乍到;Vision Quest->幻视任务;幻视寻踪->幻视任务', TITLE_TO_CHINESE: 'false' });
  for (const title of ['Fresh Off the Boat', 'FRESH.OFF.The.BOAT', 'Fresh_Off_the_Boat']) {
    const parsed = await extractTitleSeasonEpisode(title + '.S01E11.mkv');
    assert.equal(resolveFileTitleMapping(parsed), '初来乍到');
    assert.equal(Number(parsed.season), 1);
    assert.equal(Number(parsed.episode), 11);
  }
  assert.equal(globals.resolveTitleMapping('VISION-QUEST'), '幻视任务');
  assert.equal(globals.resolveTitleMapping('幻视寻踪'), '幻视任务');
  assert.equal(globals.resolveTitleMapping('Fresh Off the Boat Extra'), null);
});

for (const provider of ['tencent', 'iqiyi']) {
  test(provider + ' complete-only cache, bound one-use pages and default three admissions', async t => {
    Globals.init(env);
    const qq = provider === 'tencent';
    const ip = qq ? '192.0.2.20' : '192.0.2.21';
    const video = qq ? 'https://v.qq.com/x/cover/test/c4102g9a01t.html' : 'https://www.iqiyi.com/v_test.html';
    const source = getSourceByKey(provider);
    let broken = true, changed = false;
    const calls = [];
    t.mock.method(source, '_loadSegmentIndex', async () => ({
      tvid: '12345', duration: 4200, bulletPath: '23/45',
      segmentList: Array.from({ length: 70 }, (_, i) => ({ channel: qq ? 'json' : 'br', i, url: String(i + Number(changed)) })),
    }));
    t.mock.method(source, 'getEpisodeSegmentDanmu', async ({ i }) => {
      calls.push(i);
      if (i === 5 && broken) throw Error('missing');
      if (i === 8) return [];
      return [{ content: 'row ' + i, ...(qq ? { time_offset: i * 60000 } : { showTime: String(i * 60), color: 'ffffff', ct: 1 }) }];
    });
    const initial = makeUrl(video);
    const start = await get(initial, ip);
    assert.equal(start.status, 307);
    assert.equal(globals.rateLimitMaxRequests, 3);
    const page = next(start, initial);
    const key = resolveCommentCacheKey(video);
    assert.equal(getCommentCache(key), null);
    for (const invalid of [page + '&x=1', page + '&_yk=duplicate', initial + '&_yk=' + crypto.randomUUID()]) {
      assert.equal((await get(invalid, ip)).status, 409);
    }
    assert.equal((await get(page, '192.0.2.99')).status, 409);
    assert.equal(calls.length, 32);
    const second = await get(page, ip);
    assert.equal(second.status, 307);
    assert.equal((await get(page, ip)).status, 409);
    const third = await get(next(second, initial), ip);
    assert.equal(third.status, 307);
    assert.equal((await get(next(third, initial), ip)).status, 503);
    assert.equal(getCommentCache(key), null);
    const retry = await get(initial, ip);
    changed = true;
    assert.equal((await get(next(retry, initial), ip)).status, 503);
    changed = broken = false;
    let result = await get(initial, ip);
    for (let i = 0; i < 3 && result.status === 307; i++) result = await get(next(result, initial), ip);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).comments.length, 69);
    assert.equal(getCommentCache(key)?.length, 69);
    assert.equal((await get(page, ip)).status, 409);
    assert.equal((await get(initial, ip)).status, 200);
    assert.equal((await get(makeUrl(video + '?other=1'), ip)).status, 429);
  });
}

test('expired and cross-instance pages cannot restart work or publish partial results', async t => {
  Globals.init(env);
  const ip = '192.0.2.30';
  const video = 'https://v.qq.com/x/cover/test/a4102g9a01t.html';
  const initial = makeUrl(video);
  const source = getSourceByKey('tencent');
  t.mock.method(source, '_loadSegmentIndex', async () => ({
    segmentList: Array.from({ length: 40 }, (_, i) => ({ url: String(i) })),
  }));
  const fetchPart = t.mock.method(source, 'getEpisodeSegmentDanmu', async () => []);
  const page = next(await get(initial, ip), initial);
  const isolated = await import('../../utils/youku-page.js?isolated');
  const { createTrace, finishTrace, runWithTrace } = await import('../../utils/pipeline-trace.js');
  const trace = createTrace('GET', '', ip);
  const fail = () => assert.fail('unexpected fetch or admission');
  try {
    const res = await runWithTrace(trace, () => isolated.withEpisodePage(page, video, ip, fail, fail));
    assert.equal(res.status, 409);
  } finally { finishTrace(trace, false); }
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 181000);
  assert.equal((await get(page, ip)).status, 409);
  assert.equal(fetchPart.mock.callCount(), 32);
  assert.equal(getCommentCache(resolveCommentCacheKey(video)), null);
});

test('iQiyi resumes the working alternate channel after primary failure', async t => {
  Globals.init(env);
  const video = 'https://www.iqiyi.com/v_alternate.html';
  const initial = makeUrl(video);
  const source = getSourceByKey('iqiyi');
  t.mock.method(source, '_loadSegmentIndex', async () => ({
    tvid: '34567', duration: 10200, bulletPath: '45/67', segmentList: [{ channel: 'br', url: 'primary' }],
  }));
  let failures = 0;
  t.mock.method(source, 'getEpisodeSegmentDanmu', async segment => {
    if (segment.channel === 'br') { failures++; throw Error('unavailable'); }
    return [{ content: 'test ' + segment.segment_start, showTime: String(segment.segment_start), ct: 1, color: 'ffffff' }];
  });
  const ip = '192.0.2.31';
  const start = await get(initial, ip);
  assert.equal(start.status, 307);
  const result = await get(next(start, initial), ip);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).comments.length, 34);
  assert.equal(failures, 1);
});

test('dense Tencent pages preserve minute deduplication across boundaries and keep contiguous IDs', async t => {
  Globals.init(env);
  const source = getSourceByKey('tencent');
  const segments = Array.from({ length: 55 }, (_, i) => ({ segment_start: 15 * i, url: String(i), i }));
  t.mock.method(source, '_loadSegmentIndex', async () => ({ segmentList: segments }));
  const rows = i => [
    { content: 'repeat', time_offset: i * 15000, up_count: 1 },
    { content: 'unique ' + i, time_offset: i * 15000 + 2000, up_count: 2 },
  ];
  t.mock.method(source, 'getEpisodeSegmentDanmu', async ({ i }) => rows(i));
  const initial = makeUrl('https://v.qq.com/x/cover/test/b4102g9a01t.html');
  const ip = '192.0.2.32';
  let response = await get(initial, ip);
  let pages = 1;
  while (response.status === 307 && pages < 8) {
    response = await get(next(response, initial), ip);
    pages++;
  }
  assert.equal(response.status, 200);
  assert.equal(pages, 4);
  const data = await response.json();
  assert.equal(data.comments.length, 69);
  assert.equal(data.comments.at(-1).cid, 69);
  assert.equal(data.comments.at(-1).m, 'unique 54');
});

test('localized alias search prioritizes Renren and forwards season/episode', async t => {
  Globals.init({ ...env, TITLE_MAPPING_TABLE: 'Fresh Off the Boat->初来乍到', TITLE_TO_CHINESE: 'false', SOURCE_ORDER: 'douban,renren' });
  Globals.deployPlatform = 'cloudflare';
  const source = getSourceByKey('renren');
  const searched = [];
  const seasons = [];
  t.mock.method(source, 'search', async keyword => { searched.push(keyword); return []; });
  t.mock.method(source, 'handleAnimes', async (_results, _query, _animes, _details, season) => { seasons.push(season); return []; });
  const url = new URL('http://localhost/api/v2/search/episodes?anime=' + encodeURIComponent('Fresh.Off.the.Boat') + '&season=1&episode=11');
  const response = await searchEpisodes(url);
  assert.equal(response.status, 200);
  assert.deepEqual(searched, ['初来乍到']);
  assert.deepEqual(seasons, [1]);
  Globals.deployPlatform = '';
});
