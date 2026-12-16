'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const { bridgeHotkey, readRequest, requestPending, withRequest } = require('./bridge');
const { stopOutput } = require('./stop');

function dimensions({ baseWidth, baseHeight, outputWidth, outputHeight }) {
  return { baseWidth, baseHeight, outputWidth, outputHeight };
}

function matches(video, desired) {
  return Object.keys(desired).every(k => desired[k] === video[k]);
}

async function setVideo(call, desired) {
  let video = await call('GetVideoSettings');
  if (!matches(video, desired)) {
    await call('SetVideoSettings', desired);
    video = await call('GetVideoSettings');
    if (!matches(video, desired)) throw new Error('OBS 分辨率没有生效，请检查是否有其他输出占用画布。');
  }
  return video;
}

async function checkOutputs(call) {
  for (const [type, label] of [
    ['GetRecordStatus', '录制'], ['GetReplayBufferStatus', '回放缓存'], ['GetVirtualCamStatus', '虚拟摄像机'],
  ]) {
    let status;
    try {
      status = await call(type);
    } catch (error) {
      // OBS 未安装虚拟摄像机或未启用回放缓存时，该输出不可用。
      if (type !== 'GetRecordStatus' && error.code === 604) continue;
      throw error;
    }
    if (status.outputActive !== false) throw new Error(`请先关闭 OBS ${label}再切换分辨率，未停推。`);
  }
}

async function prepareResize(call, sceneName) {
  const hotkey = await bridgeHotkey(call, 'resize', sceneName);
  await checkOutputs(call);
  return hotkey;
}

async function waitForSending(call, errorMessage) {
  const deadline = Date.now() + 45000;
  do {
    const status = await call('GetStreamStatus', {}, 10000);
    if (status.outputActive && !status.outputReconnecting && status.outputBytes > 0) return status;
    await sleep(500);
  } while (Date.now() < deadline);
  throw new Error(errorMessage);
}

// 仅暂停 OBS 输出，继续使用现有推流配置。原脚本的停推联动必须先由 Python 暂时关闭。
async function resize({ call, sceneName, hotkey, desired, verify, fit, say, file }) {
  await withRequest('resize', sceneName, async (requestFile, request, keepUntilExpiry) => {
    if (requestPending('stop')) throw new Error('已有一条关播命令正在执行，取消重推。');
    const ready = () => {
      const reply = readRequest(requestFile);
      if (reply?.id !== request.id || reply.sceneName !== request.sceneName || reply.expires !== request.expires ||
          Date.now() / 1000 >= request.expires ||
          (reply.result && reply.result !== 'ready')) {
        throw new Error('B 站脚本未确认暂停开关播联动，请检查当前场景、推流状态和脚本。');
      }
      return reply.result === 'ready';
    };
    await call('TriggerHotkeyByName', { hotkeyName: hotkey });
    const deadline = Date.now() + 5000;
    while (!ready()) {
      if (Date.now() >= deadline) throw new Error('等待 B 站脚本暂停联动超时，未停推。');
      await sleep(100);
    }
    const previous = dimensions(await call('GetVideoSettings'));
    await checkOutputs(call);
    await verify();
    const status = await call('GetStreamStatus');
    if (!status.outputActive || status.outputReconnecting || !ready()) {
      throw new Error('推流状态发生变化，已取消切换分辨率。');
    }
    say(`正在短暂停推，调整输出为 ${desired.outputWidth}×${desired.outputHeight}…`);
    try {
      await stopOutput(call);
    } catch (error) {
      // ACK 丢失时，迟到的停推事件仍可能触发原脚本关播，交由 Python 定时恢复。
      keepUntilExpiry();
      throw new Error(`未确认 OBS 停推，已暂时保留联动保护。请检查推流和直播间状态。${error.message}`);
    }
    let failed;
    try {
      await verify();
      try {
        await fit(await setVideo(call, desired));
      } catch (error) {
        // 即使 OBS 已应用新设置但回执丢失，也按原画布重新适配后恢复输出。
        failed = error;
        await fit(await setVideo(call, previous));
      }
      await verify();
      const current = await call('GetStreamStatus');
      if (current.outputActive !== false || current.outputReconnecting || !ready()) {
        throw new Error('推流状态或联动保护已改变。');
      }
      await call('StartStream', {}, 10000);
      await waitForSending(call, '未确认 OBS 恢复发送数据。');
    } catch (error) {
      throw new Error(`${error.message} 请立即检查 OBS 推流和 B 站直播间状态。`);
    }
    if (failed) throw new Error(`调整分辨率失败，已按原分辨率恢复推流。${failed.message}`);
  }, file);
}

module.exports = { setVideo, prepareResize, resize, waitForSending };
