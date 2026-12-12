'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function bridgeHotkey(call, action, sceneName) {
  const { hotkeys } = await call('GetHotkeyList');
  const legacy = 'pureytb.bilibili.' + action;
  const name = legacy + '.v2';
  if (hotkeys.includes(name)) return name;
  // 升级前已在推流的旧脚本只认「转播」，仍允许用它关播。
  if (sceneName === '转播' && hotkeys.includes(legacy)) return legacy;
  const label = action === 'start' ? '开播' : '关播';
  throw new Error(`未找到支持当前场景的 PureYTB ${label}热键。请在 OBS「工具 → 脚本」重载 pureytb_obs.py，并检查 B 站脚本登录和平台设置。`);
}

function readRequest(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// 热键不携带参数。将本次核对过的场景名交给 OBS 内的脚本，在点击前再次核对。
async function withRequest(action, sceneName, execute, file = path.join(__dirname, '..', `.ytl-${action}.json`)) {
  const previous = readRequest(file);
  if (previous) {
    if (previous.expires > Date.now() / 1000) {
      throw new Error(`已有一条${action === 'start' ? '开播' : '关播'}命令正在执行。`);
    }
    fs.unlinkSync(file);
  }
  const request = { id: randomUUID(), sceneName, expires: Date.now() / 1000 + 90 };
  fs.writeFileSync(file, JSON.stringify(request), { flag: 'wx' });
  try {
    return await execute(file, request);
  } finally {
    if (readRequest(file)?.id === request.id) fs.unlinkSync(file);
  }
}

module.exports = { bridgeHotkey, withRequest, readRequest };
