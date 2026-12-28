import test from 'node:test';
import assert from 'node:assert/strict';
import { Globals, globals } from '../../configs/globals.js';
import YoukuSource from '../../sources/youku.js';
import { withMockFetch } from '../helpers/context.js';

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
  assert.equal(peak, 6);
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
