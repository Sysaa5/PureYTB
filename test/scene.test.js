'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspect } = require('../lib/scene');
const { bridgeHotkey } = require('../lib/bridge');

const base = 'http://127.0.0.1:8765';
const inputs = {
  'Browser A': { url: 'http://localhost:8765/', width: 1920, height: 1080 },
  'Browser B': { url: base + '/index.html', width: 1080, height: 1920 },
  '字幕': { url: 'http://127.0.0.1:8766/', width: 1920, height: 1080 },
  '屏幕': { url: base, width: 1920, height: 1080, is_local_file: true },
  '预览': { url: base + '/?v=AAAAAAAAAAA', width: 1920, height: 1080 },
};
const pair = ['Browser A', 'Browser B'];

function mock(scenes, currentProgramSceneName = '待机') {
  return async (type, data) => {
    if (type === 'GetSceneList') {
      return { currentProgramSceneName, scenes: Object.keys(scenes).map(sceneName => ({ sceneName })) };
    }
    if (type === 'GetSceneItemList') {
      assert.ok(Object.hasOwn(scenes, data.sceneName), '不请求不存在的场景');
      return { sceneItems: scenes[data.sceneName].map((sourceName, i) => ({
        sourceName, sceneItemId: i, inputKind: 'browser_source',
      })) };
    }
    if (type === 'GetInputSettings') return { inputKind: 'browser_source', inputSettings: inputs[data.inputName] };
    throw new Error('未预期的 OBS 请求 ' + type);
  };
}

test('按 URL 和尺寸识别其他电脑的来源，忽略同尺寸字幕、本地文件和固定视频', async () => {
  const call = mock({ 待机: [], 'Live 2': ['字幕', '屏幕', '预览', ...pair] });
  const { sceneName, sources } = await inspect(call, base, '');
  assert.equal(sceneName, 'Live 2');
  assert.equal(sources.横屏.sourceName, 'Browser A');
  assert.equal(sources.竖屏.sourceName, 'Browser B');
});

test('自定义字幕只匹配同场景内唯一的浏览器源，不能把主画面当成字幕', async t => {
  const wide = 'PUREYTB_SUBTITLE_LANDSCAPE';
  const tall = 'PUREYTB_SUBTITLE_PORTRAIT';
  for (const key of [wide, tall]) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  process.env[wide] = 'Wide CC';
  process.env[tall] = 'Tall CC';
  const call = mock({ A: [...pair, 'Wide CC', 'Tall CC'], B: [...pair, 'Wide CC', 'Wide CC'] });
  const { subtitles } = await inspect(call, base, 'A');
  assert.equal(subtitles.横屏.sourceName, 'Wide CC');
  assert.equal(subtitles.竖屏.sourceName, 'Tall CC');
  assert.deepEqual((await inspect(call, base, 'B')).subtitles, {});
  process.env[wide] = pair[0];
  process.env[tall] = pair[1];
  assert.deepEqual((await inspect(call, base, 'A')).subtitles, {});
  process.env[wide] = process.env[tall] = 'Wide CC';
  assert.deepEqual((await inspect(call, base, 'A')).subtitles, {});
});

test('多个匹配项优先当前节目，显式指定时只用指定场景', async () => {
  const call = mock({ A: pair, B: pair }, 'B');
  assert.equal((await inspect(call, base, '')).sceneName, 'B');
  assert.equal((await inspect(call, base, 'A')).sceneName, 'A');
  await assert.rejects(inspect(call, base, '不存在'), /可用场景：A、B/);
});

test('当前节目不匹配且其他场景有多组候选时不自动切换', async () => {
  await assert.rejects(inspect(mock({ A: pair, B: pair, 待机: [] }), base, ''), /A、B.*PUREYTB_SCENE/);
});

test('横竖屏分属两个场景或来源重复时给出各场景诊断', async () => {
  const call = mock({ A: [pair[0]], B: [pair[1]], C: [...pair, pair[1]] });
  await assert.rejects(inspect(call, base, ''), /「A」横屏 1 个、竖屏 0 个.*「B」横屏 0 个、竖屏 1 个.*「C」横屏 1 个、竖屏 2 个/);
});

test('旧热键只用于原来的转播场景', async () => {
  const key = 'pureytb.bilibili.stop';
  const call = async () => ({ hotkeys: [key] });
  assert.equal(await bridgeHotkey(call, 'stop', '转播'), key);
  await assert.rejects(bridgeHotkey(call, 'stop', '其他'), /重载/);
});
