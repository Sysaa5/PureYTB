#!/usr/bin/env node
'use strict';

/**
 * PureYTB 命令行控制
 *   ytl <链接或ID>    切换直播目标
 *   ytl status        查看当前目标
 *   ytl off           关闭画面
 *   ytl serve         前台启动控制服务
 *   ytl open          用浏览器打开预览
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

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
const args = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--port' || a === '-p') {
    port = Number(argv[++i]) || port;
  } else if (a.startsWith('--port=')) {
    port = Number(a.slice(7)) || port;
  } else if (a === '--help' || a === '-h') {
    args.push('help');
  } else {
    args.push(a);
  }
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
  const type = s.kind === 'channel' ? (s.follow ? '频道跟随' : '频道') : '单个视频';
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
  ytl <直播链接或视频ID>    切换 OBS 里的直播画面
  ytl status                查看当前播放目标
  ytl off                   关闭画面（黑屏）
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

示例:
  ytl https://www.youtube.com/live/aBcDeFgHiJk
  ytl aBcDeFgHiJk
  ytl @somechannel/live
  ytl off
  ytl --port 8766 status

可选: 用环境变量 PUREYTB_PORT 或 --port 指定端口（默认 8765，需与 OBS 浏览器源地址一致）。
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

async function cmdSet(targetParts) {
  const input = targetParts.join(' ').trim();
  if (!input) {
    usage();
    process.exit(1);
  }
  await ensureServer();
  say(`→ 正在切换: ${input}`);
  let r;
  try {
    r = await api('/api/target', { method: 'POST', body: input, timeout: 20000 });
  } catch (e) {
    err(`✖ 请求控制服务失败: ${e.message}`);
    process.exit(1);
  }
  if (r.status !== 200 || !r.json || !r.json.ok) {
    err(`✖ 切换失败: ${(r.json && r.json.error) || r.text || r.status}`);
    process.exit(1);
  }
  const s = r.json.state;
  say('✔ 已切换');
  say('');
  printState(s);
  say('');
  say('OBS 不需要任何操作，画面会自动换台。');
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
  say(`服务地址: ${BASE}/   (在线预览连接数: ${up.targets})`);
}

async function cmdOff() {
  const up = await health(1200);
  if (!up) {
    say('控制服务未运行，画面本来就没有内容。');
    return;
  }
  await api('/api/off');
  say('✔ 已关闭画面（黑屏，等待新的目标）');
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
  try {
    await api('/api/shutdown', { timeout: 3000 });
  } catch {
    /* 服务退出时连接会被掐断，忽略 */
  }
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
    switch (CMD) {
      case '':
      case 'help':
      case '-h':
        usage();
        return;
      case 'status':
      case 'st':
        return await cmdStatus();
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
