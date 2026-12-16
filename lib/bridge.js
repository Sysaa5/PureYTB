'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const labels = { start: '开播', stop: '关播', resize: '切换分辨率', 'auto-stop': '自动下播' };

async function bridgeHotkey(call, action, sceneName) {
  const { hotkeys } = await call('GetHotkeyList');
  const legacy = 'pureytb.bilibili.' + action;
  const name = legacy + '.v2';
  if (hotkeys.includes(name)) return name;
  // 升级前已在推流的旧脚本只认「转播」，仍允许用它关播。
  if (action !== 'resize' && sceneName === '转播' && hotkeys.includes(legacy)) return legacy;
  const label = labels[action];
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

function requestPending(action) {
  const file = path.join(__dirname, '..', `.ytl-${action}.json`);
  try {
    return readRequest(file)?.expires > Date.now() / 1000;
  } catch {
    // 另一个进程可能正在创建或替换回执。
    return true;
  }
}

// 热键不携带参数。将本次核对过的场景名交给 OBS 内的脚本，在点击前再次核对。
async function withRequest(action, sceneName, execute, file = path.join(__dirname, '..', `.ytl-${action}.json`), fields = {}) {
  const previous = readRequest(file);
  if (previous) {
    if (previous.expires > Date.now() / 1000) {
      throw new Error(`已有一条${labels[action]}命令正在执行。`);
    }
    fs.unlinkSync(file);
  }
  const request = { ...fields, id: randomUUID(), sceneName, expires: Date.now() / 1000 + 90 };
  fs.writeFileSync(file, JSON.stringify(request), { flag: 'wx' });
  let keep = false;
  try {
    return await execute(file, request, () => { keep = true; });
  } finally {
    if (!keep && readRequest(file)?.id === request.id) fs.unlinkSync(file);
  }
}

module.exports = { bridgeHotkey, withRequest, readRequest, requestPending };
