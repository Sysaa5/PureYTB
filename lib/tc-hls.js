'use strict';

const { execFile } = require('node:child_process');
const { createHmac, randomBytes } = require('node:crypto');

const ORIGIN = 'https://twitcasting.tv';
const LIMIT = { playlist: 256 * 1024, init: 2 * 1024 * 1024, media: 16 * 1024 * 1024 };
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const MOVIE = /\/streams\/(\d+)(?:\/|$)/;

function upstream(value, base, id) {
  if (typeof value !== 'string' || !value || value.length > 4096) throw new Error('TwitCasting 流地址无效。');
  let url;
  try { url = new URL(value, base); } catch { throw new Error('TwitCasting 流地址无效。'); }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.twitcasting.tv') ||
      url.username || url.password || url.port || url.hash) {
    throw new Error('TwitCasting 流地址不在允许范围内。');
  }
  const movie = url.pathname.match(MOVIE);
  if (movie && movie[1] !== String(id)) throw new Error('TwitCasting 直播场次已变化。');
  return url;
}

// 每场单独保存上游设置的 Cookie。即使设置了宽泛的 Domain，也只发往原主机和路径。
function remember(cookies, url, headers) {
  const values = headers.getSetCookie?.() ?? headers.get('set-cookie')?.split(/,(?=\s*[^;,=\s]+=)/) ?? [];
  for (const value of values) {
    const [pair, ...attributes] = value.split(/;\s*/);
    const index = pair.indexOf('=');
    if (index < 1 || pair.length > 4096 || /[^\x21-\x7e]/.test(pair)) continue;
    const path = attributes.find(s => /^path=\//i.test(s))?.slice(5) ??
      (url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/');
    const key = url.origin + path + '\n' + pair.slice(0, index);
    const age = attributes.find(s => /^max-age=-?\d+$/i.test(s))?.slice(8);
    const deadline = age !== undefined ? Date.now() + Number(age) * 1000 :
      Date.parse(attributes.find(s => /^expires=/i.test(s))?.slice(8));
    const expires = Number.isNaN(deadline) ? Infinity : deadline;
    cookies.delete(key);
    if (expires <= Date.now()) continue;
    if (cookies.size >= 16) cookies.delete(cookies.keys().next().value);
    cookies.set(key, { origin: url.origin, path, pair, expires });
  }
}

async function readBody(response, limit) {
  const tooLarge = () => new Error('TwitCasting 上游响应过大。');
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel?.();
    throw tooLarge();
  }
  const chunks = [];
  let size = 0;
  const body = response.body?.[Symbol.asyncIterator] ? response.body : [Buffer.from(await response.arrayBuffer())];
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  if (!size) throw new Error('TwitCasting 上游响应为空。');
  return Buffer.concat(chunks, size);
}

function ffprobe(data, signal) {
  return new Promise(resolve => {
    // 仅允许读取传入的初始化片段，不把网络地址或 Cookie 交给外部进程。
    const args = ['-v', 'error', '-protocol_whitelist', 'pipe', '-show_entries',
      'stream=codec_type,width,height:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', 'pipe:0'];
    const child = execFile('ffprobe', args, {
      windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024, signal,
    }, (error, stdout) => {
      if (!error) {
        try { return resolve(JSON.parse(stdout).streams ?? null); } catch { /* 可手动指定方向 */ }
      }
      // 无法探测时仍可指定方向，开播前再由 OBS 确认可见视频正在播放。
      resolve(null);
    });
    child.stdin?.on('error', () => {}); // 进程提前结束时由 execFile 回调报告错误。
    child.stdin?.end(data);
  });
}

function dimensions(streams) {
  const unknown = { width: null, height: null };
  if (streams === null) return unknown;
  const video = streams.find(s => s.codec_type === 'video');
  if (!video) {
    if (streams.some(s => s.codec_type === 'audio')) return { ...unknown, audioOnly: true };
    throw new Error('TwitCasting 初始化片段不包含媒体流。');
  }
  const { width, height, side_data_list: side, tags } = video;
  if (!(width > 0 && height > 0)) return unknown;
  const rotation = side?.find(d => d.rotation != null)?.rotation ?? tags?.rotate;
  return Math.abs(Number(rotation)) % 180 === 90 ? { width: height, height: width } : { width, height };
}

function createHls({ id, uploaderId, session, getLiveSource, transport, probe = ffprobe }) {
  if (!/^\d+$/.test(id) || !uploaderId || !session) throw new Error('TwitCasting 播放会话信息不完整。');
  const controller = new AbortController();
  const secret = randomBytes(32);
  const cookies = new Map();
  const resources = new Map();
  const pending = new Map();
  let source, loading, refreshing;

  function close() {
    controller.abort();
    cookies.clear();
    resources.clear();
    pending.clear();
    source = undefined;
  }

  function checkOpen() {
    if (controller.signal.aborted) throw new Error('TwitCasting 播放会话已结束。');
  }

  async function request(url, kind) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    for (let hop = 0; hop <= 3; hop++) {
      checkOpen();
      const headers = { origin: ORIGIN, referer: ORIGIN + '/' };
      const cookie = [...cookies.values()].filter(c => c.origin === url.origin && c.expires > Date.now() &&
        (url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/')))
        .map(c => c.pair).join('; ');
      if (cookie.length > 8192) throw new Error('TwitCasting 会话信息过大。');
      if (cookie) headers.cookie = cookie;
      let response;
      try { response = await transport(url.href, { headers, signal }); }
      catch { throw new Error('TwitCasting 上游连接失败或超时。'); }
      checkOpen();
      if (response.status !== 200 || response.redirected) {
        await response.body?.cancel?.();
        if (!response.redirected && REDIRECT.has(response.status)) {
          remember(cookies, url, response.headers);
          url = upstream(response.headers.get('location'), url, id);
          continue;
        }
        throw Object.assign(new Error('TwitCasting 上游请求失败（HTTP ' + response.status + '）。'),
          { status: response.status });
      }
      const data = await readBody(response, LIMIT[kind]);
      checkOpen();
      remember(cookies, url, response.headers);
      const type = response.headers.get('content-type')?.split(';')[0].toLowerCase();
      if (type === 'text/html' || type === 'application/json' ||
          (kind !== 'playlist' && /^\s*(?:[<{]|#EXTM3U)/.test(data.toString('utf8', 0, 32)))) {
        throw new Error('TwitCasting 未返回直播媒体。');
      }
      return { data, url, type };
    }
    throw new Error('TwitCasting 上游重定向次数过多。');
  }

  function parsePlaylist(data, url) {
    const lines = data.toString('utf8').trim().split(/\r?\n/).map(s => s.trim());
    if (lines[0] !== '#EXTM3U') throw new Error('TwitCasting 直播清单无效。');
    if (lines.includes('#EXT-X-ENDLIST')) throw new Error('TwitCasting 直播已结束。');
    const output = ['#EXTM3U'];
    const entries = new Map();
    let init, media, expectMedia = false;
    function local(uri, kind) {
      const target = upstream(uri, url, id);
      // 同一资源跨清单刷新保持同一地址。客户端只能请求当前会话清单中实际出现过的资源。
      const key = createHmac('sha256', secret).update(target.href).digest('base64url').slice(0, 24);
      entries.set(key, { url: target, kind });
      if (entries.size > 128) throw new Error('TwitCasting 直播清单分片过多。');
      if (kind === 'init') init = key;
      else media = key;
      return '/api/twitcasting/segment/' + key + '?session=' + encodeURIComponent(session);
    }
    for (const line of lines.slice(1)) {
      if (!line) continue;
      if (!line.startsWith('#')) {
        if (!expectMedia) throw new Error('TwitCasting 直播清单分片无效。');
        output.push(local(line, 'media'));
        expectMedia = false;
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const uri = line.match(/^#EXT-X-MAP:URI="([^"]+)"$/)?.[1];
        output.push('#EXT-X-MAP:URI="' + local(uri, 'init') + '"');
      } else if (line.startsWith('#EXTINF:')) {
        const duration = line.match(/^#EXTINF:(\d+(?:\.\d+)?)(?:,|$)/)?.[1];
        if (!(Number(duration) > 0) || expectMedia) throw new Error('TwitCasting 分片时长无效。');
        output.push('#EXTINF:' + duration + ',');
        expectMedia = true;
      } else if (/^#EXT-X-(?:STREAM-INF|BYTERANGE|KEY|SESSION-KEY):/.test(line) && line !== '#EXT-X-KEY:METHOD=NONE') {
        throw new Error('TwitCasting 直播清单格式暂不支持。');
      } else if (/^#EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|PROGRAM-DATE-TIME):[\dT:.+Z-]+$/.test(line)
          || ['#EXT-X-DISCONTINUITY', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-GAP'].includes(line)) {
        output.push(line);
      }
    }
    if (!media || expectMedia) throw new Error('TwitCasting 直播清单缺少可用分片。');
    for (const [key, ref] of entries) {
      resources.delete(key);
      resources.set(key, ref);
    }
    while (resources.size > 256) resources.delete(resources.keys().next().value);
    return { text: output.join('\n') + '\n', sample: init || media, entries };
  }

  async function load(refresh) {
    // 少数主播的入口指向频道而不是某一场直播，每次取清单前都需核实。
    if (refresh || !source || !MOVIE.test(source.pathname)) {
      const live = await getLiveSource(uploaderId);
      checkOpen();
      if (live?.id && String(live.id) !== String(id)) {
        close();
        throw new Error('TwitCasting 直播场次已变化。');
      }
      // 单次离线或无效响应只中断本次请求，允许原场次恢复后继续播放。
      if (live?.live !== true || String(live.id) !== String(id)) {
        throw new Error('暂时无法确认 TwitCasting 当前场次在播。');
      }
      const streams = live.streams;
      const next = upstream(streams?.high || streams?.medium || streams?.low, undefined, id);
      if (refresh || source?.origin !== next.origin) cookies.clear();
      source = next;
    }
    const { data, url } = await request(source, 'playlist');
    return parsePlaylist(data, url);
  }

  const expired = error => error.status === 401 || error.status === 403;
  function current(refresh = false) {
    checkOpen();
    if (loading) {
      // 分片被拒时，普通清单轮询可能还在进行。等其完成后再核实场次并续期。
      if (refresh && !refreshing) return loading.then(() => current(true));
      return loading;
    }
    refreshing = refresh;
    loading = load(refresh).catch(error => {
      if (refresh || !expired(error)) throw error;
      refreshing = true;
      return load(true);
    }).catch(error => {
      source = undefined; // 重连时重新核实直播 ID。
      throw error;
    }).finally(() => { loading = undefined; });
    return loading;
  }

  async function fetchSegment(ref) {
    let result;
    try {
      result = await request(ref.url, ref.kind);
    } catch (error) {
      if (!expired(error)) throw error;
      const fresh = await current(true);
      const matching = [...fresh.entries.values()].filter(item =>
        item.kind === ref.kind && item.url.pathname === ref.url.pathname);
      result = await request(matching.length === 1 ? matching[0].url : ref.url, ref.kind);
    }
    const type = ['video/mp4', 'audio/mp4', 'video/mp2t', 'audio/aac'].includes(result.type)
      ? result.type : result.url.pathname.endsWith('.ts') ? 'video/mp2t' : 'video/mp4';
    return { data: result.data, type };
  }

  async function segment(key) {
    checkOpen();
    const ref = resources.get(key);
    if (!ref) throw Object.assign(new Error('TwitCasting 分片不存在或已过期。'), { code: 'TC_SEGMENT_NOT_FOUND' });
    if (!pending.has(key)) {
      if (pending.size >= 6) throw new Error('TwitCasting 同时请求的分片过多。');
      pending.set(key, fetchSegment(ref).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }

  return {
    async prepare() {
      const { sample } = await current();
      const { data } = await segment(sample);
      const streams = await probe(data, controller.signal);
      checkOpen();
      return dimensions(streams);
    },
    async playlist() { return (await current()).text; },
    segment, close,
  };
}

module.exports = { createHls };
