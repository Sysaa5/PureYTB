'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify, stripVTControlCharacters } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const YT = require('./yt');

const { inspect, SIZES } = require('./scene');
const { bridgeHotkey, withRequest } = require('./bridge');
const { setVideo, prepareResize, resize, waitForSending } = require('./resize');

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

async function probeVideo(target, forced, { execute = promisify(execFile), say = () => {}, cookiesFromBrowser, statusOnly = false } = {}) {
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
    '--retries', '1', '--extractor-retries', '1', '--print',
    statusOnly ? '%(.{id,live_status})j' : '%(.{id,width,height,title,channel,live_status})j',
    '--', target.watchUrl,
  ];
  let stdout, stderr;
  for (let attempt = 0; ; attempt++) {
    try {
      ({ stdout, stderr } = await execute('yt-dlp', args, { timeout: 35000, windowsHide: true }));
      break;
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('未找到 yt-dlp，请安装并加入 PATH。');
      const reason = probeError(error, browser);
      if (!statusOnly && !attempt && /timed? out|timeout|超时|connection (?:reset|aborted)|remote end closed|HTTP Error 50[234]/i.test(reason)) {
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
  if (statusOnly) {
    // 不加 --ignore-no-formats-error，防止登录验证等错误被当成直播已结束。
    if (/sign in|not a bot|captcha|HTTP Error|rate.limit|timed? out|ERROR:/i.test(stderr || '')) {
      throw new Error('YouTube 状态查询受限，无法确认直播结束。');
    }
    return { id: data.id, live_status: data.live_status };
  }
  if (!forced && !(data.width > 0 && data.height > 0)) {
    throw new Error('未能识别视频尺寸，请加 --portrait 或 --landscape。');
  }
  return { ...data, direction: forced || (data.height > data.width ? '竖屏' : '横屏') };
}

function fit(width, height) {
  return {
    positionX: 0, positionY: 0, alignment: 5, rotation: 0,
    boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0,
    boundsWidth: width, boundsHeight: height, cropToBounds: false,
    cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0,
  };
}

function fitSource(call, sceneName, selected, video) {
  return call('SetSceneItemTransform', {
    sceneName, sceneItemId: selected.sceneItemId,
    sceneItemTransform: fit(video.baseWidth, video.baseHeight),
  });
}

async function setVisible(call, sceneName, item, enabled) {
  if (item.sceneItemEnabled !== enabled) {
    await call('SetSceneItemEnabled', { sceneName, sceneItemId: item.sceneItemId, sceneItemEnabled: enabled });
  }
}

async function layout(call, { sceneName, sources, subtitles }, direction, video, active, say) {
  const selected = sources[direction];
  const other = direction === '横屏' ? '竖屏' : '横屏';
  await fitSource(call, sceneName, selected, video);
  // 先启用新源，出错时保留原来可见的源。
  await setVisible(call, sceneName, selected, true);
  await setVisible(call, sceneName, sources[other], false);
  // 字幕保留 OBS 中的布局。先隐藏旧字幕，避免两套字幕重叠。
  for (const name of [other, direction]) {
    const item = subtitles[name];
    if (!item) continue;
    try {
      await setVisible(call, sceneName, item, name === direction);
    } catch (error) {
      say(`⚠ 字幕源「${item.sourceName}」可见性调整失败，继续切换画面。${error.message}`);
    }
  }
  const { currentProgramSceneName } = await call('GetCurrentProgramScene');
  if (!active && currentProgramSceneName !== sceneName) await call('SetCurrentProgramScene', { sceneName });
  say(`OBS 已选「${sceneName} → ${selected.sourceName}」，输出 ${video.outputWidth}×${video.outputHeight}。`);
}

async function playback(api, state, size) {
  const { json } = await api('/api/playback?size=' + size);
  if (json?.id !== state.id || json.updatedAt !== state.updatedAt) {
    throw new Error('播放目标已改变，取消本次操作。');
  }
  return json;
}

async function waitForPlayer({ call, api, state, direction, inputName, say }) {
  const size = SIZES[direction].join('x');
  const deadline = Date.now() + 35000;
  let refreshed = false;
  say('正在等待 OBS 内的 YouTube 播放器开始播放…');
  for (;;) {
    const json = await playback(api, state, size);
    if (json.error) throw new Error(`YouTube 播放失败（${json.error}），请确认视频允许嵌入。未发起新的推流。`);
    if (json.playing) return;
    if (Date.now() > deadline) throw new Error('未收到 OBS 播放回执，未发起新的推流。请检查浏览器源是否能播放。');
    // OBS 比本地服务更早启动时，原先显示的可能是网络错误页。
    if (!json.at && !refreshed && Date.now() > deadline - 29000) {
      await call('PressInputPropertiesButton', { inputName, propertyName: 'refreshnocache' });
      refreshed = true;
    }
    await sleep(450);
  }
}

async function verifyScene(call, sceneName, selected) {
  const { currentProgramSceneName } = await call('GetCurrentProgramScene');
  if (currentProgramSceneName !== sceneName) throw new Error('OBS 场景已切换，取消本次操作。');
  const { sceneItemEnabled } = await call('GetSceneItemEnabled', { sceneName, sceneItemId: selected.sceneItemId });
  if (!sceneItemEnabled) throw new Error('浏览器源已隐藏，取消本次操作。');
}

async function startStream(call, say, sceneName, selected, hotkeyName) {
  await verifyScene(call, sceneName, selected);
  if ((await call('GetStreamStatus')).outputActive) return;
  say('正在调用 B 站脚本开播并推流…');
  await call('TriggerHotkeyByName', { hotkeyName }, 30000);
  await waitForSending(call, '已触发 B 站脚本，但未确认 OBS 正在发送数据。请检查直播间状态、登录、认证及 OBS 脚本日志，未自动重试。');
}

async function run({ call, base, api, select, direction, mode, active, say, file, autoStop }) {
  const scene = await inspect(call, base);
  const { sceneName, sources } = scene;
  const { outputActive: streaming, outputReconnecting } = await call('GetStreamStatus');
  if (typeof streaming !== 'boolean' || outputReconnecting) throw new Error('OBS 推流状态不稳定，请稍后重试。');
  if (streaming && mode === 'preview') throw new Error('OBS 已开始推流，取消预览。');
  if (active && !streaming) throw new Error('推流已停止，取消换源。');
  if (streaming && (await call('GetCurrentProgramScene')).currentProgramSceneName !== sceneName) {
    throw new Error(`当前正在推流其他场景，请先在 OBS 确认并切到「${sceneName}」。`);
  }
  const publish = mode === 'live' && !streaming;
  const hotkey = publish && await bridgeHotkey(call, 'start', sceneName);
  if (autoStop) await bridgeHotkey(call, 'stop', sceneName);
  const [w, h] = SIZES[direction];
  const desired = { baseWidth: w, baseHeight: h, outputWidth: w, outputHeight: h };
  const video = streaming ? await call('GetVideoSettings') : await setVideo(call, desired);
  const changeSize = streaming && (video.outputWidth !== w || video.outputHeight !== h);
  const resizeKey = changeSize && await prepareResize(call, sceneName);
  const selected = sources[direction];
  const state = await select();
  // 在原输出仍然可用时完成播放器加载和嵌入检查，尽量缩短实际停推时间。
  await layout(call, scene, direction, video, streaming, say);
  await waitForPlayer({ call, api, state, direction, inputName: selected.sourceName, say });
  if (publish) {
    await withRequest('start', sceneName, () => startStream(call, say, sceneName, selected, hotkey), file);
    say('✔ OBS 已开始推流，并已确认正在发送数据。');
  } else if (changeSize) {
    await resize({
      call, sceneName, hotkey: resizeKey, desired, file, say,
      async verify() {
        await playback(api, state, SIZES[direction].join('x'));
        await verifyScene(call, sceneName, selected);
      },
      fit: output => fitSource(call, sceneName, selected, output),
    });
    say(`✔ 已切换直播源并恢复推流，当前输出 ${w}×${h}。`);
  } else if (streaming) {
    say('✔ 已切换直播源，未重新推流。');
  } else {
    say('✔ OBS 预览已播放，未发起开播。');
  }
  return { state, sceneName };
}

module.exports = { probeVideo, run };
