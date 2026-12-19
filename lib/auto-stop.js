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

// 旧版 YouTube 目标没有 platform。不同平台的 ID 可能恰好是同一串数字。
function sameTarget(state, request) {
  const platform = state.platform ?? 'youtube';
  return (request.platform ?? 'youtube') === platform && request.videoId === state.id &&
    request.updatedAt === state.updatedAt && (platform === 'youtube' ||
      (platform === 'twitcasting' && request.uploaderId === state.uploaderId));
}

function pollDelay(request, status) {
  if (request.platform === 'twitcasting') return 30_000;
  return status === 'confirming' ? 32_000 : 60_000;
}

// 只有本机命令行写入的临时文件可以启用自动下播。HTTP 只提供只读状态。
async function armAutoStop({ port, serverId, health, sceneName, state, probe, cookiesFromBrowser, file = requestPath(port) }) {
  const platform = state.platform ?? 'youtube';
  const fields = {
    serverId, platform, videoId: state.id, updatedAt: state.updatedAt, direction: probe.direction,
    liveStatus: probe.live_status,
    ...(platform === 'twitcasting' ? { uploaderId: state.uploaderId, follow: !!state.follow } : { cookiesFromBrowser }),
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
  port, getState, clear, log, follow, file = requestPath(port),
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
    return session === task && sameTarget(getState(), task.request);
  }

  async function accept() {
    if (!getState().id || !fs.existsSync(file)) return;
    let request;
    try { request = readRequest(file); } catch { return; } // 命令行可能正在写入
    if (!request?.id || request.id === lastRequestId || request.serverId !== serverId ||
        !(request.expires > Date.now() / 1000) || !sameTarget(getState(), request) ||
        !['横屏', '竖屏'].includes(request.direction)) return;
    lastRequestId = request.id;
    const task = { request, next: 0, busy: true };
    session = task;
    info = { id: request.id, enabled: false, status: 'connecting' };
    try {
      task.check = makeCheck({
        platform: request.platform ?? 'youtube', id: request.videoId, liveStatus: request.liveStatus,
        ...(request.platform === 'twitcasting' ? { uploaderId: request.uploaderId } : { cookiesFromBrowser: request.cookiesFromBrowser }),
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
      task.next = live ? now() + pollDelay(request) : now();
      task.lastLive = now();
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
      if (result.status === 'live') task.lastLive = now();
      // 只有用户选择了主播主页，才允许在短时间内衔接同一主播的新场次。
      if (result.status === 'changed' && request.platform === 'twitcasting' && request.follow &&
          getState().follow && follow && now() - task.lastLive <= 90000) {
        const next = await follow(getState(), () => current(task));
        if (session !== task) return;
        if (next && next === getState() && next.platform === request.platform &&
            next.uploaderId === request.uploaderId && next.id !== request.videoId) {
          request.videoId = next.id;
          request.updatedAt = next.updatedAt;
          task.check = makeCheck({ platform: request.platform, id: next.id, uploaderId: request.uploaderId, liveStatus: 'is_live' });
          task.lastLive = now();
          task.next = now() + pollDelay(request);
          info.status = 'live';
          return;
        }
      }
      if (result.status === 'ignored' || result.status === 'changed') return cancel(result.status);
      if (!result.ended) {
        if (info.status !== result.status) log('自动下播监测', request.videoId, result.status);
        info.status = result.status;
        task.next = now() + pollDelay(request, result.status);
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
