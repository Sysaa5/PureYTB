'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const { inspect } = require('./scene');
const { bridgeHotkey, readRequest, requestPending, withRequest } = require('./bridge');

async function confirmRoom(call, hotkeyName, file, request) {
  await call('TriggerHotkeyByName', { hotkeyName }, 30000);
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

async function stopOutput(call) {
  await call('StopStream', {}, 30000);
  const deadline = Date.now() + 30000;
  while (await streaming(call)) {
    if (Date.now() >= deadline) throw new Error('未确认 OBS 停推，已保留播放目标。');
    await sleep(250);
  }
}

async function stop({ call, base, say, clear, file, expectedScene, validate }) {
  const scene = await inspect(call, base, expectedScene);
  const { sceneName } = scene;
  const hotkey = await bridgeHotkey(call, 'stop', sceneName);
  const { currentProgramSceneName } = await call('GetCurrentProgramScene');
  if (currentProgramSceneName !== sceneName) throw new Error(`当前场景不是「${sceneName}」，未执行关播。`);

  await withRequest('stop', sceneName, async (requestFile, request) => {
    if (requestPending('resize')) throw new Error('OBS 正在切换分辨率，请稍后再关播。');
    const active = await streaming(call);
    if (validate) await validate(scene);
    if (active) {
      say('正在停止 OBS 推流…');
      await stopOutput(call);
    }
    say('✔ OBS 已停推，正在确认 B 站直播间状态…');
    await confirmRoom(call, hotkey, requestFile, request);
    if (await streaming(call)) throw new Error('OBS 已重新推流，已保留播放目标。');
    say('✔ 已确认 B 站未在直播。');
    await clear();
    say('✔ 已清空播放目标。');
  }, file);
}

module.exports = { stop, stopOutput };
