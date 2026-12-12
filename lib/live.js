'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify, stripVTControlCharacters } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const YT = require('./yt');

const SCENE = '转播';
const HOTKEY = 'pureytb.bilibili.start';
const SIZES = { 横屏: [1920, 1080], 竖屏: [1080, 1920] };

function localSetting(name) {
  try {
    return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function probeProxy() {
  let value = (process.env.PUREYTB_PROXY ?? localSetting('.ytl-proxy')).trim();
  if (!value || value === 'system') return null;
  if (!value.includes('://')) value = 'http://' + value;
  let url;
  try { url = new URL(value); } catch { /* 统一报错，避免泄露代理凭据 */ }
  if (!url?.hostname || !['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
    throw new Error('代理地址无效，请检查 PUREYTB_PROXY 或 .ytl-proxy，例如 http://127.0.0.1:7897。');
  }
  return url;
}

function probeError(error, browser) {
  if (error.killed || error.code === 'ETIMEDOUT') return '视频信息查询超时（35 秒）';
  const lines = stripVTControlCharacters(String(error.stderr || '')).trim().split(/\r?\n/);
  const detail = lines.reverse().find(line => /^ERROR:/i.test(line)) || lines[0];
  if (!detail) return '进程退出，错误码 ' + (error.code ?? '未知');
  if (/sign in to confirm/i.test(detail)) {
    return browser
      ? 'YouTube 仍要求登录验证，请在 Firefox 中登录 YouTube 并确认能正常播放'
      : 'YouTube 要求登录验证，可加 --cookies-from-browser firefox 使用 Firefox 登录态';
  }
  if (browser && /cookie|firefox profile/i.test(detail)) {
    return '无法读取 Firefox 登录态，请检查 Firefox 配置，或加 --no-cookies-from-browser 暂时禁用';
  }
  // 避免直接输出 execFile 的异常消息（含完整命令行、代理凭据和链接参数）。
  return detail.replace(/^ERROR:\s*/i, '')
    .replace(/(?:https?|socks\w*):\/\/\S+/gi, '[链接]')
    .slice(0, 400);
}

async function probeVideo(target, forced, { execute = promisify(execFile), say = () => {}, cookiesFromBrowser } = {}) {
  if (forced && target.kind === 'video') return { id: target.id, direction: forced };
  const proxy = probeProxy();
  const browser = (cookiesFromBrowser ?? localSetting('.ytl-cookies-from-browser')).toLowerCase();
  if (browser && browser !== 'firefox') throw new Error('请使用 --cookies-from-browser firefox 或 --no-cookies-from-browser。');
  const route = proxy ? proxy.protocol + '//' + proxy.host : '系统默认';
  say('yt-dlp 代理：' + route);
  if (browser) say('yt-dlp 使用 Firefox 登录态查询视频信息。');
  const args = [
    '--ignore-config', '--encoding', 'utf-8', ...(proxy ? ['--proxy', proxy.href] : []),
    ...(browser ? ['--cookies-from-browser', browser] : []),
    '--no-playlist', '--skip-download', '--socket-timeout', '8',
    '--retries', '1', '--extractor-retries', '1', '--print', '%(.{id,width,height,title,channel,live_status})j',
    '--', target.watchUrl,
  ];
  let stdout;
  for (let attempt = 0; ; attempt++) {
    try {
      ({ stdout } = await execute('yt-dlp', args, { timeout: 35000, windowsHide: true }));
      break;
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('未找到 yt-dlp，请安装并加入 PATH。');
      const reason = probeError(error, browser);
      if (!attempt && /timed? out|timeout|超时|connection (?:reset|aborted)|remote end closed|HTTP Error 50[234]/i.test(reason)) {
        say(`yt-dlp 网络请求失败（${reason}），正在重试一次…`);
        await sleep(500);
        continue;
      }
      throw new Error(`yt-dlp 无法识别视频（代理：${route}）：${reason}。单场链接可加 --portrait 或 --landscape 跳过识别。`);
    }
  }
  let data;
  try {
    data = JSON.parse(stdout.trim());
  } catch {
    throw new Error('yt-dlp 没有返回有效的单场视频信息，请检查链接或 yt-dlp 版本。');
  }
  if (typeof data?.id !== 'string' || !YT.ID_RE.test(data.id) || (target.id && data.id !== target.id) ||
      (target.kind === 'channel' && data.live_status !== 'is_live') || data.live_status === 'is_upcoming') {
    throw new Error('未找到正在播放的目标，请确认直播已开始。');
  }
  if (!forced && !(data.width > 0 && data.height > 0)) {
    throw new Error('未能识别视频尺寸，请加 --portrait 或 --landscape。');
  }
  return { ...data, direction: forced || (data.height > data.width ? '竖屏' : '横屏') };
}

async function inspect(call, base) {
  const { sceneItems } = await call('GetSceneItemList', { sceneName: SCENE });
  const sources = {};
  for (const [name, [w, h]] of Object.entries(SIZES)) {
    const matches = sceneItems.filter(item => item.sourceName === name);
    if (matches.length !== 1) throw new Error(`场景「${SCENE}」应有一个名为「${name}」的浏览器源。`);
    const { inputKind, inputSettings: s } = await call('GetInputSettings', { inputName: name });
    if (inputKind !== 'browser_source' || s.is_local_file || s.url?.replace(/\/$/, '') !== base ||
        s.width !== w || s.height !== h) {
      throw new Error(`请检查 OBS「${name}」浏览器源，应为 ${base}/，${w}×${h}。`);
    }
    sources[name] = matches[0];
  }
  return sources;
}

async function checkBridge(call) {
  const { hotkeys } = await call('GetHotkeyList');
  if (!hotkeys.includes(HOTKEY)) {
    throw new Error('未找到 PureYTB 开播热键。请检查 B 站脚本的登录、分区、平台设置，退出 OBS 后重新执行 ytl live。');
  }
}

function fit(width, height) {
  return {
    positionX: 0, positionY: 0, alignment: 5, rotation: 0,
    boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0,
    boundsWidth: width, boundsHeight: height, cropToBounds: false,
    cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0,
  };
}

async function layout(call, sources, direction, active, say) {
  const [w, h] = SIZES[direction];
  let video = await call('GetVideoSettings');
  const desired = { baseWidth: w, baseHeight: h, outputWidth: w, outputHeight: h };
  const matches = () => Object.keys(desired).every(k => desired[k] === video[k]);
  if (!active && !matches()) {
    await call('SetVideoSettings', desired);
    video = await call('GetVideoSettings');
    if (!matches()) throw new Error('OBS 分辨率没有生效，请检查是否正在录制或使用虚拟摄像机。');
  }
  if (active && !matches()) say('保持当前推流分辨率，画面按比例居中显示。');
  const selected = sources[direction];
  await call('SetSceneItemTransform', {
    sceneName: SCENE, sceneItemId: selected.sceneItemId,
    sceneItemTransform: fit(video.baseWidth, video.baseHeight),
  });
  // 先启用新源，出错时保留原来可见的源。
  for (const name of [direction, direction === '横屏' ? '竖屏' : '横屏']) {
    const item = sources[name];
    const enabled = name === direction;
    if (item.sceneItemEnabled !== enabled) {
      await call('SetSceneItemEnabled', { sceneName: SCENE, sceneItemId: item.sceneItemId, sceneItemEnabled: enabled });
    }
  }
  const { currentProgramSceneName } = await call('GetCurrentProgramScene');
  if (!active && currentProgramSceneName !== SCENE) await call('SetCurrentProgramScene', { sceneName: SCENE });
  say(`OBS 已选「${SCENE} → ${direction}」，输出 ${video.outputWidth}×${video.outputHeight}。`);
}

async function waitForPlayer({ call, api, state, direction, say }) {
  const size = SIZES[direction].join('x');
  const deadline = Date.now() + 35000;
  let refreshed = false;
  say('正在等待 OBS 内的 YouTube 播放器开始播放…');
  for (;;) {
    const { json } = await api('/api/playback?size=' + size);
    if (json?.id !== state.id || json.updatedAt !== state.updatedAt) {
      throw new Error('播放目标已改变，取消本次操作。');
    }
    if (json.error) throw new Error(`YouTube 播放失败（${json.error}），请确认视频允许嵌入。未发起新的推流。`);
    if (json.playing) return;
    if (Date.now() > deadline) throw new Error('未收到 OBS 播放回执，未发起新的推流。请检查浏览器源是否能播放。');
    // OBS 比本地服务更早启动时，原先显示的可能是网络错误页。
    if (!json.at && !refreshed && Date.now() > deadline - 29000) {
      await call('PressInputPropertiesButton', { inputName: direction, propertyName: 'refreshnocache' });
      refreshed = true;
    }
    await sleep(450);
  }
}

async function startStream(call, say, selected) {
  const { currentProgramSceneName } = await call('GetCurrentProgramScene');
  if (currentProgramSceneName !== SCENE) throw new Error('OBS 场景已切换，取消开播。');
  const { sceneItemEnabled } = await call('GetSceneItemEnabled', { sceneName: SCENE, sceneItemId: selected.sceneItemId });
  if (!sceneItemEnabled) throw new Error('浏览器源已隐藏，取消开播。');
  if ((await call('GetStreamStatus')).outputActive) return;
  say('正在调用 B 站脚本开播并推流…');
  await call('TriggerHotkeyByName', { hotkeyName: HOTKEY }, 30000);
  const deadline = Date.now() + 45000;
  do {
    await sleep(700);
    const status = await call('GetStreamStatus', {}, 30000);
    if (status.outputActive && !status.outputReconnecting && status.outputBytes > 0) return;
  } while (Date.now() < deadline);
  throw new Error('已触发 B 站脚本，但未确认 OBS 正在发送数据。请检查直播间状态、登录、认证及 OBS 脚本日志，未自动重试。');
}

async function run({ call, base, api, select, direction, mode, active, say }) {
  const sources = await inspect(call, base);
  const streaming = (await call('GetStreamStatus')).outputActive;
  if (streaming && mode === 'preview') throw new Error('OBS 已开始推流，取消预览。');
  if (active && !streaming) throw new Error('推流已停止，取消换源。');
  if (streaming && (await call('GetCurrentProgramScene')).currentProgramSceneName !== SCENE) {
    throw new Error('当前正在推流其他场景，请先在 OBS 确认并切到「转播」。');
  }
  const publish = mode === 'live' && !streaming;
  if (publish) await checkBridge(call);
  const state = await select();
  await layout(call, sources, direction, streaming, say);
  await waitForPlayer({ call, api, state, direction, say });
  if (publish) {
    await startStream(call, say, sources[direction]);
    say('✔ OBS 已开始推流，并已确认正在发送数据。');
  } else if (streaming) {
    say('✔ 已切换直播源，未重新推流。');
  } else {
    say('✔ OBS 预览已播放，未发起开播。');
  }
}

module.exports = { probeVideo, inspect, checkBridge, run };
