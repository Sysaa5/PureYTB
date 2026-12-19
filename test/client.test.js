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
 * @param {{ protocol?: string, search?: string, state?: object|null, fetchFails?: boolean, obs?: boolean,
 *           deferHls?: boolean, nativeHls?: boolean, blockAutoplay?: boolean }} opts
 */
function boot(opts = {}) {
  const frame = makeFrame();
  const hint = makeHint();
  const sources = [];
  const players = [];
  const reports = [];
  const scripts = [], videos = [], streams = [];
  const timers = new Set();
  let now = 0;
  function schedule(fn, delay, repeat) {
    const timer = { fn, delay, repeat, at: now + delay };
    timers.add(timer);
    return timer;
  }
  function advance(seconds = 1) {
    for (let i = 0; i < seconds; i++) {
      now += 1000;
      for (const timer of timers) {
        if (timer.at > now) continue;
        if (timer.repeat) timer.at += timer.delay;
        else timers.delete(timer);
        timer.fn();
      }
    }
  }
  class FakeHls {
    static isSupported() { return !opts.nativeHls; }
    static Events = { ERROR: 'error' };
    static ErrorTypes = { NETWORK_ERROR: 'network' };
    constructor() { streams.push(this); }
    on(event, handler) { this[event] = handler; }
    loadSource(url) { this.url = url; }
    attachMedia(video) { this.video = video; }
    destroy() { this.destroyed = true; }
  }
  function makeVideo() {
    return Object.assign(makeFrame(), {
      paused: true, currentTime: 0, readyState: 0, videoWidth: 1280, videoHeight: 720,
      canPlayType() { return 'maybe'; },
      async play() {
        if (opts.blockAutoplay) throw { name: 'NotAllowedError' };
        this.paused = false;
      },
      pause() { this.paused = true; },
      load() {},
      remove() { this.removed = true; },
    });
  }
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
    Date: { now: () => now },
    setTimeout: (fn, delay) => schedule(fn, delay, false),
    clearTimeout: timer => timers.delete(timer),
    setInterval: (fn, delay) => schedule(fn, delay, true),
    document: {
      getElementById: (id) => (id === 'player' ? frame : hint),
      createElement: tag => tag === 'video' ? makeVideo() : {},
      head: { appendChild(script) { scripts.push(script); } },
      body: { insertBefore(video) { videos.push(video); } },
    },
    window: {
      Hls: opts.deferHls ? undefined : FakeHls,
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
  return { frame, hint, sources, sandbox, players, reports, videos, streams, scripts, advance, FakeHls };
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

const twit = {
  kind: 'video', platform: 'twitcasting', uploaderId: 'c:example', id: '123456789',
  streamSession: 'session+one/=', updatedAt: 'first',
};
const playlist = '/api/twitcasting/playlist.m3u8?session=session%2Bone%2F%3D';

test('TwitCasting 有声播放，OBS 每秒仅在播放时间前进时确认就绪', async () => {
  const { frame, videos, streams, sources, reports, players, advance, sandbox } = boot({ obs: true, state: twit });
  await tick();
  const video = videos[0];
  assert.equal(frame.style.display, 'none');
  assert.equal(streams[0].url, playlist);
  assert.equal(streams[0].video, video);
  assert.ok(video.autoplay && video.playsInline && !video.muted && !video.controls);
  sources[0].emit(twit);
  sandbox.window.onYouTubeIframeAPIReady();
  assert.equal(players.length, 0);
  assert.equal(streams.length, 1);
  advance();
  assert.equal(reports[0].playing, false);
  video.readyState = 4;
  video.oncanplay();
  video.onplaying();
  advance();
  assert.equal(reports[1].playing, false);
  video.videoWidth = 0;
  video.currentTime = 1;
  advance();
  assert.equal(reports[2].playing, false, '仅有音频不足以确认画面就绪');
  video.videoWidth = 1280;
  video.currentTime++;
  advance();
  assert.deepEqual(reports[3], {
    platform: 'twitcasting', id: twit.id, updatedAt: twit.updatedAt, playing: true, size: '1080x1920', error: 0,
  });
  advance();
  assert.equal(reports.at(-1).playing, false);
  video.onwaiting();
  video.currentTime++;
  advance();
  assert.equal(reports.at(-1).playing, false);
});

test('同 ID 跨平台或会话切换，销毁旧播放器并忽略迟到事件', async () => {
  const yt = { id: '12345678901', updatedAt: 'yt' };
  const { players, streams, sources, reports } = boot({ obs: true, state: yt });
  await tick();
  sources[0].emit({ ...twit, id: yt.id });
  await tick();
  assert.ok(players[0].destroyed);
  players[0].events.onError({ target: players[0], data: 150 });
  const oldWaiting = streams[0].video.onwaiting;
  sources[0].emit({ ...twit, id: yt.id, streamSession: 'second' });
  await tick();
  assert.ok(streams[0].destroyed && streams[0].video.removed);
  assert.equal(streams[0].video.onwaiting, null);
  assert.match(streams[1].url, /session=second$/);
  oldWaiting();
  streams[0].error(null, { fatal: true });
  sources[0].emit(yt);
  assert.ok(streams[1].destroyed && streams[1].video.removed);
  assert.equal(reports.length, 0);
  assert.match(players[1].frame.src, /embed\/12345678901\?/);
  assert.notEqual(players[1].frame.style.display, 'none');
});

test('HLS 加载晚于换台时不会启动旧场次', async () => {
  const { scripts, sources, streams, videos, sandbox, FakeHls } = boot({ state: twit, deferHls: true });
  await tick();
  assert.equal(scripts[0].src, '/vendor/hls.min.js');
  sources[0].emit({ kind: 'none', id: null });
  sandbox.window.Hls = FakeHls;
  scripts[0].onload();
  await tick();
  assert.equal(streams.length, 0);
  assert.ok(videos[0].removed);
});

test('停滞或致命网络错误只重试同一清单，关闭画面后停止重试', async () => {
  const { streams, sources, reports, advance } = boot({ obs: true, state: twit });
  await tick();
  streams[0].error(null, { fatal: false, type: 'network' });
  assert.ok(!streams[0].destroyed);
  advance(15);
  await tick();
  assert.ok(streams[0].destroyed);
  assert.equal(streams[1].url, playlist);
  streams[1].error(null, { fatal: true, type: 'network' });
  advance(4);
  await tick();
  assert.equal(streams[2].url, playlist);
  assert.ok(reports.every(r => !r.playing && !r.error));
  streams[2].error(null, { fatal: true, type: 'network' });
  assert.equal(reports.at(-1).error, 2);
  advance(6);
  await tick();
  const video = streams[3].video;
  video.readyState = 4;
  video.oncanplay();
  video.onplaying();
  video.currentTime = 1;
  advance();
  assert.ok(reports.at(-1).playing);
  assert.equal(reports.at(-1).error, 0);
  streams[3].error(null, { fatal: true, type: 'network' });
  assert.equal(reports.at(-1).error, 0);
  sources[0].emit({ kind: 'none', id: null });
  advance(20);
  await tick();
  assert.equal(streams.length, 4);
});

test('浏览器原生 HLS 预览允许点击恢复有声播放，不向 OBS 发回执', async () => {
  const opts = { state: twit, nativeHls: true, blockAutoplay: true };
  const { videos, streams, hint, reports, advance } = boot(opts);
  await tick();
  const video = videos[0];
  assert.equal(video.src, playlist);
  assert.equal(streams.length, 0);
  video.oncanplay();
  await tick();
  assert.match(hint.innerHTML, /点击/);
  opts.blockAutoplay = false;
  hint.onclick();
  assert.ok(!video.paused && !video.muted);
  video.onplaying();
  video.readyState = 4;
  video.currentTime = 1;
  advance();
  assert.equal(hint.style.display, 'none');
  assert.equal(reports.length, 0);
});

test('TwitCasting 缺少会话时显示提示并回报错误', async () => {
  const { hint, streams, reports, advance } = boot({ obs: true, state: { ...twit, streamSession: null } });
  await tick();
  advance();
  assert.equal(streams.length, 0);
  assert.match(hint.innerHTML, /会话/);
  assert.equal(reports[0].playing, false);
  assert.equal(reports[0].error, 4);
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
