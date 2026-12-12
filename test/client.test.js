'use strict';

/**
 * 用一个极简的假 DOM 跑 index.html 里的内联脚本，
 * 验证「连上控制服务 / 收到 SSE / 关闭画面 / file:// 静态模式」这几种行为。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const INLINE_SCRIPT = HTML.match(/<script>([\s\S]*?)<\/script>/)[1];

function makeFrame() {
  return {
    cloneNode: makeFrame,
    parentNode: { insertBefore() {} },
    _src: '',
    style: {},
    get src() {
      return this._src;
    },
    set src(v) {
      this._src = v;
    },
    removeAttribute(name) {
      if (name === 'src') this._src = '';
    },
  };
}

function makeHint() {
  return { innerHTML: '', style: { display: 'none' } };
}

/**
 * @param {{ protocol?: string, search?: string, state?: object|null, fetchFails?: boolean, obs?: boolean }} opts
 */
function boot(opts = {}) {
  const frame = makeFrame();
  const hint = makeHint();
  const sources = [];
  const players = [];
  const reports = [];
  const state = opts.state === undefined ? { kind: 'video', id: 'AAAAAAAAAAA' } : opts.state;

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onmessage = null;
      this.onopen = null;
      this.onerror = null;
      sources.push(this);
    }
    close() {
      this.readyState = 2;
    }
    emit(stateObj) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'target', state: stateObj }) });
    }
  }

  const sandbox = {
    console,
    URLSearchParams,
    JSON,
    Number,
    String,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    document: {
      getElementById: (id) => (id === 'player' ? frame : hint),
      createElement: () => ({}), head: { appendChild() {} },
    },
    window: {
      obsstudio: opts.obs ? {} : null, innerWidth: 1080, innerHeight: 1920,
      YT: { Player: class {
        constructor(el, { events }) {
          this.frame = el;
          this.events = events;
          players.push(this);
        }
        getPlayerState() { return 1; }
        getVideoUrl() { return this.frame.src; }
        destroy() { this.destroyed = true; }
      } },
    },
    location: { protocol: opts.protocol || 'http:', origin: 'http://127.0.0.1:8765', search: opts.search || '' },
    EventSource: FakeEventSource,
    fetch: async (url, init) => {
      if (url === '/api/playback') reports.push(JSON.parse(init.body));
      if (opts.fetchFails) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, json: async () => state };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(INLINE_SCRIPT, sandbox);
  return { frame, hint, sources, sandbox, players, reports };
}

const tick = () => new Promise((r) => setImmediate(r));

test('连上控制服务后，按服务端状态加载视频', async () => {
  const { frame, hint, sources } = boot({ state: { kind: 'video', id: 'BBBBBBBBBBB' } });
  await tick();
  await tick();
  assert.match(frame.src, /youtube\.com\/embed\/BBBBBBBBBBB\?/);
  assert.match(frame.src, /autoplay=1/);
  assert.strictEqual(hint.style.display, 'none');
  assert.strictEqual(sources.length, 1, '应该建立一条 SSE 连接');
  assert.strictEqual(sources[0].url, '/api/events');
  assert.doesNotMatch(frame.src, /enablejsapi/);
});

test('OBS 回执只确认当前视频和当前切换，忽略旧播放器的迟到事件', async () => {
  const { players, reports, sources } = boot({ obs: true, state: { id: 'AAAAAAAAAAA', updatedAt: 'first' } });
  await tick();
  const first = players[0];
  assert.match(first.frame.src, /enablejsapi=1/);
  first.events.onStateChange({ target: first, data: 1 });
  assert.deepEqual(reports[0], { id: 'AAAAAAAAAAA', updatedAt: 'first', playing: true, size: '1080x1920', error: 0 });
  sources[0].emit({ id: 'BBBBBBBBBBB', updatedAt: 'second' });
  assert.ok(first.destroyed);
  first.events.onStateChange({ target: first, data: 1 });
  assert.equal(reports.length, 1);
  const next = players[1];
  next.events.onError({ target: next, data: 150 });
  assert.equal(reports[1].error, 150);
  assert.equal(reports[1].updatedAt, 'second');
  next.getVideoUrl = () => 'https://youtu.be/AAAAAAAAAAA';
  next.events.onStateChange({ target: next, data: 1 });
  assert.equal(reports[2].playing, false);
});

test('收到 SSE 消息立即换台', async () => {
  const { frame, sources } = boot({ state: { kind: 'video', id: 'BBBBBBBBBBB' } });
  await tick();
  await tick();
  sources[0].emit({ kind: 'video', id: 'CCCCCCCCCCC' });
  assert.match(frame.src, /embed\/CCCCCCCCCCC\?/);
});

test('关闭画面 => black 屏 + 提示', async () => {
  const { frame, hint, sources } = boot({ state: { kind: 'video', id: 'BBBBBBBBBBB' } });
  await tick();
  await tick();
  sources[0].emit({ kind: 'none', id: null });
  assert.strictEqual(frame.src, 'about:blank');
  assert.strictEqual(hint.style.display, 'flex');
  assert.match(hint.innerHTML, /还没有指定直播目标/);
});

test('绑定频道但未开播 => 显示等待提示', async () => {
  const { frame, hint, sources } = boot({ state: { kind: 'video', id: 'BBBBBBBBBBB' } });
  await tick();
  await tick();
  sources[0].emit({ kind: 'channel', id: null, channelUrl: 'https://www.youtube.com/@abc', note: '没有直播' });
  assert.strictEqual(frame.src, 'about:blank');
  assert.match(hint.innerHTML, /等待直播开始/);
  assert.match(hint.innerHTML, /@abc/);
  assert.match(hint.innerHTML, /没有直播/);
});

test('同样的 ID 不重复加载（避免画面闪断）', async () => {
  const { frame, sources } = boot({ state: { kind: 'video', id: 'BBBBBBBBBBB' } });
  await tick();
  await tick();
  frame.src = 'sentinel';
  sources[0].emit({ kind: 'video', id: 'BBBBBBBBBBB' });
  assert.strictEqual(frame.src, 'sentinel');
});

test('file:// 静态模式：地址带 ?v= 立即播放', async () => {
  const { frame } = boot({ protocol: 'file:', search: '?v=DDDDDDDDDDD', fetchFails: true });
  assert.match(frame.src, /embed\/DDDDDDDDDDD\?/);
});

test('file:// 下控制服务不可用也不报错', async () => {
  const { frame } = boot({ protocol: 'file:', search: '', fetchFails: true });
  await tick();
  await tick();
  assert.strictEqual(frame.src, '');
});
