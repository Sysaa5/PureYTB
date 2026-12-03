'use strict';

/**
 * YouTube 链接解析 / 直播状态查询（零依赖，只用 Node 内置能力）
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = new Set(['youtube.com', 'm.youtube.com', 'music.youtube.com']);

/** 去掉首尾空白、引号、尖括号（复制粘贴链接时常见） */
function clean(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\u200b|\uFEFF/g, '')
    .trim()
    .replace(/^[\s<"'`「『(（]+/, '')
    .replace(/[\s>"'`」』)）]+$/, '');
}

function bareHost(u) {
  return u.hostname.toLowerCase().replace(/^www\./, '');
}

/** 从 URL 里取视频 ID；取不到返回 null */
function videoIdFromUrl(u) {
  const host = bareHost(u);
  if (host === 'youtu.be') {
    const seg = u.pathname.split('/').filter(Boolean)[0];
    return seg && ID_RE.test(seg) ? seg : null;
  }
  if (!YT_HOSTS.has(host)) return null;
  const v = u.searchParams.get('v');
  if (v && ID_RE.test(v)) return v;
  const m = u.pathname.match(/\/(?:live|embed|shorts|v|e)\/([A-Za-z0-9_-]{11})(?:$|[/?#])/);
  return m ? m[1] : null;
}

/** 频道页路径：/@handle、/channel/UCxxx、/c/xxx、/user/xxx */
const CHANNEL_PATH_RE =
  /^\/(@[^/\s]+|channel\/UC[A-Za-z0-9_-]{10,}|c\/[^/\s]+|user\/[^/\s]+)(?:\/(?:live|streams|featured|videos|shorts|about))?\/?$/i;

/** 从 URL 里取频道地址（统一成 https://www.youtube.com/@xxx 形式） */
function channelFromUrl(u) {
  const host = bareHost(u);
  if (!YT_HOSTS.has(host)) return null;
  const m = u.pathname.match(CHANNEL_PATH_RE);
  if (!m) return null;
  return { channelUrl: 'https://www.youtube.com/' + m[1], handle: m[1] };
}

function videoTarget(id, extra) {
  return {
    kind: 'video',
    id,
    watchUrl: 'https://www.youtube.com/watch?v=' + id,
    ...extra,
  };
}

function channelTarget(channelUrl, handle) {
  return {
    kind: 'channel',
    channelUrl,
    handle,
    watchUrl: channelUrl.replace(/\/+$/, '') + '/live',
  };
}

const EMBEDDED_URL_RE = /(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\/[^\s"'<>）)】]+/i;

/**
 * 解析用户输入的任意形式目标。
 * 支持：11 位视频 ID、watch?v=、youtu.be/、/live/、/embed/、/shorts/、
 *      @handle、@handle/live、channel/UCxxx、channel/UCxxx/live、以及夹在文字里的链接。
 * @returns {{kind:'video',id:string,watchUrl:string}|{kind:'channel',channelUrl:string,handle:string,watchUrl:string}|null}
 */
function parseTarget(raw) {
  let s = clean(raw);
  if (!s) return null;

  // 1) 纯 11 位 ID
  if (ID_RE.test(s)) return videoTarget(s);

  // 2) 裸 @handle / @handle/live / channel/UCxxx / user/xxx
  if (/^@[^/\s]+(?:\/(?:live|streams|featured|videos|shorts|about))?$/i.test(s)) {
    const m = ('/' + s).match(CHANNEL_PATH_RE);
    if (m) return channelTarget('https://www.youtube.com/' + m[1], m[1]);
  }
  if (/^(?:channel\/UC[A-Za-z0-9_-]{10,}|c\/[^/\s]+|user\/[^/\s]+)(?:\/(?:live|streams|featured|videos|shorts|about))?\/?$/i.test(s)) {
    const m = ('/' + s).match(CHANNEL_PATH_RE);
    if (m) return channelTarget('https://www.youtube.com/' + m[1], m[1]);
  }

  // 3) 补全协议后按 URL 解析
  let candidate = s;
  if (candidate.startsWith('//')) candidate = 'https:' + candidate;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) && /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(candidate)) {
    candidate = 'https://' + candidate;
  }

  try {
    const u = new URL(candidate);
    const id = videoIdFromUrl(u);
    if (id) return videoTarget(id);
    const ch = channelFromUrl(u);
    if (ch) return channelTarget(ch.channelUrl, ch.handle);
  } catch {
    /* 不是合法 URL，继续往下试 */
  }

  // 4) 文字里夹带的链接
  const embedded = clean(String(raw)).match(EMBEDDED_URL_RE);
  if (embedded && embedded[0] !== s) {
    const inner = parseTarget(embedded[0]);
    if (inner) return inner;
  }

  // 5) 兜底：YouTube 链接里的 v=xxx（例如只贴了 ?v=ID 或 watch?v=ID）
  const mentionsYouTube = /youtube\.com|youtu\.be/i.test(s);
  const looksLikeQuery = /^\/?(?:watch)?\?/i.test(s) || /^v=/i.test(s);
  if (mentionsYouTube || looksLikeQuery) {
    const vm = s.match(/[?&]v=([A-Za-z0-9_-]{11})/);
    if (vm) return videoTarget(vm[1]);
  }

  return null;
}

/** 查询频道当前是否在直播；返回 { ok, id, reason } */
async function resolveChannelLive(channelUrl, opts = {}) {
  const timeout = opts.timeout || 12000;
  const liveUrl = channelUrl.replace(/\/+$/, '') + '/live';
  let res;
  try {
    res = await fetch(liveUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout),
      headers: {
        'user-agent': UA,
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
  } catch (err) {
    return { ok: false, id: null, reason: '网络请求失败: ' + (err && err.message ? err.message : err) };
  }

  if (res.status === 404) return { ok: true, id: null, reason: '频道不存在' };
  if (!res.ok) return { ok: false, id: null, reason: 'HTTP ' + res.status };

  // 最常见情况：/live 会 302 到 /watch?v=ID
  try {
    const finalUrl = new URL(res.url);
    const direct = videoIdFromUrl(finalUrl);
    if (direct) return { ok: true, id: direct };
  } catch {
    /* ignore */
  }

  let html = '';
  try {
    html = await res.text();
  } catch (err) {
    return { ok: false, id: null, reason: '读取页面失败' };
  }

  const canonical = html.match(/<link rel="canonical" href="https?:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/i);
  if (canonical) return { ok: true, id: canonical[1] };

  // 没直播时页面仍是频道页；有直播时一般能抓到 videoId + isLive
  if (/"isLive"\s*:\s*true/.test(html) || /"isLiveBroadcast"\s*:\s*true/.test(html)) {
    const vid = html.match(/"videoId":"([A-Za-z0-9_-]{11})"/);
    if (vid) return { ok: true, id: vid[1] };
  }

  return { ok: true, id: null };
}

/** 用 oEmbed 取标题 / 频道名，失败返回 null（不影响播放） */
async function fetchVideoMeta(id, opts = {}) {
  if (!id) return null;
  const timeout = opts.timeout || 2500;
  try {
    const res = await fetch(
      'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id),
      { signal: AbortSignal.timeout(timeout), headers: { 'user-agent': UA } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return {
      title: typeof data.title === 'string' ? data.title : null,
      author: typeof data.author_name === 'string' ? data.author_name : null,
    };
  } catch {
    return null;
  }
}

module.exports = {
  UA,
  ID_RE,
  clean,
  parseTarget,
  videoIdFromUrl,
  channelFromUrl,
  resolveChannelLive,
  fetchVideoMeta,
};
