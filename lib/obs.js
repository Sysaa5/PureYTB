'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

// 只连接本机 OBS。密码只用于 v5 握手，不经 HTTP 接口传输。
function settings() {
  if (!process.env.APPDATA) return null;
  const file = path.join(process.env.APPDATA, 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json');
  if (!fs.existsSync(file)) return null;
  const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  return { port: config.server_port || 4455, password: config.server_password };
}

function authentication(password, { salt, challenge }) {
  const hash = value => createHash('sha256').update(value).digest('base64');
  return hash(hash(password + salt) + challenge);
}

function connect(config, timeout = 5000, onStreamEnd) {
  if (typeof WebSocket === 'undefined') throw new Error('OBS 联动需要 Node.js 22 或更新版本。');
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${Number(config.port)}`);
    let seq = 0;
    let identified = false;
    const pending = new Map();
    const timer = setTimeout(() => fail(new Error('OBS WebSocket 握手超时。')), timeout);

    function fail(error) {
      socket.onerror = socket.onclose = socket.onmessage = null;
      clearTimeout(timer);
      reject(error);
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      pending.clear();
      if (socket.readyState < WebSocket.CLOSING) socket.close();
      if (identified) onStreamEnd?.();
    }

    function call(requestType, requestData = {}, timeoutMs = 8000) {
      if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('OBS 连接已关闭。'));
      const requestId = String(++seq);
      const packet = { op: 6, d: { requestType, requestId, requestData } };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`OBS 请求超时（${requestType}）。`)), timeoutMs);
        pending.set(requestId, { resolve, reject, timer });
        socket.send(JSON.stringify(packet));
      }).finally(() => {
        clearTimeout(pending.get(requestId)?.timer);
        pending.delete(requestId);
      });
    }

    socket.onerror = () => {
      const error = new Error(`无法连接本机 OBS WebSocket（端口 ${config.port}）。`);
      if (!identified) error.code = 'OFFLINE';
      fail(error);
    };
    socket.onclose = event => fail(new Error(event.code === 4009
      ? 'OBS WebSocket 认证失败，请检查本机 OBS 设置。' : `OBS WebSocket 已断开（${event.code}）。`));
    socket.onmessage = event => {
      try {
        const { op, d } = JSON.parse(event.data);
        if (op === 0) {
          const data = { rpcVersion: 1, eventSubscriptions: onStreamEnd ? 1 << 6 : 0 }; // Outputs
          if (d.authentication) data.authentication = authentication(config.password, d.authentication);
          socket.send(JSON.stringify({ op: 1, d: data }));
        } else if (op === 2) {
          identified = true;
          clearTimeout(timer);
          resolve({ call, close: () => socket.close() });
        } else if (op === 5 && d.eventType === 'StreamStateChanged') {
          if (['OBS_WEBSOCKET_OUTPUT_STOPPING', 'OBS_WEBSOCKET_OUTPUT_STOPPED'].includes(d.eventData.outputState)) {
            onStreamEnd?.();
          }
        } else if (op === 7) {
          const request = pending.get(d.requestId);
          if (!request) return;
          const status = d.requestStatus;
          if (status.result) request.resolve(d.responseData || {});
          else request.reject(Object.assign(
            new Error(`OBS ${d.requestType} 失败（${status.code}）${status.comment || ''}`), { code: status.code }
          ));
        }
      } catch (error) {
        fail(error);
      }
    };
  });
}

function running() {
  return /obs64\.exe/i.test(execFileSync('tasklist.exe', ['/fi', 'imagename eq obs64.exe', '/nh'], {
    windowsHide: true, encoding: 'utf8', timeout: 5000,
  }));
}

// 只能在 OBS 关闭时注册脚本。原地保留 JSON 里的 64 位数值和其他插件配置。
function installBridge() {
  const root = path.join(process.env.APPDATA, 'obs-studio');
  const ini = fs.readFileSync(path.join(root, 'user.ini'), 'utf8');
  const name = ini.match(/^SceneCollectionFile=(.+)$/m)?.[1].trim();
  if (!name || path.basename(name) !== name) throw new Error('无法定位 OBS 场景集合。');
  const file = path.join(root, 'basic', 'scenes', name.endsWith('.json') ? name : name + '.json');
  const source = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const scene = JSON.parse(source);
  const scripts = scene.modules?.['scripts-tool'];
  if (!scripts?.some(s => path.basename(s.path) === 'bilibili_live_multi.py')) {
    throw new Error('当前 OBS 场景集合未加载 bilibili_live_multi.py。');
  }
  const bridge = path.resolve(__dirname, '..', 'pureytb_obs.py').replaceAll('\\', '/');
  if (scripts.some(s => s.path.replaceAll('\\', '/') === bridge)) return;
  const match = /"scripts-tool"\s*:\s*\[/.exec(source);
  if (!match || !fs.existsSync(bridge)) throw new Error('找不到 OBS 脚本配置或 pureytb_obs.py。');
  // 在最后一个脚本对象后插入；路径或设置中也可能含有方括号。
  const start = match.index + match[0].length;
  let end = start;
  while ((end = source.indexOf(']', end)) !== -1) {
    try {
      JSON.parse(source.slice(start - 1, end + 1));
      break;
    } catch { end++; }
  }
  if (end < 0) throw new Error('无法解析 OBS 的脚本列表。');
  const entry = { path: bridge, settings: {} };
  const updated = source.slice(0, end).trimEnd() + ',\n            ' + JSON.stringify(entry) + '\n        ' + source.slice(end);
  scripts.push(entry);
  if (JSON.stringify(scene) !== JSON.stringify(JSON.parse(updated)) || running() || fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') !== source) {
    throw new Error('OBS 仍在运行或场景集合发生变化，未写入。请退出 OBS 后重试。');
  }
  const backup = file + '.pureytb-' + Date.now() + '.bak';
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const tmp = backup + '.tmp';
  fs.writeFileSync(tmp, updated, { flag: 'wx' });
  fs.renameSync(tmp, file);
  return backup;
}

function launch() {
  const exe = process.env.PUREYTB_OBS_EXE || ['obs', 'obs-studio']
    .map(dir => path.join(process.env.ProgramFiles, dir, 'bin', '64bit', 'obs64.exe'))
    .find(file => fs.existsSync(file));
  if (!exe || !fs.existsSync(exe)) throw new Error('找不到 OBS，请用 PUREYTB_OBS_EXE 指定 obs64.exe 的完整路径。');
  // 让 Windows 处理 OBS 已设置的管理员启动方式（可能出现 UAC 确认）。
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop"; Start-Process -FilePath $env:PUREYTB_OBS_EXE -WorkingDirectory (Split-Path -LiteralPath $env:PUREYTB_OBS_EXE) -WindowStyle Normal'],
  { windowsHide: true, env: { ...process.env, PUREYTB_OBS_EXE: exe }, stdio: 'ignore' });
}

async function ready(config, onStreamEnd) {
  const client = await connect(config, 5000, onStreamEnd);
  try {
    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        await client.call('GetStreamStatus', {}, 30000);
        return client;
      } catch (error) {
        if (error.code !== 207 || Date.now() >= deadline) throw error;
        await sleep(750);
      }
    }
  } catch (error) {
    client.close();
    throw error;
  }
}

async function open({ start = false, say = console.log, onStreamEnd } = {}) {
  const config = settings();
  if (!config && !start) return null;
  if (!config) throw new Error('请先在 OBS 的「工具 → WebSocket 服务器设置」启用服务器和身份验证。');
  try {
    return await ready(config, onStreamEnd);
  } catch (error) {
    if (error.code !== 'OFFLINE') throw error;
    if (!start) return null;
  }
  if (!running()) {
    const backup = installBridge();
    if (backup) say('已注册 PureYTB 脚本，场景备份保存在 ' + backup);
    say('正在启动 OBS，如有 Windows 权限提示请确认。');
    launch();
  }
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    await sleep(750);
    try {
      return await ready(config, onStreamEnd);
    } catch (error) {
      if (error.code !== 'OFFLINE') throw error;
    }
  }
  throw new Error(`等待 OBS 超时，请检查 OBS 启动窗口和 WebSocket 端口 ${config.port}。`);
}

module.exports = { open, running, connect, settings, installBridge };
