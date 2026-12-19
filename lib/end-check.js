'use strict';

const { probeVideo } = require('./live');
const YT = require('./yt');

const END_STATES = new Set(['post_live', 'was_live']);
const CONFIRM_MS = 30_000;

function statusProbe({ platform = 'youtube', id, uploaderId, cookiesFromBrowser, probe = probeVideo, getLiveStatus }) {
  if (platform === 'twitcasting') {
    if (typeof id !== 'string' || !/^\d+$/.test(id) || typeof uploaderId !== 'string' || !uploaderId.trim()) {
      throw new Error('自动下播需要有效的 TwitCasting 场次和主播 ID。');
    }
    const query = getLiveStatus ?? require('./twitcasting').getLiveStatus;
    return async () => {
      // 主播页可能已切换到下一场。即使新场次也已结束，旧授权也不能用于它。
      const info = await query(uploaderId);
      if (typeof info?.id !== 'string' || !/^\d+$/.test(info.id) || typeof info.live !== 'boolean') return 'unknown';
      if (info.id !== id) return 'changed';
      return info.live ? 'live' : 'ended';
    };
  }
  if (platform !== 'youtube') throw new Error('不支持此平台的自动下播。');
  if (typeof id !== 'string' || !YT.ID_RE.test(id)) throw new Error('自动下播需要有效的 YouTube 视频 ID。');
  const target = YT.parseTarget(id);
  return async () => {
    const info = await probe(target, null, { statusOnly: true, cookiesFromBrowser });
    if (info?.id !== id) return 'unknown';
    if (info.live_status === 'is_live') return 'live';
    if (END_STATES.has(info.live_status)) return 'ended';
    return info.live_status === 'not_live' ? 'ignored' : 'unknown';
  };
}

// 每次换源新建一个检查器，确认记录仅限于同一场直播。
function createEndCheck(options) {
  const { id, liveStatus, now = () => performance.now() } = options;
  const readStatus = statusProbe(options);
  const result = status => ({ id, status, ended: status === 'ended' });
  let seenLive = liveStatus === 'is_live';
  let disabled = liveStatus === 'not_live' || END_STATES.has(liveStatus) ? 'ignored' : null;
  let firstEndAt = null;
  let checking = false;

  async function poll() {
    if (disabled) return result(disabled);
    if (checking) return result('unknown');
    checking = true;
    const started = now();
    let status;
    try {
      status = await readStatus();
    } catch {
      // 登录验证、超时和其他查询失败都中断连续确认，不能推断直播已结束。
      firstEndAt = null;
      return result('unknown');
    } finally {
      checking = false;
    }

    if (seenLive && status === 'ended') {
      // 第二次查询须在首次确认后至少 30 秒才发起，网络耗时不计入间隔。
      if (firstEndAt !== null && started - firstEndAt >= CONFIRM_MS) {
        firstEndAt = null;
        return result('ended');
      }
      firstEndAt ??= now();
      return result('confirming');
    }
    firstEndAt = null;
    if (status === 'live') {
      seenLive = true;
      return result('live');
    }
    // 指定方向时开播前可能没有查询过。普通视频和已结束的回放不触发下播。
    if (!seenLive && (status === 'ignored' || status === 'ended')) disabled = 'ignored';
    if (status === 'changed') disabled = 'changed';
    return result(disabled || 'unknown');
  }

  return { id, poll };
}

module.exports = { createEndCheck };
