'use strict';

const YT = require('./yt');

const MOVIE_ID = /^[1-9]\d{0,19}$/;
const UPLOADER = /^(?:[a-z]:)?[a-z0-9_][a-z0-9_.-]{0,99}$/i;
const SITE = /^(?:(?:www|ja|en|zh|es|pt|ko)\.)?twitcasting\.tv$/i;

// 裸视频 ID 和 @频道名沿用 YouTube 语义。TwitCasting 仅接受明确的平台链接。
function parseTarget(input) {
  const text = YT.clean(input);
  const raw = text.match(/(?:^|\s)((?:https?:\/\/)?(?:[a-z]+\.)?twitcasting\.tv\/[^\s"'<>）)】]+)/i)?.[1];
  if (!raw) return YT.parseTarget(input);
  let url, parts;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    parts = url.pathname.slice(1).replace(/\/$/, '').split('/').map(decodeURIComponent);
  } catch { return null; }
  if (!SITE.test(url.hostname) || url.port || url.username || url.password) return null;
  const [uploaderId, action, id] = parts;
  if (!UPLOADER.test(uploaderId)) return null;
  const channel = parts.length === 1;
  if (!channel && (parts.length !== 3 || !['movie', 'twplayer'].includes(action) || !MOVIE_ID.test(id))) return null;
  const watchUrl = 'https://twitcasting.tv/' + uploaderId + (channel ? '' : '/movie/' + id);
  return { platform: 'twitcasting', kind: channel ? 'channel' : 'video', uploaderId, id: id || null, watchUrl };
}

module.exports = { parseTarget, UPLOADER, MOVIE_ID };
