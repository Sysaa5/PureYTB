'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHls } = require('../lib/tc-hls');

const base = 'https://cdn.twitcasting.tv/tc.livehls/v1/streams/123/hls/1008.96/';
const source = base + 'media.m3u8?token=private';
const live = { id: '123', live: true, streams: { high: source, medium: base + 'other.m3u8' } };
const media = [
  '#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:84',
  '#EXT-X-MAP:URI="init.mp4?token=private"', '#EXTINF:2.000,private', 'media.84.mp4',
  '#EXTINF:2.000,', 'media.85.mp4', '',
].join('\n');

const keys = text => [...text.matchAll(/\/api\/twitcasting\/segment\/([\w-]{24})\?session=local/g)].map(m => m[1]);
const playlist = (text = media, token = 'abc') => new Response(text, {
  headers: { 'set-cookie': 'tc=' + token + '; Path=/tc.livehls/v1/streams/123/hls/; Max-Age=600; HttpOnly' },
});
const fragment = () => new Response(Buffer.from('data'), { headers: { 'content-type': 'video/mp4' } });
const redirect = location => new Response(null, { status: 302, headers: { location } });

function fixture(t, options = {}) {
  const client = createHls({
    id: '123', uploaderId: 'c:channel', session: 'local',
    getLiveSource: async () => live,
    transport: async url => url === source ? playlist() : fragment(),
    probe: async () => [{ codec_type: 'video', width: 1920, height: 1080 }],
    ...options,
  });
  t.after(() => client.close());
  return client;
}

test('按需取清单，仅发布本次会话中的不透明资源，保留时间信息并转发 Cookie', async t => {
  const calls = [];
  const hls = fixture(t, {
    async transport(url, { headers, signal }) {
      calls.push({ url, headers, signal });
      return url === source ? playlist() : fragment();
    },
  });
  const text = await hls.playlist();
  assert.doesNotMatch(text, /private|twitcasting\.tv|init\.mp4|media\.84/);
  assert.match(text, /#EXT-X-MEDIA-SEQUENCE:84/);
  assert.match(text, /#EXT-X-MAP:URI="\/api\/twitcasting\/segment\//);
  const ids = keys(text);
  assert.equal(ids.length, 3);
  assert.deepEqual(keys(await hls.playlist()), ids);
  const other = fixture(t);
  await other.playlist();
  await assert.rejects(other.segment(ids[0]), { code: 'TC_SEGMENT_NOT_FOUND' });
  await assert.rejects(hls.segment('https://example.com'), { code: 'TC_SEGMENT_NOT_FOUND' });
  assert.deepEqual(await hls.segment(ids[0]), { type: 'video/mp4', data: Buffer.from('data') });
  await hls.segment(ids[1]);
  assert.deepEqual(calls.map(c => c.url), [source, source, base + 'init.mp4?token=private', base + 'media.84.mp4']);
  assert.equal(calls[0].headers.cookie, undefined);
  for (const call of calls.slice(1)) {
    assert.equal(call.headers.cookie, 'tc=abc');
    assert.equal(call.headers.origin, 'https://twitcasting.tv');
    assert.equal(call.headers.referer, 'https://twitcasting.tv/');
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test('优先读取初始化片段，识别旋转、纯音频和缺少 ffprobe', async t => {
  for (const [streams, result] of [
    [[{ codec_type: 'video', width: 700, height: 400, side_data_list: [{ rotation: -90 }] }], { width: 400, height: 700 }],
    [[{ codec_type: 'video', width: 720, height: 1280, tags: { rotate: '270' } }], { width: 1280, height: 720 }],
    [[{ codec_type: 'audio' }], { width: null, height: null, audioOnly: true }],
    [null, { width: null, height: null }],
  ]) {
    const calls = [];
    const hls = fixture(t, {
      async getLiveSource() { return { ...live, streams: { medium: source } }; },
      async transport(url) { calls.push(url); return url === source ? playlist() : fragment(); },
      async probe(data) { assert.equal(data.toString(), 'data'); return streams; },
    });
    assert.deepEqual(await hls.prepare(), result);
    assert.deepEqual(calls, [source, base + 'init.mp4?token=private']);
  }
});

test('无 MAP 时读最新媒体片段，初始化失败不会误报就绪', async t => {
  const calls = [];
  const hls = fixture(t, {
    async transport(url) {
      calls.push(url);
      return url === source ? playlist(media.replace(/#EXT-X-MAP:.*\n/, '')) : fragment();
    },
  });
  assert.deepEqual(await hls.prepare(), { width: 1920, height: 1080 });
  assert.equal(calls[1], base + 'media.85.mp4');
  for (const response of [new Response(null, { status: 404 }), new Response(''), new Response('<html>login'),
    Response.json({ error: true })]) {
    const broken = fixture(t, { transport: async url => url === source ? playlist() : response });
    await assert.rejects(broken.prepare(), /上游|媒体/);
  }
});

test('每次重定向都核对主机和场次，不跨主机或路径发送 Cookie', async t => {
  const seen = [];
  const cdn = 'https://other.twitcasting.tv/live/stream.m3u8';
  const hls = fixture(t, {
    async transport(url, { headers }) {
      seen.push([url, headers.cookie]);
      if (url === source) return redirect(cdn);
      if (url === cdn) return new Response(media.replace('media.84.mp4', '/elsewhere/84.mp4'), {
        headers: { 'set-cookie': 'abc=1; Domain=.twitcasting.tv; Path=/live/' },
      });
      return fragment();
    },
  });
  const ids = keys(await hls.playlist());
  await hls.segment(ids[0]);
  await hls.segment(ids[1]);
  await hls.playlist();
  assert.deepEqual(seen[2], ['https://other.twitcasting.tv/live/init.mp4?token=private', 'abc=1']);
  assert.deepEqual(seen[3], ['https://other.twitcasting.tv/elsewhere/84.mp4', undefined]);
  assert.deepEqual(seen[4], [source, undefined]);
});

test('拒绝非 HTTPS、冒充主机、凭据、非标准端口、其他场次和重定向循环', async t => {
  for (const bad of [
    'http://other.twitcasting.tv/x', 'https://twitcasting.tv.example.org/x', 'https://127.0.0.1/x',
    'https://user@cdn.twitcasting.tv/x', 'https://cdn.twitcasting.tv:8443/x', base.replace('/123/', '/456/'),
  ]) {
    const direct = fixture(t, { getLiveSource: async () => ({ ...live, streams: { high: bad } }) });
    await assert.rejects(direct.playlist(), /地址|场次/);
    const next = fixture(t, { transport: async () => redirect(bad) });
    await assert.rejects(next.playlist(), /地址|场次/);
    const embedded = fixture(t, { transport: async () => playlist(media.replace('media.84.mp4', bad)) });
    await assert.rejects(embedded.playlist(), /地址|场次/);
  }
  const loop = fixture(t, { transport: async () => redirect(source) });
  await assert.rejects(loop.playlist(), /重定向/);
});

test('清单或分片返回 401/403 时重新核对场次并换取 Cookie，只重试一次', async t => {
  for (const status of [401, 403]) {
    let query = 0;
    let requests = 0;
    const hls = fixture(t, {
      async getLiveSource(user) { assert.equal(user, 'c:channel'); query++; return live; },
      async transport(url, { headers }) {
        requests++;
        if (url === source && query > 1) return playlist(media, query);
        return headers.cookie === 'tc=3' ? fragment() : new Response(null, { status });
      },
    });
    assert.deepEqual(await hls.prepare(), { width: 1920, height: 1080 });
    assert.equal(query, 3);
    assert.equal(requests, 5);
    const failed = fixture(t, { transport: async () => new Response(null, { status }) });
    await assert.rejects(failed.prepare(), { status });
  }
});

test('上游恢复连接时若已换场或结束，不再加载同一主播的新直播', async t => {
  for (const change of [{ id: '124' }, { live: false }]) {
    let query = 0;
    const hls = fixture(t, {
      async getLiveSource() { return ++query === 1 ? live : { ...live, ...change }; },
      async transport(url) { return url === source ? playlist() : new Response(null, { status: 403 }); },
    });
    const [key] = keys(await hls.playlist());
    await assert.rejects(hls.segment(key), /场次/);
    if (change.live === false) {
      await assert.rejects(hls.playlist(), /暂时无法确认/);
      assert.equal(query, 3);
      continue;
    }
    await assert.rejects(hls.playlist(), /会话已结束/);
    assert.equal(query, 2);
  }
});

test('同一场次短暂离线后可以重新取得清单', async t => {
  let query = 0, lists = 0;
  const hls = fixture(t, {
    async getLiveSource() { return ++query === 2 ? { ...live, live: false } : live; },
    async transport() { return ++lists === 2 ? new Response(null, { status: 403 }) : playlist(); },
  });
  await hls.playlist();
  await assert.rejects(hls.playlist(), /暂时无法确认/);
  assert.match(await hls.playlist(), /^#EXTM3U/);
  assert.equal(query, 3);
});

test('分片会话失效与清单轮询同时发生时，仍须续期，并发分片共用一次刷新', async t => {
  let release;
  const pause = new Promise(resolve => { release = resolve; });
  let query = 0;
  let lists = 0;
  const hls = fixture(t, {
    async getLiveSource() { query++; return live; },
    async transport(url, { headers }) {
      if (url === source) {
        if (++lists === 2) await pause;
        return playlist(media, query);
      }
      return headers.cookie === 'tc=2' ? fragment() : new Response(null, { status: 403 });
    },
  });
  const ids = keys(await hls.playlist());
  const requests = [hls.playlist(), hls.segment(ids[0]), hls.segment(ids[1])];
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all(requests);
  assert.equal(query, 2);
  assert.equal(lists, 3);
});

test('没有场次 ID 的入口每次轮询都要核实当前直播', async t => {
  let query = 0;
  const hls = fixture(t, {
    async getLiveSource() {
      return { id: ++query === 1 ? '123' : '124', live: true, streams: { low: 'https://cdn.twitcasting.tv/live.m3u8' } };
    },
    transport: async () => playlist(),
  });
  await hls.playlist();
  await assert.rejects(hls.playlist(), /场次/);
});

test('清单滚动过程中移除过旧的分片，保留最近清单的资源', async t => {
  let page = 0;
  const hls = fixture(t, {
    async transport(url) {
      if (url !== source) return fragment();
      const prefix = ++page;
      return playlist('#EXTM3U\n' + Array.from({ length: 128 }, (_, i) =>
        '#EXTINF:2,\n' + prefix + '-' + i + '.mp4').join('\n'));
    },
  });
  const [old] = keys(await hls.playlist());
  const [recent] = keys(await hls.playlist());
  await hls.playlist();
  await assert.rejects(hls.segment(old), { code: 'TC_SEGMENT_NOT_FOUND' });
  assert.equal((await hls.segment(recent)).data.toString(), 'data');
});

test('按实际接收字节限制大小，拒绝无分片、已结束或不支持的清单', async t => {
  for (const text of ['#EXTM3U\n', media + '#EXT-X-ENDLIST', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="x"',
    'x'.repeat(256 * 1024 + 1)]) {
    const hls = fixture(t, { transport: async () => playlist(text) });
    await assert.rejects(hls.playlist(), /清单|已结束|过大/);
  }
});

test('关闭会话中止请求，并发请求共用同一清单', async t => {
  let requests = 0;
  let notify;
  const started = new Promise(resolve => { notify = resolve; });
  const hls = fixture(t, {
    async transport(url, { signal }) {
      requests++;
      notify();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('private'))));
    },
  });
  const pending = [hls.playlist(), hls.playlist()];
  await started;
  hls.close();
  assert.equal(requests, 1);
  await Promise.all(pending.map(result => assert.rejects(result, /上游连接|会话已结束/)));
  await assert.rejects(hls.prepare(), /会话已结束/);
});
