'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const OBS = require('./obs');
const { createEndCheck } = require('./end-check');
const { readRequest, withRequest } = require('./bridge');
const { stop } = require('./stop');

const requestPath = port => path.join(__dirname, '..', `.ytl-auto-stop-${port}.json`);

// 只有本机命令行写入的临时文件可以启用自动下播。HTTP 只提供只读状态。
async function armAutoStop({ port, serverId, health, sceneName, state, probe, cookiesFromBrowser, file = requestPath(port) }) {
  const fields = {
    serverId, videoId: state.id, updatedAt: state.updatedAt, direction: probe.direction,
    liveStatus: probe.live_status, cookiesFromBrowser,
  };
  return withRequest('auto-stop', sceneName, async (_, request) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await sleep(250);
      const info = (await health())?.autoStop;
      if (info?.id !== request.id || info.status === 'connecting') continue;
      if (info.status === 'failed') break;
      return info;
    }
    throw new Error('OBS 已推流，但未能启用自动下播。请检查 ytl status，必要时手动执行 ytl stop。');
  }, file, fields);
}

function createMonitor({
  port, getState, clear, log, file = requestPath(port),
  open = OBS.open, makeCheck = createEndCheck, end = stop, now = () => performance.now(),
}) {
  const base = `http://127.0.0.1:${port}`;
  const serverId = randomUUID();
  let session;
  let lastRequestId;
  let info = { enabled: false };

  function cancel(status) {
    const previous = session;
    session = undefined;
    info = status ? { id: info.id, enabled: false, status } : { enabled: false };
    previous?.obs?.close();
  }

  function current(task) {
    const state = getState();
    return session === task && state.id === task.request.videoId && state.updatedAt === task.request.updatedAt;
  }

  async function accept() {
    if (!getState().id || !fs.existsSync(file)) return;
    let request;
    try { request = readRequest(file); } catch { return; } // 命令行可能正在写入
    if (!request?.id || request.id === lastRequestId || request.serverId !== serverId ||
        !(request.expires > Date.now() / 1000) || request.videoId !== getState().id ||
        request.updatedAt !== getState().updatedAt || !['横屏', '竖屏'].includes(request.direction)) return;
    lastRequestId = request.id;
    const task = { request, next: 0, busy: true };
    session = task;
    info = { id: request.id, enabled: false, status: 'connecting' };
    try {
      task.check = makeCheck({
        id: request.videoId, liveStatus: request.liveStatus, cookiesFromBrowser: request.cookiesFromBrowser,
      });
      // 独立的 OBS 连接只归本次转播所有。手动停推或断开连接即撤销授权。
      task.obs = await open({ onStreamEnd() {
        if (session === task && !task.stopping) cancel('disconnected');
      } });
      if (!current(task)) return task.obs?.close();
      if (!task.obs || !(await task.obs.call('GetStreamStatus')).outputActive ||
          (await task.obs.call('GetCurrentProgramScene')).currentProgramSceneName !== request.sceneName ||
          Date.now() / 1000 >= request.expires || readRequest(file)?.id !== request.id) {
        throw new Error('自动下播请求已失效。');
      }
      if (!current(task)) return;
      const live = request.liveStatus === 'is_live';
      info = { id: request.id, enabled: true, status: live ? 'live' : 'waiting' };
      task.next = live ? now() + 60000 : now();
      task.busy = false;
      log('已启用自动下播', request.videoId);
    } catch {
      if (session === task) cancel('failed');
    }
  }

  async function check(task) {
    const { request, obs } = task;
    task.busy = true;
    try {
      const result = await task.check.poll();
      if (!current(task)) return;
      if (result.status === 'ignored') return cancel('ignored');
      if (!result.ended) {
        if (info.status !== result.status) log('自动下播监测', request.videoId, result.status);
        info.status = result.status;
        task.next = now() + (result.status === 'confirming' ? 32000 : 60000);
        return;
      }
      await end({
        call: obs.call, base, say: log, expectedScene: request.sceneName,
        async validate({ sources }) {
          const selected = sources[request.direction];
          const status = await obs.call('GetStreamStatus');
          if (!current(task) || !selected.sceneItemEnabled || !status.outputActive || status.outputReconnecting) {
            throw new Error('场景、目标或推流状态已变化，取消自动下播。');
          }
          task.stopping = true;
          info.status = 'stopping';
        },
        clear() {
          if (!current(task)) throw new Error('播放目标已变化，跳过清空。');
          clear();
        },
      });
      if (session === task) cancel('stopped');
    } catch (error) {
      if (session !== task) return;
      log('自动下播未完成，请检查 OBS 和直播间', error.message);
      cancel('failed');
    } finally {
      task.busy = false;
    }
  }

  async function tick() {
    if (!session) return accept();
    if (!current(session)) return cancel();
    if (!session.busy && now() >= session.next) await check(session);
  }

  return {
    tick, cancel, serverId, get status() { return info; },
    get stopping() { return !!session?.stopping; },
  };
}

module.exports = { armAutoStop, createMonitor };
