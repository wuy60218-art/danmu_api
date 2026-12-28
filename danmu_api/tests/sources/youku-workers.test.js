import test from 'node:test';
import assert from 'node:assert/strict';
import { Globals, globals } from '../../configs/globals.js';
import YoukuSource from '../../sources/youku.js';
import { withMockFetch } from '../helpers/context.js';
import { addEpisode } from '../../utils/cache-util.js';
import { handleRequestWithTrace } from '../../worker.js';

async function episode(t, respond, channels = 'apk,web', concurrency = 8) {
  const previous = globals.deployPlatform;
  t.after(() => { globals.deployPlatform = previous; });
  Globals.init({ LOG_LEVEL: 'error', SOURCE_CHANNELS: 'youku:' + channels,
    YOUKU_CONCURRENCY: String(concurrency) });
  globals.deployPlatform = 'cloudflare';
  let active = 0, peak = 0, requests = 0;
  const calls = [];
  const mockFetch = async (url, init) => {
    requests++;
    const target = String(url);
    if (target.includes('openapi.youku.com')) return Response.json({ duration: 2716.28 });
    if (target.includes('mmstat.com')) return new Response('', { headers: { etag: 'test' } });
    if (target.includes('weakget')) return Response.json({}, {
      headers: { 'set-cookie': '_m_h5_tk=test_1; Path=/; _m_h5_tk_enc=test; Path=/' },
    });
    if (target.includes('refreshAccessToken')) {
      return Response.json({ data: { result: { listUrl: 'https://cdn.youku.test/list' } } });
    }
    if (target.includes('cdn.youku.test/list')) {
      const mat = Number(new URL(target).searchParams.get('mat'));
      calls.push({ mat, channel: 'cdn' });
      return Response.json({ code: 1, data: { list: respond(mat, 'cdn', calls.length) } });
    }
    if (!target.includes('mopen.youku.danmu.list')) throw Error('unexpected request');
    const { mat, ctype } = JSON.parse(new URLSearchParams(init.body).get('data'));
    const channel = Number(ctype) === 3002 ? 'apk' : 'web';
    calls.push({ mat, channel });
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise(resolve => setTimeout(resolve, mat % 3));
      const items = respond(mat, channel, calls.length);
      return Response.json({ data: { result: { code: 0, data: { result: items.map(i => ({ playat: i * 60000 })) } } } });
    } finally { active--; }
  };
  const items = await withMockFetch(mockFetch, () => new YoukuSource().getEpisodeDanmu(
    'https://v.youku.com/v_show/id_XNjQ3ODMyNjU3Mg==.html'));
  return { items: items.map(row => row.playat / 60000), calls, peak, requests };
}

const expected = Array.from({ length: 46 }, (_, index) => index);

test('Workers: default CDN shares one index for the entire episode, clips past the end', async t => {
  const { items, calls, requests } = await episode(t, mat => [
    { playat: mat * 60000 }, { playat: 2758990 },
  ], '');
  assert.ok(calls.every(c => c.channel === 'cdn'));
  assert.equal(requests, 50);
  assert.deepEqual(items, expected);
});

test('Workers: reuse a working channel, cover 46 minutes in 50 calls and restore timeline order', async t => {
  const { items, calls, peak, requests } = await episode(t, (mat, channel) => {
    if (channel === 'apk') throw Error('unavailable');
    return [mat];
  });
  assert.equal(requests, 50);
  assert.equal(calls.filter(x => x.channel === 'apk').length, 1);
  assert.equal(peak, 8);
  assert.deepEqual(items, expected);
});

test('Workers: defer a failed minute, keep valid empty results and respect lower concurrency', async t => {
  const { items, calls, peak } = await episode(t, (mat, channel) => {
    if (mat === 15 && channel === 'apk') throw Error('timeout');
    return mat === 17 ? [] : [mat];
  }, 'apk,web', 3);
  assert.equal(peak, 3);
  assert.equal(calls.length, 47);
  assert.deepEqual(calls.at(-1), { mat: 15, channel: 'web' });
  assert.deepEqual(items, expected.filter(i => i !== 17));
});

test('Workers: stop on quota exhaustion, keep both ends and never invent missing rows', async t => {
  const { items, calls } = await episode(t, (mat, channel, n) => {
    if (n > 8) throw Error('Too many subrequests.');
    return [mat];
  }, 'apk', 1);
  assert.equal(calls.length, 9);
  assert.equal(items.length, 8);
  assert.equal(items[0], 0);
  assert.equal(items.at(-1), 45);
  assert.ok(items.includes(22));
});

test('Workers: same-origin continuation reassembles all minutes without duplicate metadata or DNS lookups', async t => {
  const env = { TOKEN: 'test-only', LOG_LEVEL: 'error', DAN_ANY_MODE: 'lite' };
  Globals.init(env);
  const ep = addEpisode('https://v.youku.com/v_show/id_test.html', '【youku】 第1集');
  const initial = new URL('https://example.test/test-only/api/v2/comment/' + ep.id + '?format=json&duration=true');
  const calls = [];
  let lookups = 0, network = 0;
  const fetchImpl = async (url, init) => {
    const target = String(url);
    network++;
    if (target.includes('openapi.youku.com')) return Response.json({ duration: 2716.28 });
    if (target.includes('mmstat.com')) return new Response('', { headers: { etag: 'test' } });
    if (target.includes('weakget')) return Response.json({}, {
      headers: { 'set-cookie': '_m_h5_tk=test_1; Path=/; _m_h5_tk_enc=test; Path=/' },
    });
    const { mat } = JSON.parse(new URLSearchParams(init.body).get('data'));
    calls.push(mat);
    const result = [{ playat: mat * 60000 + 100, content: 'minute ' + mat }];
    return Response.json({ data: { result: { code: 0, data: { result } } } });
  };
  const get = url => handleRequestWithTrace(new Request(url), env, 'cloudflare', '192.0.2.1');
  await withMockFetch(fetchImpl, async () => {
    assert.equal((await get(new URL(initial.pathname.replace('test-only','wrong'), initial))).status, 401);
    const response = await get(initial);
    assert.equal(response.status, 307);
    const loc = response.headers.get('location');
    assert.ok(loc.startsWith('?') && !loc.includes('test-only'));
    assert.equal(calls.length, 32);
    assert.equal(lookups, 3);
    assert.ok(network + 2 * lookups <= 50);
    lookups = network = 0;
    const next = await get(new URL(loc, initial));
    assert.equal(next.status, 200);
    const data = await next.json();
    assert.equal(lookups, 3);
    assert.ok(network + 2 * lookups <= 50);
    assert.deepEqual(calls.sort((a,b) => a-b), expected);
    assert.equal(data.comments.length, 46);
    assert.equal(data.videoDuration, 2716.28);
  }, { dnsLookup: async () => {
    lookups++;
    return [{ address: '93.184.216.34', family: 4 }];
  } });
});

test('Workers: URL comment requests keep continuing across pages until the full episode is covered', async t => {
  const env = { TOKEN: 'test-only', LOG_LEVEL: 'error', DAN_ANY_MODE: 'lite' };
  Globals.init(env);
  const video = 'https://v.youku.com/v_show/id_url_' + crypto.randomUUID() + '.html';
  const initial = new URL('https://example.test/test-only/api/v2/comment?url=' + encodeURIComponent(video) + '&format=json&duration=true');
  const calls = [];
  const budget = 12;
  let used = 0;
  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target.includes('openapi.youku.com')) return Response.json({ duration: 2716.28 });
    if (target.includes('mmstat.com')) return new Response('', { headers: { etag: 'test' } });
    if (target.includes('weakget')) return Response.json({}, {
      headers: { 'set-cookie': '_m_h5_tk=test_1; Path=/; _m_h5_tk_enc=test; Path=/' },
    });
    if (!target.includes('mopen.youku.danmu.list')) throw Error('unexpected request ' + target);
    if (used >= budget) throw Error('Too many subrequests.');
    used++;
    const { mat } = JSON.parse(new URLSearchParams(init.body).get('data'));
    calls.push(mat);
    const result = [{ playat: mat * 60000 + 100, content: 'minute ' + mat }];
    return Response.json({ data: { result: { code: 0, data: { result } } } });
  };
  const get = url => handleRequestWithTrace(new Request(url), env, 'cloudflare', '192.0.2.1');
  await withMockFetch(fetchImpl, async () => {
    let next = initial, response, redirects = 0;
    for (let i = 0; i < 8; i++) {
      used = 0;
      response = await get(next);
      if (response.status === 200) break;
      assert.equal(response.status, 307);
      const loc = response.headers.get('location');
      assert.ok(loc.startsWith('?') && !loc.includes('test-only'));
      next = new URL(loc, next);
      redirects++;
    }
    assert.equal(redirects, 3, 'a tight quota should require multiple continuation pages');
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(calls.sort((a, b) => a - b), expected);
    assert.equal(data.comments.length, 46);
    assert.equal(data.videoDuration, 2716.28);
  });
});
