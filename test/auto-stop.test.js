'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { armAutoStop, createMonitor } = require('../lib/auto-stop');
const { createEndCheck } = require('../lib/end-check');
const { stop } = require('../lib/stop');
const { readRequest } = require('../lib/bridge');

const port = 18765;
const base = 'http://127.0.0.1:' + port;
const sceneName = 'YouTube 自定义场景';
const id = 'AAAAAAAAAAA';
const cast = { platform: 'twitcasting', id: '12345678901', uploaderId: 'g:12345678901234567890' };

// 保留真实的请求文件、结束判断和停推流程，只模拟时钟、直播平台、OBS 和脚本回执。
function fixture(t, target = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pureytb-auto-'));
  const file = path.join(dir, 'watch.json');
  const stopFile = path.join(dir, 'stop.json');
  const f = {
    file, state: { id, updatedAt: 'first', ...target }, active: true, scene: sceneName, visible: true,
    events: [], polls: 0, time: 0, answer: 'is_live', checks: [],
  };
  const now = () => f.time;
  async function call(type, data) {
    switch (type) {
      case 'GetStreamStatus':
        f.onStatus?.();
        return { outputActive: f.active, outputReconnecting: !!f.reconnecting };
      case 'GetCurrentProgramScene': return { currentProgramSceneName: f.scene };
      case 'GetSceneList': return { scenes: [{ sceneName }], currentProgramSceneName: f.scene };
      case 'GetSceneItemList': return { sceneItems: [
        { sourceName: 'wide', sceneItemEnabled: !f.visible },
        { sourceName: 'tall', sceneItemEnabled: f.visible },
      ] };
      case 'GetInputSettings': {
        const wide = data.inputName === 'wide';
        return { inputKind: 'browser_source', inputSettings: {
          width: wide ? 1920 : 1080, height: wide ? 1080 : 1920, url: base,
        } };
      }
      case 'GetHotkeyList': return { hotkeys: ['pureytb.bilibili.stop.v2'] };
      case 'StopStream':
        f.events.push('stop');
        f.stopping = f.monitor.stopping;
        f.active = false;
        f.disconnect(); // 本次自动停推产生的 OBS 事件不应撤销后续关播。
        return {};
      case 'TriggerHotkeyByName':
        f.events.push('room');
        f.onRoom?.();
        fs.writeFileSync(stopFile, JSON.stringify({ ...readRequest(stopFile), result: 'stopped' }));
        return {};
      default: throw new Error('意外的 OBS 请求 ' + type);
    }
  }
  f.monitor = createMonitor({
    file, port, now, getState: () => f.state, clear() { f.events.push('clear'); }, log() {},
    async open({ onStreamEnd }) {
      f.events.push('open');
      f.disconnect = onStreamEnd;
      await f.opening;
      return { call, close() { f.events.push('close'); } };
    },
    makeCheck(options) {
      f.checks.push(options);
      async function reply() {
        const value = await f.answer;
        if (value instanceof Error) throw value;
        return value;
      }
      const check = createEndCheck({
        ...options, now, getLiveStatus: reply,
        async probe(target) { return { id: target.id, live_status: await reply() }; },
      });
      return { poll() { f.polls++; return check.poll(); } };
    },
    end(options) {
      f.expectedScene = options.expectedScene;
      return stop({ ...options, file: stopFile });
    },
  });
  f.write = overrides => fs.writeFileSync(file, JSON.stringify({
    id: 'request', serverId: f.monitor.serverId, expires: Date.now() / 1000 + 90, sceneName,
    platform: f.state.platform, uploaderId: f.state.uploaderId,
    videoId: f.state.id, updatedAt: f.state.updatedAt, direction: '竖屏', liveStatus: 'is_live', ...overrides,
  }));
  f.tick = (ms = 0) => { f.time += ms; return f.monitor.tick(); };
  f.start = async overrides => {
    f.write(overrides);
    await f.tick();
    fs.unlinkSync(file);
    assert.equal(f.monitor.status.enabled, true);
  };
  f.arm = () => armAutoStop({
    file, port, serverId: f.monitor.serverId, sceneName, state: f.state, cookiesFromBrowser: 'firefox',
    probe: { direction: '竖屏', live_status: 'is_live' },
    async health() { await f.tick(); return { autoStop: f.monitor.status }; },
  });
  t.after(() => {
    f.monitor.cancel();
    fs.rmSync(file, { force: true });
    fs.rmSync(stopFile, { force: true });
    fs.rmdirSync(dir);
  });
  return f;
}

test('本机授权完成后删除请求文件；风控中断连续确认，恢复后两次结束才停推、关播、清空', async t => {
  const f = fixture(t);
  assert.equal((await f.arm()).status, 'live');
  assert.equal(fs.existsSync(f.file), false);
  assert.deepEqual(f.checks, [{ platform: 'youtube', id, liveStatus: 'is_live', cookiesFromBrowser: 'firefox' }]);
  f.answer = 'post_live';
  await f.tick(59_999);
  assert.equal(f.polls, 0);
  await f.tick(1);
  assert.equal(f.monitor.status.status, 'confirming');
  f.answer = new Error('Sign in to confirm you’re not a bot');
  await f.tick(32_000);
  assert.equal(f.monitor.status.status, 'unknown');
  f.answer = 'was_live';
  await f.tick(60_000);
  await f.tick(31_999);
  assert.equal(f.monitor.status.status, 'confirming');
  assert.deepEqual(f.events, ['open']);
  await f.tick(1);
  await f.tick(90_000);
  assert.equal(f.stopping, true);
  assert.equal(f.monitor.stopping, false);
  assert.equal(f.expectedScene, sceneName);
  assert.equal(f.monitor.status.status, 'stopped');
  assert.deepEqual(f.events, ['open', 'stop', 'room', 'clear', 'close']);
});

test('OBS 未推流时授权失败，删除临时文件并关闭连接', async t => {
  const f = fixture(t);
  f.active = false;
  await assert.rejects(f.arm(), /未能启用自动下播/);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.monitor.status.status, 'failed');
  assert.deepEqual(f.events, ['open', 'close']);
});

test('过期、其他服务进程、旧目标、错误方向和未写完的请求不启用监测', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, '{');
  await f.tick();
  for (const patch of [
    { expires: Date.now() / 1000 - 1 }, { serverId: 'other' }, { videoId: 'BBBBBBBBBBB' },
    { updatedAt: 'previous' }, { direction: 'other' },
  ]) {
    f.write(patch);
    await f.tick();
  }
  assert.deepEqual(f.events, []);
  assert.equal(f.monitor.status.enabled, false);
});

for (const [name, abandon] of [
  ['命令撤回请求', f => fs.unlinkSync(f.file)],
  ['手动停推', f => f.disconnect()],
  ['旧请求过期', (f, t) => {
    const expired = Date.now() + 91_000;
    t.mock.method(Date, 'now', () => expired);
  }],
]) {
  test('正在连接时不重复打开 OBS，' + name + '后关闭迟到的连接', async t => {
    const f = fixture(t);
    const pending = Promise.withResolvers();
    f.opening = pending.promise;
    f.write();
    const connecting = f.tick();
    await f.tick();
    assert.equal(f.monitor.status.status, 'connecting');
    abandon(f, t);
    pending.resolve();
    await connecting;
    assert.equal(f.monitor.status.enabled, false);
    assert.deepEqual(f.events, ['open', 'close']);
  });
}

test('手动取消后，不会重复接受命令行残留的同一份授权', async t => {
  const f = fixture(t);
  f.write();
  await f.tick();
  f.monitor.cancel();
  await f.tick();
  assert.equal(f.monitor.status.enabled, false);
  assert.deepEqual(f.events, ['open', 'close']);
});

test('指定方向时立即查询，发现回放后撤销监测并保持推流', async t => {
  const f = fixture(t);
  await f.start({ liveStatus: undefined });
  assert.equal(f.monitor.status.status, 'waiting');
  f.answer = 'was_live';
  await f.tick();
  assert.equal(f.monitor.status.status, 'ignored');
  assert.deepEqual(f.events, ['open', 'close']);
});

for (const [name, change] of [
  ['换视频', f => { f.state.id = 'BBBBBBBBBBB'; }],
  ['重选同一视频', f => { f.state.updatedAt = 'second'; }],
  ['手动取消', f => f.monitor.cancel()],
  ['手动停推或断开 OBS 连接', f => f.disconnect()],
]) {
  test('等待复查时不重入，' + name + '后迟到的结束信号不影响新场次', async t => {
    const f = fixture(t);
    await f.start();
    f.answer = 'post_live';
    await f.tick(60_000);
    const pending = Promise.withResolvers();
    f.answer = pending.promise;
    const checking = f.tick(32_000);
    await f.tick(60_000);
    assert.equal(f.polls, 2);
    change(f);
    await f.tick();
    assert.equal(f.monitor.status.enabled, false);
    await f.start({ id: 'second-request' });
    pending.resolve('was_live');
    await checking;
    assert.equal(f.monitor.status.status, 'live');
    assert.deepEqual(f.events, ['open', 'close', 'open']);
  });
}

for (const [name, change] of [
  ['切到其他场景', f => { f.scene = '其他场景'; }],
  ['隐藏当前源', f => { f.visible = false; }],
  ['OBS 已停推', f => { f.active = false; }],
  ['OBS 正在重连', f => { f.reconnecting = true; }],
  ['复核推流状态时换源', f => { f.onStatus = () => { f.state.updatedAt = 'second'; }; }],
]) {
  test('确认结束后，' + name + '会取消停推并保留播放目标', async t => {
    const f = fixture(t);
    await f.start();
    f.answer = 'was_live';
    await f.tick(60_000);
    change(f);
    await f.tick(32_000);
    assert.equal(f.monitor.status.status, 'failed');
    assert.deepEqual(f.events, ['open', 'close']);
  });
}

test('等待关播回执期间目标发生变化时，保留新目标', async t => {
  const f = fixture(t);
  await f.start();
  f.answer = 'post_live';
  await f.tick(60_000);
  f.onRoom = () => { f.state.id = 'BBBBBBBBBBB'; };
  await f.tick(32_000);
  assert.equal(f.monitor.status.status, 'failed');
  assert.deepEqual(f.events, ['open', 'stop', 'room', 'close']);
});

test('TwitCasting 授权绑定主播和场次，每 30 秒检查，异常后重新确认才关播', async t => {
  const f = fixture(t, cast);
  assert.equal((await f.arm()).status, 'live');
  assert.deepEqual(f.checks, [{ ...cast, liveStatus: 'is_live' }]);
  f.answer = { id: cast.id, live: false };
  await f.tick(29_999);
  assert.equal(f.polls, 0);
  await f.tick(1);
  assert.equal(f.monitor.status.status, 'confirming');
  f.answer = new Error('网络异常');
  await f.tick(30_000);
  assert.equal(f.monitor.status.status, 'unknown');
  f.answer = { id: cast.id, live: false };
  await f.tick(30_000);
  await f.tick(29_999);
  assert.equal(f.polls, 3);
  assert.equal(f.monitor.status.status, 'confirming');
  assert.deepEqual(f.events, ['open']);
  await f.tick(1);
  assert.equal(f.monitor.status.status, 'stopped');
  assert.deepEqual(f.events, ['open', 'stop', 'room', 'clear', 'close']);
});

test('TwitCasting 同主播另开一场时立即撤销旧授权，不停推也不接受迟到的离线信号', async t => {
  const f = fixture(t, cast);
  await f.start();
  f.answer = { id: cast.id, live: false };
  await f.tick(30_000);
  f.answer = { id: '12345678902', live: true };
  await f.tick(30_000);
  assert.equal(f.monitor.status.status, 'changed');
  assert.equal(f.monitor.status.enabled, false);
  f.answer = { id: cast.id, live: false };
  await f.tick(60_000);
  assert.equal(f.polls, 2);
  assert.deepEqual(f.events, ['open', 'close']);
});

test('场次 ID 和时间相同时，其他平台、其他主播及旧版 YouTube 授权均不能监测 TwitCasting', async t => {
  const f = fixture(t, cast);
  for (const patch of [{ platform: 'youtube' }, { platform: undefined }, { uploaderId: 'c:other' }, { uploaderId: undefined }]) {
    f.write(patch);
    await f.tick();
    assert.equal(f.monitor.status.enabled, false);
  }
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.checks, []);
});

for (const patch of [{ platform: 'youtube' }, { uploaderId: 'c:other' }]) {
  test('TwitCasting 复核期间更换' + (patch.platform ? '平台' : '主播') + '时保护新目标', async t => {
    const f = fixture(t, cast);
    await f.start();
    f.answer = { id: cast.id, live: false };
    await f.tick(30_000);
    const pending = Promise.withResolvers();
    f.answer = pending.promise;
    const checking = f.tick(30_000);
    Object.assign(f.state, patch);
    pending.resolve({ id: cast.id, live: false });
    await checking;
    await f.tick();
    assert.equal(f.monitor.status.enabled, false);
    assert.deepEqual(f.events, ['open', 'close']);
  });
}
