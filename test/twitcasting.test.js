'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTarget } = require('../lib/target');
const { getLiveSource, transport } = require('../lib/twitcasting');
const { createRelay } = require('../lib/tc-relay');

const user = parseTarget('https://twitcasting.tv/c:example');
const movie = parseTarget('https://twitcasting.tv/c:example/movie/123456789');
const live = { live: true, id: movie.id, streams: { high: 'private' } };

test('识别主播主页、平台前缀及单场链接，保留 YouTube 频道和 11 位数字 ID', () => {
  assert.deepEqual(user, {
    platform: 'twitcasting', uploaderId: 'c:example', kind: 'channel',
    id: null, watchUrl: 'https://twitcasting.tv/c:example',
  });
  assert.equal(movie.kind, 'video');
  assert.equal(movie.id, '123456789');
  assert.deepEqual(parseTarget('twitcasting.tv/c%3Aexample/?ref=share'), user);
  assert.deepEqual(parseTarget('分享 https://ja.twitcasting.tv/c:example/twplayer/123456789?ref=foo'), movie);
  assert.equal(parseTarget('https://twitcasting.tv/g:12345678901234567890').uploaderId, 'g:12345678901234567890');
  assert.equal(parseTarget('https://twitcasting.tv/user_42/movie/12345678901').platform, 'twitcasting');
  assert.equal(parseTarget('12345678901').watchUrl, 'https://www.youtube.com/watch?v=12345678901');
  assert.equal(parseTarget('@example').watchUrl, 'https://www.youtube.com/@example/live');
});

test('不将无关网站、回放列表、嵌入路径或非法主播 ID 当成可播直播', () => {
  for (const value of [
    'https://twitcasting.tv/', 'https://twitcasting.tv.evil.test/foo', 'https://twitcasting.tv:9876/foo',
    'https://example.test/twitcasting.tv/foo','https://twitcasting.tv/u/movie/123/extra',
    'https://twitcasting.tv/abc/show/', 'https://twitcasting.tv/user/movie/test',
    'https://twitcasting.tv/abc%2Fdef', 'https://twitcasting.tv/abc%00def', 'https://twitcasting.tv/abc%2',
  ]) assert.equal(parseTarget(value), null, value);
});

test('只查询固定平台，按字符串保留场次，错误、受限和不明确状态不能判为下播', async () => {
  const query = data => getLiveSource('c:example', async url => {
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, 'https://twitcasting.tv/streamserver.php');
    assert.equal(parsed.searchParams.get('target'), 'c:example');
    return data instanceof Response ? data : Response.json(data);
  });
  assert.deepEqual(await query({ movie: { live: true, id: Number(live.id) }, 'tc-hls': { streams: live.streams } }), live);
  assert.deepEqual(await query({ movie: { live: false, id: live.id } }), { id: live.id, live: false, streams: {} });
  for (const data of [{}, { movie: { id: 123, live: 'false' } }, { movie: { live: false } },
    new Response('login'), new Response('limit', { status: 403 })]) {
    await assert.rejects(query(data), /TwitCasting/);
  }
  for (const url of ['file:///tmp/list', 'http://localhost/', 'https://twitcasting.tv.example.com/a']) {
    assert.throws(() => transport(url), /地址/);
  }
});

function fixture(t) {
  const state = { source: live, dimensions: { width: 720, height: 1280 }, closed: [], queries: 0 };
  const relay = createRelay({
    async source() { state.queries++; return state.source; },
    create({ session, getLiveSource }) {
      return {
        async prepare() { await getLiveSource(); return state.dimensions; },
        async playlist() { return (await getLiveSource()).id; },
        close() { state.closed.push(session); },
      };
    },
  });
  t.after(() => relay.close());
  return { state, relay };
}

test('准备新场次不会干扰旧场次，只有提交对应请求才切换并关闭旧会话', async t => {
  const { state, relay } = fixture(t);
  const probe = await relay.prepare(user);
  assert.equal(probe.direction, '竖屏');
  assert.equal(state.queries, 1);
  assert.doesNotMatch(JSON.stringify(probe), /private/);
  assert.equal(relay.get(probe.streamSession), null);
  const original = relay.activate(user, probe);
  const next = await relay.prepare(movie, '横屏');
  assert.equal(next.direction, '横屏');
  assert.ok(relay.get(original));
  assert.throws(() => relay.activate(user, probe), /过期/);
  assert.throws(() => relay.activate(user, next), /过期/);
  assert.throws(() => relay.activate(movie, { ...next, direction: '竖屏' }), /过期/);
  assert.throws(() => relay.activate({ ...movie, id: '99' }, next), /过期/);
  assert.throws(() => relay.activate({ ...user, uploaderId: 'other' }, next), /过期/);
  assert.deepEqual(state.closed, []);
  const current = relay.activate(movie, next);
  assert.notEqual(original, current);
  assert.deepEqual(state.closed, [original]);
  assert.equal(relay.get(original), null);
  relay.close();
  assert.equal(relay.get(current), null);
});

test('未开播、链接场次不符、非公开流、纯音频或没有宽高时给出明确结果', async t => {
  const { state, relay } = fixture(t);
  state.source = { ...live, live: false };
  await assert.rejects(relay.prepare(user), /未开播/);
  state.source = { ...live, id: '321' };
  await assert.rejects(relay.prepare(movie), /其他场次/);
  state.source = { ...live, streams: {} };
  await assert.rejects(relay.prepare(user), /公开/);
  state.source = live;
  state.dimensions = { width: null, height: null, audioOnly: true };
  await assert.rejects(relay.prepare(user, '横屏'), /音频/);
  state.dimensions = { width: null, height: null };
  await assert.rejects(relay.prepare(user), /ffprobe/);
  assert.equal((await relay.prepare(user, '竖屏')).direction, '竖屏');
});

test('服务重启后按原主播和场次恢复，直到播放器请求才查询上游', async t => {
  const { state, relay } = fixture(t);
  assert.equal(relay.restore({ ...movie, id: null }), null);
  const session = relay.restore(movie);
  assert.equal(state.queries, 0);
  assert.equal(await relay.get(session).playlist(), movie.id);
  assert.equal(state.queries, 1);
});
