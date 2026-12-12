'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

const HOTKEY = 'pureytb.bilibili.stop';
const REQUEST = path.join(__dirname, '..', '.ytl-stop.json');

async function checkStopBridge(call) {
  const { hotkeys } = await call('GetHotkeyList');
  if (!hotkeys.includes(HOTKEY)) {
    throw new Error('未找到关播热键，请在 OBS「工具 → 脚本」重载 pureytb_obs.py，并检查 B 站账号和开播平台。');
  }
}

function readRequest(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function beginRequest(file) {
  const previous = readRequest(file);
  if (previous) {
    if (previous.expires > Date.now() / 1000) throw new Error('已有一条关播命令正在执行。');
    fs.unlinkSync(file);
  }
  const request = { id: randomUUID(), expires: Date.now() / 1000 + 90 };
  fs.writeFileSync(file, JSON.stringify(request), { flag: 'wx' });
  return request;
}

async function confirmRoom(call, file, request) {
  await call('TriggerHotkeyByName', { hotkeyName: HOTKEY }, 30000);
  while (Date.now() / 1000 < request.expires) {
    const reply = readRequest(file);
    if (reply?.id !== request.id) throw new Error('关播回执与当前请求不符。');
    if (reply.result === 'stopped' || reply.result === 'offline') return;
    if (reply.result === 'changed') throw new Error('OBS 场景或推流状态发生变化，已取消关播。');
    if (reply.result) throw new Error('未确认 B 站已下播，请检查直播间状态和脚本登录。');
    await sleep(250);
  }
  throw new Error('等待 B 站关播回执超时，请检查直播间状态。');
}

async function streaming(call) {
  const status = await call('GetStreamStatus');
  if (typeof status.outputActive !== 'boolean') throw new Error('无法确认 OBS 推流状态。');
  return status.outputActive || status.outputReconnecting === true;
}

async function stop({ call, say, clear, file = REQUEST }) {
  await checkStopBridge(call);
  const { currentProgramSceneName } = await call('GetCurrentProgramScene');
  if (currentProgramSceneName !== '转播') throw new Error('当前场景不是「转播」，未执行关播。');

  const request = beginRequest(file);
  try {
    if (await streaming(call)) {
      say('正在停止 OBS 推流…');
      await call('StopStream', {}, 30000);
      const deadline = Date.now() + 30000;
      while (await streaming(call)) {
        if (Date.now() >= deadline) throw new Error('未确认 OBS 停推，已保留播放目标。');
        await sleep(400);
      }
    }
    say('✔ OBS 已停推，正在确认 B 站直播间状态…');
    await confirmRoom(call, file, request);
    if (await streaming(call)) throw new Error('OBS 已重新推流，已保留播放目标。');
    say('✔ 已确认 B 站未在直播。');
    await clear();
    say('✔ 已清空播放目标。');
  } finally {
    if (readRequest(file)?.id === request.id) fs.unlinkSync(file);
  }
}

module.exports = { stop, checkStopBridge };
