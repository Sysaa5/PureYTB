'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, probeVideo } = require('../lib/live');
const { connect } = require('../lib/obs');

const base = 'http://127.0.0.1:8765';
const target = { id: 'AAAAAAAAAAA', updatedAt: '2026-12-12' };
const hotkey = 'pureytb.bilibili.start';

function fixture(options = {}) {
  const calls = [];
  const items = [
    { sourceName: '横屏', sceneItemId: 23, sceneItemEnabled: false },
    { sourceName: '竖屏', sceneItemId: 25, sceneItemEnabled: true },
    { sourceName: '字幕', sceneItemId: 29, sceneItemEnabled: true },
  ];
  let video = { baseWidth: 1080, baseHeight: 1920, outputWidth: 1080, outputHeight: 1920 };
  let active = !!options.active;
  let scene = options.scene || '转播';
  let selected = 0;
  const call = async (type, data) => {
    calls.push({ type, data });
    switch (type) {
      case 'GetStreamStatus': return { outputActive: active, outputBytes: active ? 3000 : 0 };
      case 'GetHotkeyList': return { hotkeys: options.noBridge ? [] : [hotkey] };
      case 'GetSceneItemList': return { sceneItems: items };
      case 'GetCurrentProgramScene': return { currentProgramSceneName: scene };
      case 'SetCurrentProgramScene': scene = data.sceneName; return {};
      case 'GetVideoSettings': return video;
      case 'SetVideoSettings': video = data; return {};
      case 'GetInputSettings': {
        const horizontal = data.inputName === '横屏';
        return {
          inputKind: 'browser_source',
          inputSettings: { width: horizontal ? 1920 : 1080, height: horizontal ? 1080 : 1920, url: options.url || base + '/' },
        };
      }
      case 'SetSceneItemTransform': return {};
      case 'SetSceneItemEnabled':
        items.find(item => item.sceneItemId === data.sceneItemId).sceneItemEnabled = data.sceneItemEnabled;
        return {};
      case 'GetSceneItemEnabled': return { sceneItemEnabled: !options.hidden };
      case 'TriggerHotkeyByName':
        assert.equal(data.hotkeyName, hotkey);
        assert.equal(selected, 1);
        active = true;
        return {};
      default: throw new Error('意外的 OBS 请求 ' + type);
    }
  };
  return {
    request: {
      call, base, active, mode: 'live', say() {}, direction: '横屏',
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

test('首次开播适配输出、切到转播、确认播放后只调用一次 B 站脚本', async () => {
  const f = fixture({ scene: '转场' });
  await run(f.request);
  assert.deepEqual(f.requests('SetVideoSettings'), [{ baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 }]);
  assert.deepEqual(f.requests('SetCurrentProgramScene'), [{ sceneName: '转播' }]);
  assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true]);
  assert.deepEqual(f.requests('TriggerHotkeyByName'), [{ hotkeyName: hotkey }]);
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
  test(name + '时取消开播', async () => {
    const f = fixture(options);
    await assert.rejects(run(f.request), reason);
    assert.equal(f.requests('TriggerHotkeyByName').length, 0);
  });
}

test('手动指定单场方向无需连接 YouTube', async () => {
  const probe = await probeVideo({ id: target.id, kind: 'video' }, '竖屏');
  assert.deepEqual(probe, { id: target.id, direction: '竖屏' });
});

test('未连接时返回离线错误，不递归关闭 WebSocket', { skip: typeof WebSocket === 'undefined' }, async () => {
  await assert.rejects(connect({ port: 1 }), { code: 'OFFLINE' });
});
