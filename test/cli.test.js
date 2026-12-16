'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');

// 在隔离目录中运行实际的命令行和 HTTP 服务。测试进程没有 OBS 配置，也不运行 yt-dlp。
function simulate() {
  const fs = require('node:fs');
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const now = () => read('clock.json').time;
  const base = 'http://127.0.0.1:' + process.env.PUREYTB_PORT;
  const live = require('./lib/live');
  live.probeVideo = async ({ id }, _, { statusOnly }) => {
    const status = statusOnly ? read('clock.json').status : 'is_live';
    if (status === 'blocked') throw new Error('Sign in to confirm');
    return { id, direction: id.startsWith('A') ? '横屏' : '竖屏', live_status: status };
  };
  const sceneName = 'Studio';
  const key = action => 'pureytb.bilibili.' + action + '.v2';
  require('./lib/obs').open = async () => ({
    close() {},
    async call(type, data) {
      const obs = read('obs.json');
      const save = action => {
        obs.actions.push(action);
        fs.writeFileSync('obs.json', JSON.stringify(obs));
        return {};
      };
      switch (type) {
        case 'GetStreamStatus': return { outputActive: obs.active, outputBytes: obs.active ? 1024 : 0 };
        case 'GetSceneList': return { scenes: [{ sceneName }], currentProgramSceneName: sceneName };
        case 'GetCurrentProgramScene': return { currentProgramSceneName: sceneName };
        case 'GetSceneItemList': return { sceneItems: ['wide', 'tall'].map((sourceName, sceneItemId) =>
          ({ sourceName, sceneItemId, sceneItemEnabled: obs.visible[sceneItemId] })) };
        case 'GetInputSettings': {
          const wide = data.inputName === 'wide';
          return { inputKind: 'browser_source', inputSettings: {
            url: base, width: wide ? 1920 : 1080, height: wide ? 1080 : 1920,
          } };
        }
        case 'GetHotkeyList': return { hotkeys: ['start', 'resize', 'stop'].map(key) };
        case 'GetRecordStatus':
        case 'GetVirtualCamStatus':
        case 'GetReplayBufferStatus': return { outputActive: false };
        case 'GetVideoSettings': return obs.video;
        case 'SetVideoSettings': obs.video = data; return save('resize');
        case 'SetSceneItemTransform': return {};
        case 'SetSceneItemEnabled': obs.visible[data.sceneItemId] = data.sceneItemEnabled; return save('visible');
        case 'GetSceneItemEnabled': return { sceneItemEnabled: obs.visible[data.sceneItemId] };
        case 'TriggerHotkeyByName': {
          const action = data.hotkeyName.split('.')[2];
          if (action === 'start') obs.active = true;
          else {
            const file = '.ytl-' + action + '.json';
            fs.writeFileSync(file, JSON.stringify({ ...read(file), result: action === 'resize' ? 'ready' : 'stopped' }));
          }
          return save('hotkey-' + action);
        }
        case 'StopStream':
        case 'StartStream': obs.active = type === 'StartStream'; return save(type);
        default: throw new Error(type);
      }
    },
  });
  for (const [name, key] of [['end-check', 'createEndCheck'], ['auto-stop', 'createMonitor']]) {
    const mod = require('./lib/' + name);
    const create = mod[key];
    mod[key] = args => create({ ...args, now });
  }
}

test('命令行开播、重推、继承和取消自动下播，风控后重新确认并清空', { timeout: 30000 }, async t => {
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = String(listener.address().port);
  await new Promise(resolve => listener.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pureytb-cli-'));
  const env = { ...process.env, APPDATA: cwd, PUREYTB_PORT: port, PUREYTB_SCENE: '' };
  const local = file => path.join(cwd, file);
  const write = (file, data) => fs.writeFileSync(local(file), JSON.stringify(data));
  const obs = () => JSON.parse(fs.readFileSync(local('obs.json'), 'utf8'));
  for (const name of ['lib', 'server.js', 'ctrl.js']) {
    fs.cpSync(path.join(__dirname, '..', name), local(name), { recursive: true });
  }
  fs.writeFileSync(local('simulate.js'), '(' + simulate.toString() + ')()');
  write('obs.json', { actions: [], active: false, video: {}, visible: [true, false] });
  write('clock.json', { time: 0, status: 'is_live' });
  const opts = { cwd, env, windowsHide: true };
  const server = spawn(process.execPath, ['-r', './simulate.js', 'server.js'], opts);
  let heartbeat;
  t.after(async () => {
    clearInterval(heartbeat);
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const get = async route => (await fetch(base + '/api/' + route)).json();
  const cli = async (...args) => (await promisify(execFile)(process.execPath,
    ['-r', './simulate.js', 'ctrl.js', ...args], { ...opts, timeout: 8000 })).stdout;
  async function waitStatus(status) {
    for (let i = 0; i < 60; i++) {
      if ((await get('health')).autoStop.status === status) return;
      await sleep(80);
    }
    assert.fail('未收到状态 ' + status);
  }
  await once(server.stdout, 'data');
  heartbeat = setInterval(async () => {
    try {
      const state = await get('state');
      if (!state.id) return;
      const size = state.id.startsWith('A') ? '1920x1080' : '1080x1920';
      await fetch(base + '/api/playback', {
        method: 'POST', headers: { origin: base }, body: JSON.stringify({ ...state, playing: true, size }),
      });
    } catch { /* 子进程结束 */ }
  }, 150);

  await assert.rejects(cli('live', 'AAAAAAAAAAA', '--preview', '--auto-stop'), /不能用于预览/);
  assert.match(await cli('live', 'AAAAAAAAAAA', '--auto-stop'), /自动下播.*已启用/);
  write('clock.json', { time: 60000, status: 'post_live' });
  await waitStatus('confirming');
  assert.match(await cli('BBBBBBBBBBB'), /恢复推流.*1080×1920/);
  assert.equal((await get('health')).autoStop.enabled, true);
  assert.equal(obs().video.outputWidth, 1080);
  await cli('CCCCCCCCCCC', '--no-auto-stop');
  assert.equal((await get('health')).autoStop.enabled, false);
  await cli('DDDDDDDDDDD', '--auto-stop');
  write('clock.json', { time: 120000, status: 'blocked' });
  await waitStatus('unknown');
  assert.match(await cli('status'), /保持推流/);
  write('clock.json', { time: 180000, status: 'was_live' });
  await waitStatus('confirming');
  assert.equal(obs().active, true);
  write('clock.json', { time: 212000, status: 'was_live' });
  await waitStatus('stopped');
  assert.equal((await get('state')).kind, 'none');
  assert.equal(obs().active, false);
  assert.deepEqual(obs().actions.filter(a => a !== 'visible'), [
    'resize', 'hotkey-start', 'hotkey-resize', 'StopStream', 'resize', 'StartStream', 'StopStream', 'hotkey-stop',
  ]);
});
