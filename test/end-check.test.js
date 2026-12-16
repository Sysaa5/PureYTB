'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createEndCheck } = require('../lib/end-check');

const id = 'AAAAAAAAAAA';

function fixture(options = {}) {
  let time = 0;
  let next;
  const calls = [];
  const check = createEndCheck({
    id, liveStatus: 'is_live', now: () => time, ...options,
    async probe(...args) {
      calls.push(args);
      if (next instanceof Error) throw next;
      return typeof next === 'string' ? { id, live_status: next } : next;
    },
  });
  return {
    calls,
    async expect(value, status, elapsed = 30_000) {
      time += elapsed;
      next = value;
      assert.deepEqual(await check.poll(), { id, status, ended: status === 'ended' });
    },
  };
}

test('固定查询单场视频并沿用 Firefox 登录态，连续两次明确结束才下播', async () => {
  const f = fixture({ cookiesFromBrowser: 'firefox' });
  await f.expect('post_live', 'confirming', 0);
  await f.expect('was_live', 'ended');
  assert.equal(f.calls.length, 2);
  for (const [target, forced, options] of f.calls) {
    assert.deepEqual(target, { kind: 'video', id, watchUrl: 'https://www.youtube.com/watch?v=' + id });
    assert.equal(forced, null);
    assert.deepEqual(options, { statusOnly: true, cookiesFromBrowser: 'firefox' });
  }
});

test('指定方向跳过识别时，须先确认正在直播；显式禁用登录态继续生效', async () => {
  const f = fixture({ liveStatus: undefined, cookiesFromBrowser: '' });
  await f.expect(new Error('timeout'), 'unknown');
  await f.expect('is_upcoming', 'unknown');
  await f.expect('is_live', 'live');
  await f.expect('was_live', 'confirming');
  await f.expect('was_live', 'ended');
  assert.ok(f.calls.every(([, , options]) => options.cookiesFromBrowser === ''));
});

test('已知的回放和普通视频无需轮询，首次查到回放也不会下播', async () => {
  for (const status of ['was_live', 'post_live', 'not_live']) {
    const known = fixture({ liveStatus: status });
    await known.expect(status, 'ignored');
    assert.equal(known.calls.length, 0);
    const unknown = fixture({ liveStatus: undefined });
    await unknown.expect(status, 'ignored');
    await unknown.expect(status, 'ignored');
    assert.equal(unknown.calls.length, 1);
  }
});

test('风控、超时、缺失或矛盾的元数据、视频 ID 改变、恢复直播都清空上次确认', async () => {
  for (const value of [
    new Error('Sign in to confirm you’re not a bot'), new Error('timeout'), new Error('Video unavailable'),
    null, {}, { id, is_live: false }, { live_status: 'post_live' }, { id: 'BBBBBBBBBBB', live_status: 'was_live' },
    'not_live', 'is_upcoming', 'unexpected', 'is_live',
  ]) {
    const f = fixture();
    await f.expect('post_live', 'confirming');
    await f.expect(value, value === 'is_live' ? 'live' : 'unknown');
    await f.expect('was_live', 'confirming');
    await f.expect('was_live', 'ended');
  }
});

test('查询不能重叠，必须从首次确认完成到复查开始间隔至少 30 秒', async () => {
  let time = 0;
  let resolve;
  let calls = 0;
  const check = createEndCheck({
    id, liveStatus: 'is_live', now: () => time,
    probe() {
      calls++;
      return new Promise(done => { resolve = () => done({ id, live_status: 'post_live' }); });
    },
  });
  const first = check.poll();
  time += 40_000;
  assert.equal((await check.poll()).ended, false);
  assert.equal(calls, 1);
  resolve();
  assert.equal((await first).status, 'confirming');
  time += 29_999;
  const early = check.poll();
  time += 1;
  resolve();
  assert.equal((await early).status, 'confirming');
  const second = check.poll();
  resolve();
  assert.equal((await second).status, 'ended');
});

test('切源时重新建立检查器，即使重选同一视频也不继承上次的结束确认', async () => {
  const previous = fixture();
  await previous.expect('was_live', 'confirming');
  const next = fixture();
  await next.expect('was_live', 'confirming', 90_000);
  await next.expect('is_live', 'live');
});

test('不接受频道链接和无效视频 ID', () => {
  for (const invalid of ['@channel', 'https://youtube.com/@test/live', '', undefined, 12345678910]) {
    assert.throws(() => createEndCheck({ id: invalid }), /视频 ID/);
  }
});
