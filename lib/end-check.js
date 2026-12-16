'use strict';

const { probeVideo } = require('./live');
const YT = require('./yt');

const END_STATES = new Set(['post_live', 'was_live']);
const CONFIRM_MS = 30_000;

// 每次换源新建一个检查器，固定查询单场视频，避免频道 /live 跳到下一场。
function createEndCheck({ id, liveStatus, cookiesFromBrowser, probe = probeVideo, now = () => performance.now() }) {
  if (typeof id !== 'string' || !YT.ID_RE.test(id)) throw new Error('自动下播需要有效的 YouTube 视频 ID。');
  const target = YT.parseTarget(id);
  const result = status => ({ id, status, ended: status === 'ended' });
  let seenLive = liveStatus === 'is_live';
  let ignored = liveStatus === 'not_live' || END_STATES.has(liveStatus);
  let firstEndAt = null;
  let checking = false;

  async function poll() {
    if (ignored) return result('ignored');
    if (checking) return result('unknown');
    checking = true;
    const started = now();
    let info;
    try {
      info = await probe(target, null, { statusOnly: true, cookiesFromBrowser });
    } catch {
      // 登录验证、超时和其他查询失败都中断连续确认，不能推断直播已结束。
      firstEndAt = null;
      return result('unknown');
    } finally {
      checking = false;
    }

    const status = info?.id === id ? info.live_status : null;
    if (seenLive && END_STATES.has(status)) {
      // 第二次查询须在首次确认后至少 30 秒才发起，网络耗时不计入间隔。
      if (firstEndAt !== null && started - firstEndAt >= CONFIRM_MS) {
        firstEndAt = null;
        return result('ended');
      }
      firstEndAt ??= now();
      return result('confirming');
    }
    firstEndAt = null;
    if (status === 'is_live') {
      seenLive = true;
      return result('live');
    }
    // 指定方向时开播前可能没有查询过。普通视频和已结束的回放不触发下播。
    if (!seenLive && (status === 'not_live' || END_STATES.has(status))) {
      ignored = true;
      return result('ignored');
    }
    return result('unknown');
  }

  return { id, poll };
}

module.exports = { createEndCheck };
