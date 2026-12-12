'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, probeVideo } = require('../lib/live');
const { connect } = require('../lib/obs');

const base = 'http://127.0.0.1:8765';
const target = { id: 'AAAAAAAAAAA', updatedAt: '2026-12-12' };
const hotkey = 'pureytb.bilibili.start.v2';

function fixture(options = {}) {
  const calls = [];
  const name = options.name || '转播';
  const horizontalName = options.horizontal || '横屏';
  const verticalName = options.vertical || '竖屏';
  const items = [
    { sourceName: horizontalName, sceneItemId: 23, sceneItemEnabled: false },
    { sourceName: verticalName, sceneItemId: 25, sceneItemEnabled: true },
    { sourceName: '字幕', sceneItemId: 29, sceneItemEnabled: true },
  ];
  let video = { baseWidth: 1080, baseHeight: 1920, outputWidth: 1080, outputHeight: 1920 };
  let active = !!options.active;
  let scene = options.scene || name;
  let selected = 0;
  const call = async (type, data) => {
    calls.push({ type, data });
    switch (type) {
      case 'GetStreamStatus': return { outputActive: active, outputBytes: active ? 3000 : 0 };
      case 'GetHotkeyList': return { hotkeys: options.noBridge ? [] : [options.legacy ? 'pureytb.bilibili.start' : hotkey] };
      case 'GetSceneList': return { scenes: [{ sceneName: name }], currentProgramSceneName: scene };
      case 'GetSceneItemList':
        assert.equal(data.sceneName, name);
        return { sceneItems: items };
      case 'GetCurrentProgramScene': return { currentProgramSceneName: scene };
      case 'SetCurrentProgramScene': scene = data.sceneName; return {};
      case 'GetVideoSettings': return video;
      case 'SetVideoSettings': video = data; return {};
      case 'GetInputSettings': {
        const horizontal = data.inputName === horizontalName;
        return {
          inputKind: 'browser_source',
          inputSettings: { width: horizontal ? 1920 : 1080, height: horizontal ? 1080 : 1920,
            url: data.inputName === '字幕' ? 'http://127.0.0.1:8766/' : options.url || base + '/' },
        };
      }
      case 'SetSceneItemTransform': return {};
      case 'SetSceneItemEnabled':
        items.find(item => item.sceneItemId === data.sceneItemId).sceneItemEnabled = data.sceneItemEnabled;
        return {};
      case 'GetSceneItemEnabled': return { sceneItemEnabled: !options.hidden };
      case 'TriggerHotkeyByName':
        assert.equal(data.hotkeyName, hotkey);
        assert.equal(JSON.parse(fs.readFileSync(options.file, 'utf8')).sceneName, name);
        assert.equal(selected, 1);
        active = true;
        return {};
      default: throw new Error('意外的 OBS 请求 ' + type);
    }
  };
  return {
    request: {
      call, base, active, mode: 'live', say() {}, direction: '横屏', file: options.file,
      select() { selected++; return target; },
      api(route) {
        assert.equal(route, '/api/playback?size=1920x1080');
        return { json: { ...target, playing: true, ...options.report } };
      },
    },
    items, changed: () => selected,
    requests: type => calls.filter(c => c.type === type).map(c => c.data),
  };
}

function startFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pureytb-start-'));
  t.after(() => fs.rmdirSync(dir));
  return path.join(dir, 'start.json');
}

test('首次开播适配输出、切到转播、确认播放后只调用一次 B 站脚本', async t => {
  const f = fixture({ scene: '转场', file: startFile(t) });
  await run(f.request);
  assert.deepEqual(f.requests('SetVideoSettings'), [{ baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 }]);
  assert.deepEqual(f.requests('SetCurrentProgramScene'), [{ sceneName: '转播' }]);
  assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true]);
  assert.deepEqual(f.requests('TriggerHotkeyByName'), [{ hotkeyName: hotkey }]);
});

test('另一台电脑的自定义场景及源名贯穿开播流程', async t => {
  const f = fixture({ name: 'Scene 2', scene: '准备中', horizontal: 'Browser 1', vertical: 'Browser 2', file: startFile(t) });
  await run(f.request);
  for (const action of ['SetCurrentProgramScene', 'SetSceneItemTransform', 'SetSceneItemEnabled', 'GetSceneItemEnabled']) {
    assert.ok(f.requests(action).length > 0);
    assert.ok(f.requests(action).every(r => r.sceneName === 'Scene 2'));
  }
  assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true]);
  assert.equal(f.requests('TriggerHotkeyByName').length, 1);
});

for (const mode of ['switch', 'live']) {
  test('正在推流时跨方向换源不中断，也不再次开播 ' + mode, async () => {
    const f = fixture({ active: true, noBridge: true });
    await run({ ...f.request, mode });
    assert.equal(f.requests('SetVideoSettings').length, 0);
    assert.equal(f.requests('TriggerHotkeyByName').length, 0);
    const transform = f.requests('SetSceneItemTransform')[0].sceneItemTransform;
    assert.equal(transform.boundsType, 'OBS_BOUNDS_SCALE_INNER');
    assert.equal(transform.boundsWidth, 1080);
    assert.equal(transform.boundsHeight, 1920);
    assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true]);
  });
}

test('预览只准备 OBS，不需要开播脚本', async () => {
  const f = fixture({ noBridge: true });
  await run({ ...f.request, mode: 'preview' });
  assert.equal(f.requests('TriggerHotkeyByName').length, 0);
  assert.equal(f.changed(), 1);
});

for (const [name, options, request, reason] of [
  ['直播中误用预览', { active: true }, { mode: 'preview' }, /取消预览/],
  ['正在播其他场景', { active: true, scene: '随便直播' }, {}, /其他场景/],
  ['识别过程中停推', {}, { active: true }, /推流已停止/],
  ['缺少热键', { noBridge: true }, {}, /未找到/],
  ['自定义场景仍加载旧脚本', { name: '我的场景', legacy: true }, {}, /重载/],
  ['源地址不一致', { url: 'http://127.0.0.1:8766/' }, {}, /浏览器源/],
]) {
  test(name + '时保留旧目标', async () => {
    const f = fixture(options);
    await assert.rejects(run({ ...f.request, ...request }), reason);
    assert.equal(f.changed(), 0);
    assert.equal(f.requests('TriggerHotkeyByName').length, 0);
  });
}

for (const [name, options, reason] of [
  ['播放器禁止嵌入', { report: { error: 150 } }, /150/],
  ['另一个命令已换台', { report: { updatedAt: 'later' } }, /目标已改变/],
  ['源被手动隐藏', { hidden: true }, /隐藏/],
]) {
  test(name + '时取消开播', async t => {
    const f = fixture({ ...options, file: startFile(t) });
    await assert.rejects(run(f.request), reason);
    assert.equal(f.requests('TriggerHotkeyByName').length, 0);
  });
}

test('手动指定单场方向无需连接 YouTube', async () => {
  const probe = await probeVideo({ id: target.id, kind: 'video' }, '竖屏');
  assert.deepEqual(probe, { id: target.id, direction: '竖屏' });
});

function withProxy(t, value) {
  const original = process.env.PUREYTB_PROXY;
  process.env.PUREYTB_PROXY = value;
  t.after(() => {
    if (original === undefined) delete process.env.PUREYTB_PROXY;
    else process.env.PUREYTB_PROXY = original;
  });
}

const video = { kind: 'video', id: target.id, watchUrl: 'https://www.youtube.com/watch?v=' + target.id };
const result = { stdout: JSON.stringify({ id: video.id, width: 1080, height: 1920 }) };

test('Firefox 登录态和代理一起传给 yt-dlp，不导出 Cookie', async t => {
  withProxy(t, '127.0.0.1:7897');
  await probeVideo(video, null, {
    cookiesFromBrowser: 'Firefox',
    async execute(exe, args) {
      assert.ok(args.includes('--proxy'));
      assert.equal(args[args.indexOf('--cookies-from-browser') + 1], 'firefox');
      assert.equal(args[args.indexOf('--encoding') + 1], 'utf-8');
      assert.ok(!args.includes('--cookies'));
      return result;
    },
  });
});

test('可单次禁用浏览器登录态，登录验证错误给出可操作的提示', async t => {
  withProxy(t, 'system');
  for (const browser of ['', 'firefox']) {
    await assert.rejects(probeVideo(video, null, {
      cookiesFromBrowser: browser,
      async execute(exe, args) {
        assert.equal(args.includes('--cookies-from-browser'), !!browser);
        throw Object.assign(new Error(), { stderr: 'ERROR: [youtube] Sign in to confirm you’re not a bot.' });
      },
    }), browser ? /Firefox 中登录/ : /--cookies-from-browser firefox/);
  }
});

test('显式代理传给 yt-dlp，连接重置时仅重试一次', async t => {
  withProxy(t, '127.0.0.1:7897');
  const calls = [];
  const data = await probeVideo(video, null, {
    async execute(exe, args) {
      calls.push([exe, args]);
      if (calls.length === 1) throw Object.assign(new Error(), { stderr: 'ERROR: Connection reset by peer' });
      return result;
    },
  });
  assert.equal(calls.length, 2);
  for (const [exe, args] of calls) {
    assert.equal(exe, 'yt-dlp');
    assert.ok(args.includes('--proxy'));
    assert.equal(new URL(args[args.indexOf('--proxy') + 1]).origin, 'http://127.0.0.1:7897');
    assert.equal(args.at(-1), video.watchUrl);
  }
  assert.equal(data.direction, '竖屏');
});

test('system 保留 yt-dlp 默认代理设置', async t => {
  withProxy(t, 'system');
  await probeVideo(video, null, {
    async execute(exe, args) {
      assert.ok(!args.includes('--proxy'));
      return result;
    },
  });
});

test('不可播放时显示具体原因，不重试，也不泄露代理凭据', async t => {
  withProxy(t, 'http://user:secret@127.0.0.1:7897');
  let attempts = 0;
  const messages = [];
  await assert.rejects(probeVideo(video, null, {
    say: s => messages.push(s),
    async execute() {
      attempts++;
      throw Object.assign(new Error('secret'), {
        stderr: 'WARNING: warning\nERROR: Video unavailable http://user:secret@127.0.0.1:7897\n',
      });
    },
  }), error => {
    assert.match(error.message, /Video unavailable/);
    assert.doesNotMatch([...messages, error.message].join(' '), /secret/);
    return true;
  });
  assert.equal(attempts, 1);
});

test('代理配置不合法时给出提示，手动指定方向仍可用', async t => {
  withProxy(t, 'http://:wrong');
  await assert.rejects(probeVideo(video), /代理地址无效/);
  assert.equal((await probeVideo(video, '横屏')).direction, '横屏');
});

test('未连接时返回离线错误，不递归关闭 WebSocket', { skip: typeof WebSocket === 'undefined' }, async () => {
  await assert.rejects(connect({ port: 1 }), { code: 'OFFLINE' });
});
