'use strict';

const https = require('node:https');
const { Readable } = require('node:stream');
const { probeProxy } = require('./settings');
const { UPLOADER, MOVIE_ID } = require('./target');
const { UA } = require('./yt');

// 只为 TwitCasting 创建代理连接，不改变本地控制接口和 OBS 的网络设置。
let agent, lastProxy;
function upstreamAgent() {
  const proxy = probeProxy();
  if (!proxy) return https.globalAgent;
  if (lastProxy === proxy.href) return agent;
  if (!['http:', 'https:'].includes(proxy.protocol)) {
    throw new Error('TwitCasting 请使用 HTTP(S) 代理，例如 http://127.0.0.1:7897。');
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (!(major > 24 || major === 24 && minor >= 5 || major === 22 && minor >= 21)) {
    throw new Error('TwitCasting 代理需要 Node.js 22.21+ 或 24.5+。');
  }
  agent = new https.Agent({ keepAlive: true, maxSockets: 12, proxyEnv: { HTTPS_PROXY: proxy.href } });
  lastProxy = proxy.href;
  return agent;
}

function transport(url, { headers, signal } = {}) {
  const dest = new URL(url);
  if (dest.protocol !== 'https:' || dest.username || dest.password || dest.port ||
      !(dest.hostname === 'twitcasting.tv' || dest.hostname.endsWith('.twitcasting.tv'))) {
    throw new Error('TwitCasting 返回了不支持的地址。');
  }
  const client = upstreamAgent();
  const timeout = AbortSignal.timeout(12000);
  return new Promise((resolve, reject) => {
    const request = https.get(dest, {
      agent: client, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'user-agent': UA, 'accept-encoding': 'identity', ...headers },
    }, response => {
      const incoming = new Headers();
      for (const [name, values] of Object.entries(response.headersDistinct)) {
        for (const value of values) incoming.append(name, value);
      }
      const status = response.statusCode;
      const empty = [204, 205, 304].includes(status);
      if (empty) response.resume();
      resolve(new Response(empty ? null : Readable.toWeb(response), { status, headers: incoming }));
    });
    request.on('error', () => reject(new Error('TwitCasting 网络请求失败，请检查网络和代理设置。')));
  });
}

// 公开直播的当前场次和可用清晰度。仅明确的布尔 false 可作为结束证据。
async function getLiveSource(uploaderId, request = transport) {
  if (typeof uploaderId !== 'string' || !UPLOADER.test(uploaderId)) throw new Error('TwitCasting 主播 ID 无效。');
  const url = new URL('https://twitcasting.tv/streamserver.php');
  url.search = new URLSearchParams({ target: uploaderId, mode: 'client', player: 'pc_web' });
  const response = await request(url.href);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`TwitCasting 查询失败（HTTP ${response.status}），无法确认直播状态。`);
  }
  let data;
  try { data = await response.json(); } catch { /* 非 JSON 不代表停播 */ }
  const movie = data?.movie;
  if (typeof movie?.live !== 'boolean' ||
      !(typeof movie.id === 'string' || Number.isSafeInteger(movie.id)) || !MOVIE_ID.test(String(movie.id))) {
    throw new Error('无法确认 TwitCasting 场次，请检查主播地址及直播是否公开。');
  }
  return { id: String(movie.id), live: movie.live, streams: data['tc-hls']?.streams || {} };
}

async function getLiveStatus(uploaderId) {
  const { id, live } = await getLiveSource(uploaderId);
  return { id, live };
}

module.exports = { getLiveSource, getLiveStatus, transport };
