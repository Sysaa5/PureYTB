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
const resizeHotkey = 'pureytb.bilibili.resize.v2';
const wide = { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 };
const tall = { baseWidth: 1080, baseHeight: 1920, outputWidth: 1080, outputHeight: 1920 };
const subtitles = ['横屏字幕', '竖屏字幕'];

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pureytb-live-'));
  const file = path.join(dir, options.active ? '.ytl-resize.json' : '.ytl-start.json');
  t.after(() => {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  const readRequest = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const calls = [];
  const resumed = [];
  const name = options.name || '转播';
  const horizontalName = options.horizontal || '横屏';
  const verticalName = options.vertical || '竖屏';
  const direction = options.direction || '横屏';
  const portrait = direction === '竖屏';
  const items = [
    { sourceName: horizontalName, sceneItemId: 23, sceneItemEnabled: portrait },
    { sourceName: verticalName, sceneItemId: 25, sceneItemEnabled: !portrait },
    { sourceName: '字幕', inputKind: 'browser_source', sceneItemId: 29, sceneItemEnabled: true },
    ...(options.subtitles || []).map((sourceName, index) => ({
      sourceName, inputKind: 'browser_source', sceneItemId: 31 + index, sceneItemEnabled: sourceName !== direction + '字幕',
    })),
  ];
  let video = options.video || (portrait ? wide : tall);
  let active = !!options.active;
  let scene = options.scene || name;
  let selected = 0;
  let changedTarget = false;
  let stopping = false;
  let connecting = false;
  const requests = type => calls.filter(c => c.type === type).map(c => c.data);
  const call = async (type, data) => {
    calls.push({ type, data });
    if (type === options.changeAt) {
      if (options.change === 'scene') scene = '其他场景';
      if (options.change === 'target') changedTarget = true;
    }
    switch (type) {
      case 'GetStreamStatus':
        if (stopping) {
          stopping = false;
          return { outputActive: true, outputBytes: 3000 };
        }
        if (connecting) {
          connecting = false;
          return { outputActive: true, outputBytes: 0 };
        }
        return { outputActive: active, outputBytes: active ? 3000 : 0 };
      case 'GetRecordStatus':
      case 'GetReplayBufferStatus':
      case 'GetVirtualCamStatus':
        if (options.unavailable && type !== 'GetRecordStatus') throw Object.assign(new Error(), { code: 604 });
        return { outputActive: type === options.busy };
      case 'GetHotkeyList':
        return { hotkeys: options.hotkeys || [hotkey, resizeHotkey] };
      case 'GetSceneList': return { scenes: [{ sceneName: name }], currentProgramSceneName: scene };
      case 'GetSceneItemList':
        assert.equal(data.sceneName, name);
        return { sceneItems: items.map(item => ({ ...item })) };
      case 'GetCurrentProgramScene': return { currentProgramSceneName: scene };
      case 'SetCurrentProgramScene': scene = data.sceneName; return {};
      case 'GetVideoSettings': return video;
      case 'SetVideoSettings':
        assert.equal(active || stopping, false);
        if (options.failResize && requests(type).length === 1) {
          if (options.failResize === 'after') video = data;
          throw new Error('模拟修改分辨率失败');
        }
        video = data;
        return {};
      case 'GetInputSettings': {
        if (data.inputName.endsWith('字幕')) return {
          inputKind: 'browser_source', inputSettings: { width: 1000, height: 300, url: 'http://127.0.0.1:7355/' },
        };
        const horizontal = data.inputName === horizontalName;
        return {
          inputKind: 'browser_source',
          inputSettings: { width: horizontal ? 1920 : 1080, height: horizontal ? 1080 : 1920,
            url: options.url || base + '/' },
        };
      }
      case 'SetSceneItemTransform': return {};
      case 'SetSceneItemEnabled':
        if (options.failSubtitle && data.sceneItemId === 31) throw new Error('模拟字幕切换失败');
        items.find(item => item.sceneItemId === data.sceneItemId).sceneItemEnabled = data.sceneItemEnabled;
        return {};
      case 'GetSceneItemEnabled':
        return { sceneItemEnabled: !options.hidden && items.find(item => item.sceneItemId === data.sceneItemId).sceneItemEnabled };
      case 'TriggerHotkeyByName': {
        const request = readRequest();
        assert.equal(request.sceneName, name);
        assert.ok(request.id && request.expires > Date.now() / 1000);
        assert.equal(selected, 1);
        assert.ok(requests('playback').length);
        if (data.hotkeyName === resizeHotkey) {
          assert.equal(active, true);
          if (options.stale) request.id = 'other';
          fs.writeFileSync(file, JSON.stringify({ ...request, result: options.result || 'ready' }));
          return {};
        }
        assert.equal(data.hotkeyName, hotkey);
        assert.equal(active, false);
        active = true;
        return {};
      }
      case 'StopStream':
        assert.equal(active, true);
        assert.equal(readRequest().result, 'ready');
        if (options.disconnect) throw new Error('模拟 WebSocket 断线');
        active = false;
        stopping = !!options.delayed;
        return {};
      case 'StartStream':
        assert.equal(active || stopping, false);
        assert.equal(readRequest().result, 'ready');
        resumed.push(video);
        active = true;
        connecting = !!options.delayed;
        return {};
      default: throw new Error('意外的 OBS 请求 ' + type);
    }
  };
  return {
    request: {
      call, base, active, mode: 'live', say() {}, direction, file,
      select() { selected++; return target; },
      api(route) {
        calls.push({ type: 'playback', data: route });
        assert.equal(route, '/api/playback?size=' + (portrait ? '1080x1920' : '1920x1080'));
        if (changedTarget) return { json: { ...target, updatedAt: 'later', playing: true } };
        return { json: { ...target, playing: true, ...options.report } };
      },
    },
    items, calls, resumed, requests, changed: () => selected,
  };
}

test('首次开播适配输出、切到转播、确认播放后只调用一次 B 站脚本', async t => {
  const f = fixture(t, { scene: '转场' });
  await run(f.request);
  assert.deepEqual(f.requests('SetVideoSettings'), [wide]);
  assert.deepEqual(f.requests('SetCurrentProgramScene'), [{ sceneName: '转播' }]);
  assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true]);
  assert.deepEqual(f.requests('TriggerHotkeyByName'), [{ hotkeyName: hotkey }]);
  assert.equal(fs.existsSync(f.request.file), false);
});

test('另一台电脑的自定义场景及源名贯穿开播流程', async t => {
  const f = fixture(t, { name: 'Scene 2', scene: '准备中', horizontal: 'Browser 1', vertical: 'Browser 2' });
  await run(f.request);
  for (const action of ['SetCurrentProgramScene', 'SetSceneItemTransform', 'SetSceneItemEnabled', 'GetSceneItemEnabled']) {
    assert.ok(f.requests(action).length > 0);
    assert.ok(f.requests(action).every(r => r.sceneName === 'Scene 2'));
  }
  assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true]);
  assert.equal(f.requests('TriggerHotkeyByName').length, 1);
});

function assertUninterrupted(f) {
  for (const type of ['StopStream', 'SetVideoSettings', 'StartStream']) {
    assert.equal(f.requests(type).length, 0, type);
  }
}

function assertResumed(f, settings, delayed = false) {
  assert.deepEqual(f.requests('TriggerHotkeyByName'), [{ hotkeyName: resizeHotkey }]);
  assert.equal(f.requests('StopStream').length, 1);
  assert.deepEqual(f.resumed, [settings]);
  const events = f.calls.map(c => c.type);
  const stop = events.indexOf('StopStream');
  const resize = events.indexOf('SetVideoSettings');
  const start = events.indexOf('StartStream');
  const polls = delayed ? 2 : 1;
  assert.ok(events.indexOf('TriggerHotkeyByName') < stop && stop < resize && resize < start);
  assert.ok(events.slice(stop + 1, resize).filter(e => e === 'GetStreamStatus').length >= polls);
  assert.ok(events.slice(resize + 1, start).includes('SetSceneItemTransform'));
  assert.ok(events.slice(start + 1).filter(e => e === 'GetStreamStatus').length >= polls);
  const transform = f.requests('SetSceneItemTransform').at(-1).sceneItemTransform;
  assert.equal(transform.boundsType, 'OBS_BOUNDS_SCALE_INNER');
  assert.equal(transform.boundsWidth, settings.baseWidth);
  assert.equal(transform.boundsHeight, settings.baseHeight);
  assert.equal(fs.existsSync(f.request.file), false);
}

for (const [mode, direction, settings] of [['switch', '横屏', wide], ['live', '竖屏', tall]]) {
  test('直播换到' + direction + '时只暂停 B 站联动，按源尺寸重新推流 ' + mode, async t => {
    const delayed = mode === 'switch';
    const f = fixture(t, { active: true, direction, delayed, name: 'Scene 2', hotkeys: [resizeHotkey], subtitles });
    await run({ ...f.request, mode });
    assert.deepEqual(f.requests('SetVideoSettings'), [settings]);
    assertResumed(f, settings, delayed);
    const visible = [direction === '横屏', direction === '竖屏'];
    assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [...visible, true, ...visible]);
    assert.ok(f.requests('SetSceneItemTransform').every(r => r.sceneItemId === (direction === '横屏' ? 23 : 25)));
  });

  test('直播输出尺寸已匹配时无需脚本，也不停推 ' + mode, async t => {
    const video = mode === 'switch' ? { ...settings, baseWidth: 2560, baseHeight: 1440 } : settings;
    const f = fixture(t, { active: true, direction, video, hotkeys: [], busy: 'GetRecordStatus' });
    await run({ ...f.request, mode });
    assertUninterrupted(f);
    assert.equal(f.changed(), 1);
    assert.equal(f.requests('TriggerHotkeyByName').length, 0);
    const transform = f.requests('SetSceneItemTransform').at(-1).sceneItemTransform;
    assert.equal(transform.boundsWidth, video.baseWidth);
    assert.equal(transform.boundsHeight, video.baseHeight);
    assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [direction === '横屏', direction === '竖屏', true]);
  });
}

test('同方向换源只纠正错位的横竖屏字幕，不改旧字幕或停推', async t => {
  const f = fixture(t, { active: true, video: wide, subtitles });
  f.items[0].sceneItemEnabled = true;
  f.items[1].sceneItemEnabled = false;
  await run({ ...f.request, mode: 'switch' });
  assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true, true, false]);
  assert.deepEqual(f.requests('SetSceneItemEnabled').map(r => r.sceneItemId).sort(), [31, 32]);
  assertUninterrupted(f);
});

test('字幕切换报错时仍完成主画面换源', async t => {
  const f = fixture(t, { active: true, video: wide, subtitles, failSubtitle: true });
  await run({ ...f.request, mode: 'switch' });
  assert.ok(f.requests('SetSceneItemEnabled').some(r => r.sceneItemId === 31));
  assert.deepEqual(f.items.slice(0, 3).map(i => i.sceneItemEnabled), [true, false, true]);
  assert.ok(f.requests('playback').length);
  assertUninterrupted(f);
});

test('横屏画布已匹配但输出仍为 720p 时改为 1080p 重新推流', async t => {
  const f = fixture(t, { active: true, unavailable: true, video: { ...wide, outputWidth: 1280, outputHeight: 720 } });
  await run(f.request);
  assert.deepEqual(f.requests('SetVideoSettings'), [wide]);
  assertResumed(f, wide);
});

test('停推请求发出后断线，保留临时保护直至脚本超时恢复', async t => {
  const f = fixture(t, { active: true, disconnect: true });
  await assert.rejects(run(f.request), /未确认 OBS 停推/);
  assert.equal(f.requests('StartStream').length, 0);
  const receipt = JSON.parse(fs.readFileSync(f.request.file, 'utf8'));
  assert.equal(receipt.result, 'ready');
  assert.ok(receipt.expires > Date.now() / 1000);
});

for (const [name, options, reason] of [
  ['新源播放失败', { report: { error: 150 } }, /150/],
  ['B 站脚本拒绝暂停联动', { result: 'unavailable' }, /未确认.*联动/],
  ['收到其他请求的回执', { stale: true }, /未确认.*联动|回执.*不符/],
]) {
  test(name + '时不打断推流', async t => {
    const f = fixture(t, { active: true, ...options });
    await assert.rejects(run(f.request), reason);
    assertUninterrupted(f);
    assert.equal(f.requests('TriggerHotkeyByName').length, options.report ? 0 : 1);
    assert.equal(fs.existsSync(f.request.file), !!options.stale);
  });
}

for (const [change, reason] of [['scene', /场景/], ['target', /目标/]]) {
  for (const changeAt of ['TriggerHotkeyByName', 'StopStream']) {
    const when = changeAt === 'StopStream' ? '停推' : '等待脚本回执';
    test(when + '期间' + (change === 'scene' ? '场景' : '播放目标') + '变化时取消后续推流', async t => {
      const f = fixture(t, { active: true, changeAt, change });
      await assert.rejects(run(f.request), reason);
      assert.equal(f.requests('StopStream').length, changeAt === 'StopStream' ? 1 : 0);
      assert.equal(f.requests('SetVideoSettings').length, 0);
      assert.equal(f.requests('StartStream').length, 0);
      assert.equal(f.requests('SetCurrentProgramScene').length, 0);
      assert.equal(fs.existsSync(f.request.file), false);
    });
  }
}

for (const failResize of ['before', 'after']) {
  test('分辨率生效' + (failResize === 'before' ? '前' : '后') + '请求报错时按原尺寸恢复推流并报错', async t => {
    const f = fixture(t, { active: true, failResize });
    await assert.rejects(run(f.request), /原分辨率恢复推流/);
    assert.deepEqual(f.requests('SetVideoSettings')[0], wide);
    assertResumed(f, tall);
  });
}

for (const subtitle of subtitles) {
  test('横屏预览仅有' + subtitle + '时同步其显隐，无需开播脚本', async t => {
    const f = fixture(t, { hotkeys: [], subtitles: [subtitle] });
    await run({ ...f.request, mode: 'preview' });
    assert.deepEqual(f.items.map(i => i.sceneItemEnabled), [true, false, true, subtitle === '横屏字幕']);
    assert.deepEqual(f.requests('SetSceneItemEnabled').map(r => r.sceneItemId).sort(), [23, 25, 31]);
    assert.equal(f.requests('TriggerHotkeyByName').length, 0);
    assert.equal(f.changed(), 1);
  });
}

for (const [name, options, request, reason] of [
  ['直播中误用预览', { active: true }, { mode: 'preview' }, /取消预览/],
  ['正在播其他场景', { active: true, scene: '随便直播' }, {}, /其他场景/],
  ['识别过程中停推', {}, { active: true }, /推流已停止/],
  ['缺少热键', { hotkeys: [] }, {}, /未找到/],
  ['自定义场景仍加载旧脚本', { name: '我的场景', hotkeys: ['pureytb.bilibili.start'] }, {}, /重载/],
  ['源地址不一致', { url: 'http://127.0.0.1:8766/' }, {}, /浏览器源/],
  ['缺少新版切换分辨率热键', { active: true, hotkeys: [hotkey, 'pureytb.bilibili.resize'] }, {}, /未找到.*切换分辨率/],
  ['正在录制', { active: true, busy: 'GetRecordStatus' }, {}, /录制/],
  ['已开启回放缓存', { active: true, busy: 'GetReplayBufferStatus' }, {}, /回放/],
  ['已开启虚拟摄像机', { active: true, busy: 'GetVirtualCamStatus' }, {}, /虚拟摄像/],
]) {
  test(name + '时保留旧目标', async t => {
    const f = fixture(t, options);
    await assert.rejects(run({ ...f.request, ...request }), reason);
    assert.equal(f.changed(), 0);
    assert.equal(f.requests('TriggerHotkeyByName').length, 0);
    assertUninterrupted(f);
  });
}

for (const [name, options, reason] of [
  ['播放器禁止嵌入', { report: { error: 150 } }, /150/],
  ['另一个命令已换台', { report: { updatedAt: 'later' } }, /目标已改变/],
  ['源被手动隐藏', { hidden: true }, /隐藏/],
]) {
  test(name + '时取消开播', async t => {
    const f = fixture(t, options);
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

test('后台查询只读取本场状态，不要求尺寸，不把受限结果或其他视频当作结束', async t => {
  withProxy(t, 'system');
  const info = { id: video.id, live_status: 'post_live' };
  const query = (data, stderr) => probeVideo(video, null, {
    statusOnly: true, cookiesFromBrowser: '',
    async execute(exe, args) {
      assert.equal(args.at(-1), video.watchUrl);
      assert.ok(!args.includes('--ignore-no-formats-error'));
      assert.equal(args[args.indexOf('--print') + 1], '%(.{id,live_status})j');
      return { stdout: JSON.stringify(data), stderr };
    },
  });
  assert.deepEqual(await query(info), info);
  await assert.rejects(query(info, 'WARNING: Sign in to confirm you’re not a bot'), /受限/);
  await assert.rejects(query(info, 'WARNING: HTTP Error 429'), /受限/);
  await assert.rejects(query({ ...info, id: 'BBBBBBBBBBB' }), /未找到/);
});

test('后台状态查询超时立即返回失败，不把重试当成连续确认', async t => {
  withProxy(t, 'system');
  let calls = 0;
  await assert.rejects(probeVideo(video, null, {
    statusOnly: true, cookiesFromBrowser: '',
    async execute() { calls++; throw Object.assign(new Error(), { killed: true }); },
  }), /超时/);
  assert.equal(calls, 1);
});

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
