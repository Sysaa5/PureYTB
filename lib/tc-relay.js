'use strict';

const { randomUUID } = require('node:crypto');
const { getLiveSource, transport } = require('./twitcasting');
const { createHls } = require('./tc-hls');
const { MOVIE_ID, UPLOADER } = require('./target');

// 探测期间旧播放器继续使用原会话。只有在 OBS 检查通过、明确选台后才替换它。
function createRelay({ source = getLiveSource, create = createHls } = {}) {
  let staged, active, preparing = false;

  function open(id, uploaderId, first) {
    const session = randomUUID();
    const hls = create({
      id, uploaderId, session, transport,
      async getLiveSource() {
        if (!first) return source(uploaderId);
        const data = first;
        first = null;
        return data;
      },
    });
    return { id, uploaderId, session, hls };
  }

  function discard() {
    if (staged) {
      clearTimeout(staged.timer);
      staged.hls.close();
      staged = undefined;
    }
  }

  async function prepare(target, forced, needDirection = true) {
    if (preparing) throw new Error('正在查询另一个 TwitCasting 目标，请稍后再试。');
    if (forced && !['横屏', '竖屏'].includes(forced)) throw new Error('指定的画面方向无效。');
    preparing = true;
    let candidate;
    try {
      const { uploaderId } = target;
      const live = await source(uploaderId);
      if (!live.live) throw new Error('该 TwitCasting 主播当前未开播。');
      if (target.id && target.id !== live.id) throw new Error('这场 TwitCasting 直播已结束，未切换到主播的其他场次。');
      if (!['high', 'medium', 'low'].some(q => live.streams?.[q])) {
        throw new Error('该直播未提供公开的 HLS 视频流，请确认直播权限。');
      }
      candidate = open(live.id, uploaderId, live);
      const { width, height, audioOnly } = await candidate.hls.prepare();
      if (audioOnly) throw new Error('该 TwitCasting 直播只有音频，暂不支持电台模式。');
      const direction = forced || (width && height ? (height > width ? '竖屏' : '横屏') : null);
      if (needDirection && !direction) {
        throw new Error('无法识别 TwitCasting 尺寸，请安装 ffprobe 或指定 --portrait / --landscape。');
      }
      discard();
      staged = candidate;
      staged.direction = direction;
      staged.watchUrl = target.watchUrl;
      staged.timer = setTimeout(discard, 120000).unref();
      return {
        platform: 'twitcasting', id: live.id, uploaderId, live_status: 'is_live',
        width, height, direction, streamSession: candidate.session,
      };
    } catch (error) {
      candidate?.hls.close();
      throw error;
    } finally {
      preparing = false;
    }
  }

  function activate(target, probe) {
    if (!staged || staged.session !== probe?.streamSession || staged.id !== probe.id ||
        staged.uploaderId !== target.uploaderId || (target.id && target.id !== staged.id) ||
        staged.direction !== probe.direction || staged.watchUrl !== target.watchUrl) {
      throw new Error('TwitCasting 播放请求已过期或场次发生变化，请重新换源。');
    }
    active?.hls.close();
    clearTimeout(staged.timer);
    active = staged;
    staged = undefined;
    return active.session;
  }

  function restore({ id, uploaderId }) {
    if (typeof id !== 'string' || !MOVIE_ID.test(id) || typeof uploaderId !== 'string' || !UPLOADER.test(uploaderId)) return null;
    active = open(id, uploaderId);
    return active.session;
  }

  function close() {
    discard();
    active?.hls.close();
    active = undefined;
  }

  return { prepare, activate, restore, close, get: session => session && active?.session === session ? active.hls : null };
}

module.exports = { createRelay };
