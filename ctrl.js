#!/usr/bin/env node
'use strict';

/**
 * PureYTB 命令行控制
 *   ytl live <链接>   自动适配 OBS 并调用 B 站脚本开播
 *   ytl stop          停止 OBS 推流、结束 B 站直播并清空播放器
 *   ytl <链接或ID>    切换直播目标
 *   ytl status        查看当前目标
 *   ytl off           关闭画面
 *   ytl serve         前台启动控制服务
 *   ytl open          用浏览器打开预览
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const OBS = require('./lib/obs');
const Live = require('./lib/live');
const { stop } = require('./lib/stop');
const { inspect } = require('./lib/scene');
const { bridgeHotkey, requestPending } = require('./lib/bridge');
const { armAutoStop } = require('./lib/auto-stop');
const YT = require('./lib/yt');
const { parseTarget } = require('./lib/target');

// Windows 控制台默认代码页不是 UTF-8 时，中文会变成乱码；直接 node ctrl.js 运行时也修一下
if (process.platform === 'win32' && process.stdout.isTTY && !process.env.PUREYTB_SKIP_CHCP) {
  try {
    spawnSync('chcp.com', ['65001'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 改不了就算了 */
  }
}

const ROOT = __dirname;
const SERVER = path.join(ROOT, 'server.js');
const STATE_FILE = path.join(ROOT, 'state.json');
const LOG_FILE = path.join(ROOT, 'server.log');
const APP_NAME = 'PureYTB';

const argv = process.argv.slice(2);

let port = Number(process.env.PUREYTB_PORT || 8765);
let preview = false;
let autoStop;
let direction;
let cookiesFromBrowser;
const args = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--port' || a === '-p') {
    port = Number(argv[++i]);
  } else if (a.startsWith('--port=')) {
    port = Number(a.slice(7));
  } else if (a === '--preview') {
    preview = true;
  } else if (a === '--auto-stop' || a === '--no-auto-stop') {
    if (autoStop !== undefined) {
      console.error('只能指定一个自动下播选项。');
      process.exit(1);
    }
    autoStop = a === '--auto-stop';
  } else if (a.toLowerCase() === '--cookies-from-browser') {
    if (argv[++i]?.toLowerCase() !== 'firefox') {
      console.error('请指定 Firefox，例如 --cookies-from-browser firefox。');
      process.exit(1);
    }
    cookiesFromBrowser = 'firefox';
  } else if (a.toLowerCase() === '--no-cookies-from-browser') {
    cookiesFromBrowser = '';
  } else if (a === '--portrait' || a === '--landscape') {
    if (direction) {
      console.error('只能指定一个方向。');
      process.exit(1);
    }
    direction = a === '--portrait' ? '竖屏' : '横屏';
  } else if (a === '--help' || a === '-h') {
    args.unshift('help');
  } else {
    args.push(a);
  }
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('请提供有效的端口号（1 到 65535）。');
  process.exit(1);
}
const BASE = `http://127.0.0.1:${port}`;
const CMD = (args[0] || '').toLowerCase();

// ---------------------------------------------------------------- 输出

const say = (s = '') => process.stdout.write(s + '\n');
const err = (s = '') => process.stderr.write(s + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function printState(s) {
  if (!s || s.kind === 'none' || (!s.id && s.kind !== 'channel')) {
    say('当前状态: 无播放目标（黑屏）');
    return;
  }
  const type = s.platform === 'twitcasting' ? `TwitCasting ${s.follow ? '主播主页' : '指定场次'} · ${s.uploaderId}` :
    s.kind === 'channel' ? (s.follow ? '频道跟随' : '频道') : '单个视频';
  say(`当前目标: ${s.id || '（未开播）'}`);
  if (s.title) say(`标题    : ${s.title}${s.author ? '  —  ' + s.author : ''}`);
  say(`类型    : ${type}`);
  if (s.channelUrl) say(`频道    : ${s.channelUrl}`);
  if (s.kind === 'channel') say(`直播中  : ${s.live ? '是' : '否'}`);
  if (s.note) say(`说明    : ${s.note}`);
  say(`更新时间: ${fmtTime(s.updatedAt)}`);
}

function usage() {
  say(`PureYTB 控制命令行

用法:
  ytl live <链接或ID>       启动 OBS、适配横竖屏并调用 B 站脚本开播
  ytl live <链接> --auto-stop  确认原直播结束后自动停推并结束 B 站直播
  ytl live <链接> --preview 在 OBS 排练，绝不发起开播
  ytl <直播链接或视频ID>    换源；推流中输出尺寸不符时短暂停推，调整后重推
  ytl <链接> --auto-stop    换源并启用自动下播，后续换源默认沿用
  ytl <链接> --no-auto-stop 换源并关闭自动下播
  ytl stop                  停止 OBS 推流、结束 B 站直播并清空播放器
  ytl check                 检查 OBS 和开播、换分辨率、关播热键
  ytl status                查看当前播放目标和自动下播状态
  ytl off                   清空播放器（不会停推或下播）
  ytl serve                 前台启动控制服务（Ctrl+C 结束）
  ytl shutdown              停止后台控制服务
  ytl open                  浏览器打开预览
  ytl help                  显示本帮助

支持的输入:
  https://www.youtube.com/watch?v=VIDEOID
  https://youtu.be/VIDEOID
  https://www.youtube.com/live/VIDEOID
  VIDEOID                    （11 位视频 ID）
  https://www.youtube.com/@频道名/live     （自动找该频道的当前直播，并持续跟随）
  @频道名
  https://twitcasting.tv/主播ID             （当前公开直播，包括 c: 和 g: 前缀）
  https://twitcasting.tv/主播ID/movie/场次ID （仅限指定的直播场次）

示例:
  ytl live https://www.youtube.com/live/aBcDeFgHiJk
  ytl https://www.youtube.com/live/aBcDeFgHiJk
  ytl aBcDeFgHiJk
  ytl @somechannel/live
  ytl live https://twitcasting.tv/c:example --auto-stop
  ytl stop
  ytl off
  ytl --port 8766 status

方向识别失败时，单场链接可加 --portrait（竖屏）或 --landscape（横屏）。
YouTube 可加 --cookies-from-browser firefox 使用 Firefox 登录态，或加 --no-cookies-from-browser 禁用。
TwitCasting 通过 ffprobe 识别方向，也可手动指定方向。不读取浏览器登录态。
用环境变量 PUREYTB_PORT 或 --port 指定端口（默认 8765，需与 OBS 浏览器源地址一致）。
自动按地址和尺寸匹配 OBS 浏览器源。多个场景匹配时，可设置 PUREYTB_SCENE 指定场景名。
同一场景下的「横屏字幕」「竖屏字幕」浏览器源会随画面自动显示或隐藏。
`);
}

// ---------------------------------------------------------------- HTTP

async function api(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'content-type': 'text/plain; charset=utf-8' } : undefined,
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeout || 12000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text };
}

async function health(timeout = 800) {
  try {
    const r = await api('/api/health', { timeout });
    if (r.status === 200 && r.json && r.json.ok && r.json.app === APP_NAME) return r.json;
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 启动服务

async function ensureServer() {
  const up = await health();
  if (up) return up;

  // 端口上可能已经有别的程序：先看一眼是不是本项目的服务
  let fd;
  try {
    fd = fs.openSync(LOG_FILE, 'a');
  } catch {
    fd = 'ignore';
  }
  const child = spawn(process.execPath, ['--no-warnings', SERVER, '--port', String(port)], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  if (typeof fd === 'number') {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }

  for (let i = 0; i < 60; i++) {
    await sleep(100);
    const up2 = await health(600);
    if (up2) {
      say(`（控制服务未运行，已自动在 ${BASE} 后台启动）`);
      return up2;
    }
  }
  err(`✖ 无法启动控制服务。请手动运行: node "${SERVER}" --port ${port}`);
  err(`  端口 ${port} 可能被其他程序占用，或查看日志: ${LOG_FILE}`);
  process.exit(1);
}

// ---------------------------------------------------------------- 命令

async function setPlayer(input, probe) {
  const body = probe ? JSON.stringify({ target: input, probe }) : input;
  const r = await api('/api/target', { method: 'POST', body, timeout: 45000 });
  if (r.status !== 200 || !r.json?.ok) {
    throw new Error(`切换失败: ${r.json?.error || r.text || r.status}`);
  }
  const state = r.json.state;
  if (probe && (state.id !== probe.id || (state.platform ?? 'youtube') !== (probe.platform ?? 'youtube') ||
      (probe.platform === 'twitcasting' && (state.uploaderId !== probe.uploaderId || state.streamSession !== probe.streamSession)))) {
    throw new Error('解析目标已改变，请重试。');
  }
  printState(state);
  return state;
}

async function prepareTwitCasting(target) {
  const r = await api('/api/twitcasting/prepare', {
    method: 'POST', timeout: 45000, body: JSON.stringify({ target: target.watchUrl, direction }),
  });
  if (!r.json?.ok) throw new Error(r.json?.error || '无法准备 TwitCasting 播放，请检查本地控制服务。');
  return r.json.probe;
}

async function cmdSet(targetParts, live = false) {
  if (requestPending('resize') || requestPending('stop')) {
    throw new Error('OBS 正在切换分辨率或关播，请稍后再换源。');
  }
  if (live && (targetParts.length !== 1 || (targetParts[0].startsWith('--') && !YT.ID_RE.test(targetParts[0])))) {
    throw new Error('用法：ytl live <链接或ID> [--preview | --auto-stop] [--portrait | --landscape]。含特殊字符的链接请加双引号。');
  }
  const input = targetParts.join(' ').trim();
  const target = parseTarget(input);
  if (!target) throw new Error('请提供有效的 YouTube 视频 ID、频道或 TwitCasting 直播链接。');
  const twit = target.platform === 'twitcasting';
  const up = await ensureServer();
  if (twit && !up.twitcasting) throw new Error('请执行 ytl shutdown 关闭旧版服务，再重新执行此命令。');
  if (twit && cookiesFromBrowser) say('TwitCasting 使用公开直播，不读取 Firefox 登录态。');
  let obs;
  try {
    obs = !live && typeof WebSocket === 'undefined' ? null : await OBS.open();
    const active = obs && (await obs.call('GetStreamStatus')).outputActive;
    if (active && preview) throw new Error('OBS 正在推流，已取消预览，避免影响直播。');
    if (!live && !active) {
      if (autoStop !== undefined) throw new Error('未在推流。要开播并启用自动下播，请用 ytl live <链接> --auto-stop。');
      await setPlayer(twit ? target.watchUrl : input);
      say('✔ 已切换播放器，未发起开播。');
      return;
    }
    const watch = autoStop ?? !!(active && up.autoStop?.enabled);
    if (!up.playback || (watch && !up.serverId)) throw new Error('请先执行 ytl shutdown 关闭旧版服务，再重新执行此命令。');
    say(twit ? '正在核对 TwitCasting 直播场次和视频尺寸…' :
      direction ? `使用指定方向「${direction}」。` : '正在识别 YouTube 视频尺寸…');
    const probe = twit ? await prepareTwitCasting(target) : await Live.probeVideo(target, direction, { say, cookiesFromBrowser });
    if (twit && direction) say(`使用指定方向「${direction}」。`);
    else if (probe.width) say(`原视频 ${probe.width}×${probe.height}（${probe.direction}）`);
    if (!obs) obs = await OBS.open({ start: true, say });
    const { state, sceneName } = await Live.run({
      call: obs.call, api, say, base: BASE, direction: probe.direction, active,
      mode: preview ? 'preview' : live ? 'live' : 'switch',
      select: () => setPlayer(twit ? target.watchUrl : input, probe), autoStop: watch,
    });
    if (watch) {
      const info = await armAutoStop({ port, serverId: up.serverId, health, sceneName, state, probe, cookiesFromBrowser });
      printMonitor(info);
    } else if (autoStop === false) {
      say('自动下播已关闭。');
    }
  } finally {
    obs?.close();
  }
}

async function cmdCheck() {
  const obs = await OBS.open();
  if (!obs) throw new Error('OBS 未连接。请先打开 OBS，或用 ytl live <链接> --preview 启动预览。');
  try {
    const { call } = obs;
    const { outputActive } = await call('GetStreamStatus');
    say(`✔ OBS 已连接，${outputActive ? '正在推流' : '未推流'}。`);
    const { sceneName, sources, subtitles } = await inspect(call, BASE);
    say(`✔ 场景「${sceneName}」，横屏源「${sources.横屏.sourceName}」，竖屏源「${sources.竖屏.sourceName}」。`);
    say(`字幕联动：横屏「${subtitles.横屏?.sourceName || '未匹配'}」，竖屏「${subtitles.竖屏?.sourceName || '未匹配'}」。`);
    await bridgeHotkey(call, 'start', sceneName);
    await bridgeHotkey(call, 'stop', sceneName);
    await bridgeHotkey(call, 'resize', sceneName);
    say('✔ B 站开播、关播及切换分辨率热键均已注册。');
  } finally {
    obs.close();
  }
}

function printMonitor(info) {
  const messages = {
    connecting: '正在连接 OBS',
    waiting: '已启用，等待确认源直播状态',
    live: '已启用，已确认源直播在播',
    unknown: '已启用，暂时无法核实源直播状态，保持推流',
    changed: '已关闭，主播已切换场次，请重新指定直播链接',
    confirming: '已收到一次结束信号，正在等待复查',
    ignored: '已关闭，普通视频或回放不触发自动下播',
    stopping: '已确认直播结束，正在关播',
    stopped: '已自动下播',
    disconnected: '已关闭，OBS 已停推或连接已断开',
    failed: '已关闭，请检查 OBS 与 B 站直播间，必要时执行 ytl stop',
  };
  say('自动下播: ' + (messages[info.status] || '未启用'));
}

async function cmdStatus() {
  const up = await health(1200);
  if (!up) {
    say('控制服务未运行。');
    try {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      say('上次记录的播放目标:');
      printState(s);
    } catch {
      /* 没有记录 */
    }
    say('');
    say('启动服务: ytl serve，或直接执行一次 ytl <链接> 会自动后台启动。');
    return;
  }
  const r = await api('/api/state');
  printState(r.json);
  if (up.autoStop) printMonitor(up.autoStop);
  say(`服务地址: ${BASE}/   (在线预览连接数: ${up.targets})`);
}

async function clearPlayer() {
  const { status, json } = await api('/api/off');
  if (status !== 200 || !json?.ok || json.state?.kind !== 'none') {
    throw new Error('清空播放目标失败，请检查本地控制服务。');
  }
}

async function cmdStop() {
  if (args.length !== 1 || preview || direction || cookiesFromBrowser !== undefined) throw new Error('关播请单独使用 ytl stop。');
  const obs = await OBS.open();
  if (!obs) throw new Error('无法连接 OBS，未能确认下播，请检查 OBS 和 B 站直播间。');
  try {
    await stop({
      call: obs.call, base: BASE, say,
      async clear() {
        if (await health(1200)) return clearPlayer();
        // 控制服务可能已先退出，清掉保存的频道跟随状态，避免下次重启恢复播放。
        if (fs.existsSync(STATE_FILE)) {
          const empty = { kind: 'none', id: null, updatedAt: new Date().toISOString() };
          fs.writeFileSync(STATE_FILE, JSON.stringify(empty, null, 2) + '\n');
        }
      },
    });
  } finally {
    obs.close();
  }
}

async function cmdOff() {
  const up = await health(1200);
  if (!up) {
    say('控制服务未运行，画面本来就没有内容。');
    return;
  }
  await clearPlayer();
  say('✔ 已清空播放目标。此命令不会停止推流或下播。');
}

function cmdServe() {
  health(800).then((up) => {
    if (up) {
      say(`控制服务已经在 ${BASE} 运行了。`);
      say(`要重启的话先执行: ytl shutdown`);
      return;
    }
    const child = spawn(process.execPath, ['--no-warnings', SERVER, '--port', String(port)], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    child.on('exit', (code) => process.exit(code == null ? 0 : code));
  });
}

async function cmdShutdown() {
  const up = await health(1200);
  if (!up) {
    say('控制服务本来就没在运行。');
    return;
  }
  let result;
  try {
    result = await api('/api/shutdown', { timeout: 3000 });
  } catch {
    /* 服务退出时连接会被掐断，忽略 */
  }
  if (result?.status === 409) throw new Error(result.json.error);
  say('✔ 控制服务已停止');
}

async function cmdOpen() {
  await ensureServer();
  const url = `${BASE}/`;
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  say(`已在浏览器打开: ${url}`);
}

// ---------------------------------------------------------------- 入口

(async () => {
  try {
    if (autoStop !== undefined && (preview || (CMD !== 'live' && !parseTarget(args.join(' '))))) {
      throw new Error('自动下播选项仅用于 ytl live <链接> 或直播中 ytl <链接> 换源，不能用于预览。');
    }
    switch (CMD) {
      case '':
      case 'help':
      case '-h':
        usage();
        return;
      case 'status':
      case 'st':
        return await cmdStatus();
      case 'live':
        return await cmdSet(args.slice(1), true);
      case 'check':
        return await cmdCheck();
      case 'stop':
        return await cmdStop();
      case 'off':
      case 'clear':
      case 'blank':
        return await cmdOff();
      case 'shutdown':
      case 'quit':
      case 'exit':
      case 'kill':
        return await cmdShutdown();
      case 'serve':
      case 'server':
        return cmdServe();
      case 'open':
      case 'preview':
        return cmdOpen();
      default:
        return await cmdSet(args);
    }
  } catch (e) {
    err('✖ ' + (e && e.message ? e.message : e));
    process.exit(1);
  }
})();
