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

// 在隔离目录运行命令行和本地 HTTP 服务，模拟 OBS、外部平台和媒体探测。
function simulate() {
  const fs = require('node:fs');
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const now = () => read('clock.json').time;
  const base = 'http://127.0.0.1:' + process.env.PUREYTB_PORT;
  const tc = require('./lib/twitcasting');
  tc.getLiveSource = tc.getLiveStatus = async uploaderId => {
    if (uploaderId !== 'c:example') throw new Error('模拟主播不匹配');
    const { tcId: id = '12345678901', tcLive = true } = read('clock.json');
    return { id, live: tcLive,
      streams: { high: 'https://media.twitcasting.tv/streams/' + id + '/live.m3u8' } };
  };
  tc.transport = async url => new Response(url.endsWith('.m3u8')
    ? '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\npart.m4s\n'
    : new URL(url).pathname.split('/').at(-1));
  const hls = require('./lib/tc-hls');
  const createHls = hls.createHls;
  hls.createHls = args => createHls({ ...args, async probe(data) {
    if (data.toString() !== 'init.mp4') throw new Error('未读取初始化片段');
    return [{ codec_type: 'video', width: 1280, height: read('clock.json').portrait ? 1920 : 720 }];
  } });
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

async function fixture(t, autoPlay = true) {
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
  for (const name of ['lib', 'vendor', 'server.js', 'ctrl.js']) {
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
  async function waitFor(route, matches) {
    for (let i = 0; i < 60; i++) {
      const data = await get(route);
      if (matches(data)) return data;
      await sleep(80);
    }
    assert.fail('未收到预期状态 ' + route);
  }
  const waitStatus = status => waitFor('health', data => data.autoStop.status === status);
  async function report({ platform, id, updatedAt }, extra) {
    const size = platform === 'twitcasting' || id.startsWith('A') ? '1920x1080' : '1080x1920';
    return (await fetch(base + '/api/playback?size=' + size, {
      method: 'POST', headers: { origin: base },
      body: JSON.stringify({ platform, id, updatedAt, playing: true, size, ...extra }),
    })).json();
  }
  await once(server.stdout, 'data');
  heartbeat = setInterval(async () => {
    if (!autoPlay) return;
    try {
      const state = await get('state');
      if (state.id) await report(state);
    } catch { /* 子进程结束 */ }
  }, 150);
  return { base, cli, get, obs, write, waitFor, waitStatus, report, play() { autoPlay = true; } };
}

test('命令行开播、重推、继承和取消自动下播，风控后重新确认并清空', { timeout: 30000 }, async t => {
  const { cli, get, obs, write, waitStatus } = await fixture(t);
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

test('TwitCasting 和 YouTube 换源按尺寸重推，旧回执、场次和会话均不串用', { timeout: 30000 }, async t => {
  const { base, cli, get, obs, write, waitFor, waitStatus, report, play } = await fixture(t, false);
  const room = 'https://twitcasting.tv/c:example';
  const movie = room + '/movie/12345678901';
  const playlist = state => base + '/api/twitcasting/playlist.m3u8?session=' + state.streamSession;
  const ready = waitFor('state', state => state.id === '12345678901').then(async state => {
    assert.equal(state.platform, 'twitcasting');
    assert.equal(state.follow, true);
    assert.equal(state.uploaderId, 'c:example');
    for (const stale of [{ platform: 'youtube' }, { platform: undefined }, { updatedAt: 'old' }]) {
      assert.equal((await report(state, stale)).playing, undefined);
    }
    assert.equal(obs().active, false);
    play();
    return state;
  });
  const [first, output] = await Promise.all([ready, cli('live', room, '--auto-stop')]);
  assert.match(output, /自动下播.*已启用/);
  const script = await fetch(base + '/vendor/hls.min.js');
  assert.match(script.headers.get('content-type'), /javascript/);
  assert.ok((await script.text()).length > 0);
  const manifest = await (await fetch(playlist(first))).text();
  assert.match(manifest, /^#EXTM3U/);
  assert.doesNotMatch(manifest, /twitcasting\.tv/);
  const segment = manifest.split('\n').find(line => line.startsWith('/api/twitcasting/segment/'));
  assert.equal(await (await fetch(base + segment)).text(), 'part.m4s');

  const watch = (await get('health')).autoStop;
  const foreign = { headers: { origin: 'https://unrelated.example' } };
  for (const url of [playlist(first), base + segment, base + '/api/set?url=' + encodeURIComponent(room)]) {
    assert.equal((await fetch(url, foreign)).status, 403);
  }
  assert.equal((await fetch(base + '/api/twitcasting/prepare', {
    ...foreign, method: 'POST', body: JSON.stringify({ target: movie }),
  })).status, 403);
  await assert.rejects(cli(room + '/movie/111'), /未切换到主播的其他场次/);
  assert.deepEqual(await get('state'), first);
  assert.deepEqual((await get('health')).autoStop, watch);
  assert.equal((await get('resolve?target=' + encodeURIComponent(movie))).resolve.id, first.id);
  assert.equal((await fetch(playlist(first))).status, 200);
  await cli('AAAAAAAAAAA');
  assert.equal((await get('state')).platform, 'youtube');
  assert.equal((await get('health')).autoStop.enabled, true);
  assert.equal((await fetch(playlist(first))).status, 410);
  assert.equal((await fetch(base + segment)).status, 410);
  await cli(movie);
  assert.notEqual((await get('state')).streamSession, first.streamSession);
  assert.deepEqual(obs().actions, ['resize', 'hotkey-start']);

  // 同一串数字既是合法的 YouTube 视频 ID，也是这场 TwitCasting 直播 ID。
  assert.match(await cli(first.id), /恢复推流.*1080×1920/);
  assert.equal((await get('state')).platform, 'youtube');
  assert.match(await cli(movie), /恢复推流.*1920×1080/);
  const last = await get('state');
  assert.equal(last.platform, 'twitcasting');
  assert.equal(last.follow, false);
  assert.equal((await get('health')).autoStop.enabled, true);
  write('clock.json', { time: 30000, tcLive: false });
  await waitStatus('confirming');
  assert.equal(obs().active, true);
  write('clock.json', { time: 60000, tcLive: false });
  await waitStatus('stopped');
  assert.equal((await fetch(playlist(last))).status, 410);
  assert.deepEqual(obs().actions.filter(a => a !== 'visible'), [
    'resize', 'hotkey-start',
    'hotkey-resize', 'StopStream', 'resize', 'StartStream',
    'hotkey-resize', 'StopStream', 'resize', 'StartStream',
    'StopStream', 'hotkey-stop',
  ]);
});

test('TwitCasting 主页短暂断播后接续同方向新场次，重新累计下播确认', { timeout: 20000 }, async t => {
  const { base, cli, get, obs, write, waitFor, waitStatus } = await fixture(t);
  const tcId = '12345678902';
  await cli('live', 'https://twitcasting.tv/c:example', '--auto-stop');
  const original = await get('state');
  write('clock.json', { time: 30000, tcLive: false });
  await waitStatus('confirming');
  write('clock.json', { time: 60000, tcId });
  const next = await waitFor('state', state => state.id === tcId);
  assert.notEqual(next.streamSession, original.streamSession);
  assert.equal((await fetch(base + '/api/twitcasting/playlist.m3u8?session=' + original.streamSession)).status, 410);
  await waitStatus('live');
  assert.equal((await get('health')).autoStop.enabled, true);
  write('clock.json', { time: 90000, tcId, tcLive: false });
  await waitStatus('confirming');
  assert.deepEqual(obs().actions, ['resize', 'hotkey-start']);
  write('clock.json', { time: 120000, tcId, tcLive: false });
  await waitStatus('stopped');
  assert.equal(obs().active, false);
});

test('TwitCasting 单场链接或新场次方向改变时不自动接续、不代关播', { timeout: 20000 }, async t => {
  const { cli, get, obs, write, waitStatus } = await fixture(t);
  await cli('live', 'https://twitcasting.tv/c:example/movie/12345678901', '--auto-stop');
  write('clock.json', { time: 30000, tcId: '12345678902' });
  await waitStatus('changed');
  assert.equal((await get('state')).id, '12345678901');
  await cli('https://twitcasting.tv/c:example', '--auto-stop');
  write('clock.json', { time: 60000, tcId: '12345678903', portrait: true });
  await waitStatus('changed');
  assert.equal((await get('state')).id, '12345678902');
  assert.deepEqual(obs().actions, ['resize', 'hotkey-start']);
  assert.equal(obs().active, true);
});
