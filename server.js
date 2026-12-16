#!/usr/bin/env node
'use strict';

/**
 * PureYTB 控制服务
 *  - 给 OBS 浏览器源提供播放页面（同一个地址，永不改变）
 *  - 通过命令行 / HTTP 接口切换直播目标，页面通过 SSE 立即换台，无需刷新 OBS
 *
 * 用法: node server.js [--port 8765]
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const YT = require('./lib/yt');
const { createMonitor } = require('./lib/auto-stop');
const { requestPending } = require('./lib/bridge');

const ROOT = __dirname;
const INDEX_FILE = path.join(ROOT, 'index.html');
const STATE_FILE = path.join(ROOT, 'state.json');
const HOST = '127.0.0.1';
const APP_NAME = 'PureYTB';
const FOLLOW_MS = 45 * 1000; // 绑定频道时，多久检查一次是否开播/换台

const argv = process.argv.slice(2);
function argValue(flag) {
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  return null;
}
const PORT = Number(argValue('--port') || argValue('-p') || process.env.PUREYTB_PORT || 8765);

const EMPTY_STATE = {
  kind: 'none', // none | video | channel
  id: null, // 当前播放的视频 ID
  channelUrl: null,
  handle: null,
  title: null,
  author: null,
  live: false,
  follow: false,
  input: null,
  note: null,
  updatedAt: null,
};

let state = loadState();
const monitor = createMonitor({ port: PORT, getState: () => state, clear: () => clearTarget(true), log });
const sseClients = new Set();
// 只存放当前目标的 OBS 播放回执，不持久化，也不提供任何推流接口。
const playback = new Map();
let ticking = false;

// ---------------------------------------------------------------- 状态

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && typeof raw === 'object') return { ...EMPTY_STATE, ...raw };
  } catch {
    /* 首次运行或文件损坏 */
  }
  return { ...EMPTY_STATE };
}

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  } catch (err) {
    log('保存 state.json 失败:', err.message);
  }
}

function applyState(patch, autoClear = false) {
  if (!autoClear) {
    if (monitor.stopping) throw new Error('正在确认自动下播结果，请稍后再切换播放目标。');
    if (requestPending('resize')) throw new Error('OBS 正在切换分辨率，请稍后再切换播放目标。');
    monitor.cancel();
  }
  playback.clear();
  state = { ...state, ...patch, updatedAt: new Date().toISOString() };
  saveState();
  broadcast({ type: 'target', state });
  return state;
}

function broadcast(payload) {
  const chunk = 'data: ' + JSON.stringify(payload) + '\n\n';
  for (const res of sseClients) {
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  }
}

function log(...args) {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[${t}]`, ...args);
}

// ---------------------------------------------------------------- 切换逻辑

/** 切换目标；返回 { code, body } */
async function setTarget(rawInput) {
  let input = rawInput;
  if (input && typeof input === 'object') input = input.target ?? input.url ?? input.v ?? input.id ?? '';
  input = String(input == null ? '' : input);

  const target = YT.parseTarget(input);
  if (!target) {
    return {
      code: 400,
      body: { ok: false, error: '无法识别的目标，支持视频 ID / watch 链接 / youtu.be / live / @频道 等', input },
    };
  }

  // 命令行已从 yt-dlp 得到准确的 ID 和元数据，避免频道二次解析到另一场直播。
  const probe = rawInput?.probe;
  const known = typeof probe?.id === 'string' && YT.ID_RE.test(probe.id) &&
    (target.kind === 'channel' || probe.id === target.id);
  const info = known ? {
    title: typeof probe.title === 'string' ? probe.title : null,
    author: typeof probe.channel === 'string' ? probe.channel : null,
  } : null;
  if (target.kind === 'video') {
    const meta = info || await YT.fetchVideoMeta(target.id);
    const next = applyState({
      kind: 'video',
      id: target.id,
      channelUrl: null,
      handle: null,
      title: meta ? meta.title : null,
      author: meta ? meta.author : null,
      live: true,
      follow: false,
      input: input.trim(),
      note: null,
    });
    log('切换 ->', target.id, meta && meta.title ? `《${meta.title}》` : '');
    return { code: 200, body: { ok: true, state: next } };
  }

  // 频道：解析当前直播
  const resolved = known ? { ok: true, id: probe.id } : await YT.resolveChannelLive(target.channelUrl);
  let note = null;
  if (!resolved.ok) note = resolved.reason || '解析失败';
  else if (!resolved.id) note = '该频道当前没有直播，开播后会自动切过去';

  const meta = info || (resolved.id ? await YT.fetchVideoMeta(resolved.id) : null);
  const next = applyState({
    kind: 'channel',
    id: resolved.id || null,
    channelUrl: target.channelUrl,
    handle: target.handle,
    title: meta ? meta.title : null,
    author: meta ? meta.author : target.handle,
    live: Boolean(resolved.id),
    follow: true,
    input: input.trim(),
    note,
  });
  log('绑定频道 ->', target.channelUrl, resolved.id ? `(直播中: ${resolved.id})` : '(未开播)');
  return { code: 200, body: { ok: true, state: next, resolve: resolved } };
}

function clearTarget(autoClear = false) {
  const next = applyState({ ...EMPTY_STATE, note: null }, autoClear);
  log('已关闭画面');
  return next;
}

/** 定时检查绑定的频道 */
async function tickFollow() {
  // 自动下播绑定用户选中的单场直播。频道页临时查不到直播时，仍按原 ID 核实。
  if (ticking || monitor.status.enabled || requestPending('resize')) return;
  if (state.kind !== 'channel' || !state.channelUrl || !state.follow) return;
  ticking = true;
  const original = state;
  try {
    const r = await YT.resolveChannelLive(state.channelUrl, { timeout: 15000 });
    if (!r.ok || original !== state || monitor.status.enabled) return;
    if (r.id === state.id) {
      if (r.id && !state.live) applyState({ live: true, note: null });
      return;
    }
    if (r.id) {
      const meta = await YT.fetchVideoMeta(r.id, { timeout: 4000 });
      if (original !== state || monitor.status.enabled) return;
      applyState({
        id: r.id,
        live: true,
        note: null,
        title: meta ? meta.title : null,
        author: meta ? meta.author : state.author,
      });
      log('频道开播/换台 ->', r.id, meta && meta.title ? `《${meta.title}》` : '');
    } else if (state.live) {
      // 直播结束：保留最后画面，等下一次开播
      applyState({ live: false, note: '直播已结束，等待下一次开播' });
      log('频道直播结束');
    }
  } catch (err) {
    log('跟随检查失败:', err.message);
  } finally {
    ticking = false;
  }
}

// ---------------------------------------------------------------- HTTP

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  cors(res);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 请求体既接受纯文本，也接受 {"target": "..."} */
function bodyToInput(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      return j;
    } catch {
      return s;
    }
  }
  return s;
}

function sseHandler(req, res) {
  cors(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  res.write('data: ' + JSON.stringify({ type: 'target', state }) + '\n\n');
  sseClients.add(res);

  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* 下一次清理 */
    }
  }, 20000);

  const cleanup = () => {
    clearInterval(ping);
    sseClients.delete(res);
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
}

async function serveIndex(res, method) {
  try {
    const html = await fsp.readFile(INDEX_FILE);
    cors(res);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.length,
    });
    if (method === 'HEAD') res.end();
    else res.end(html);
  } catch (err) {
    sendJson(res, 500, { ok: false, error: '读取 index.html 失败: ' + err.message });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  const p = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'OPTIONS') {
      cors(res);
      res.writeHead(204).end();
      return;
    }

    if (p === '/' || p === '/index.html' || p === '/player') {
      return serveIndex(res, req.method);
    }

    if (p === '/favicon.ico') {
      cors(res);
      res.writeHead(204).end();
      return;
    }

    if (p === '/api/health') {
      return sendJson(res, 200, {
        ok: true, app: APP_NAME, port: PORT, targets: sseClients.size, playback: true,
        serverId: monitor.serverId, autoStop: monitor.status,
      });
    }

    if (p === '/api/state') {
      return sendJson(res, 200, state);
    }

    if (p === '/api/playback') {
      if (req.method === 'POST') {
        if (![`http://${HOST}:${PORT}`, `http://localhost:${PORT}`].includes(req.headers.origin)) {
          return sendJson(res, 403, { ok: false });
        }
        const report = JSON.parse(await readBody(req, 1024));
        if (state.id && report.id === state.id && report.updatedAt === state.updatedAt &&
            ['1920x1080', '1080x1920'].includes(report.size)) {
          playback.set(report.size, { playing: report.playing === true, error: Number(report.error) || 0, at: Date.now() });
        }
      }
      const report = playback.get(url.searchParams.get('size'));
      return sendJson(res, 200, {
        id: state.id, updatedAt: state.updatedAt,
        ...(report && Date.now() - report.at < 3000 ? report : {}),
      });
    }

    if (p === '/api/events') {
      return sseHandler(req, res);
    }

    if (p === '/api/target') {
      if (req.method === 'POST' || req.method === 'PUT') {
        const result = await setTarget(bodyToInput(await readBody(req)));
        return sendJson(res, result.code, result.body);
      }
      const v = url.searchParams.get('v') || url.searchParams.get('url') || url.searchParams.get('target');
      if (!v) return sendJson(res, 400, { ok: false, error: '缺少参数，例如 /api/target?v=VIDEO_ID' });
      const result = await setTarget(v);
      return sendJson(res, result.code, result.body);
    }

    // curl 友好的别名
    if (p === '/api/set') {
      const v = url.searchParams.get('v') || url.searchParams.get('url') || url.searchParams.get('target');
      if (!v) return sendJson(res, 400, { ok: false, error: '缺少参数，例如 /api/set?v=VIDEO_ID' });
      const result = await setTarget(v);
      return sendJson(res, result.code, result.body);
    }

    if (p === '/api/off' || p === '/api/clear') {
      return sendJson(res, 200, { ok: true, state: clearTarget() });
    }

    if (p === '/api/shutdown') {
      if (monitor.stopping || requestPending('resize')) {
        return sendJson(res, 409, { ok: false, error: '正在调整 OBS 输出或确认下播，请稍后再试。' });
      }
      monitor.cancel();
      sendJson(res, 200, { ok: true, message: '控制服务已停止' });
      log('收到停止指令，服务退出');
      setTimeout(() => process.exit(0), 150).unref();
      return;
    }

    if (p === '/api/resolve') {
      const q = url.searchParams.get('q') || url.searchParams.get('target') || '';
      const target = YT.parseTarget(q);
      if (!target) return sendJson(res, 400, { ok: false, error: '无法识别', input: q });
      if (target.kind === 'video') return sendJson(res, 200, { ok: true, target });
      const resolved = await YT.resolveChannelLive(target.channelUrl);
      return sendJson(res, 200, { ok: true, target, resolve: resolved });
    }

    sendJson(res, 404, { ok: false, error: '未找到: ' + p });
  } catch (err) {
    log('请求出错:', err && err.stack ? err.stack : err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    else res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n端口 ${PORT} 已被占用。`);
    console.error(`可能控制服务已经在运行了（这通常没问题），或换个端口: node server.js --port 8766\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  const base = `http://${HOST}:${PORT}`;
  log(`PureYTB 控制服务已启动: ${base}/`);
  log(`OBS 浏览器源地址: ${base}/`);
  if (state.id) {
    log(`当前目标: ${state.id}${state.title ? ` 《${state.title}》` : ''}${state.kind === 'channel' ? '（跟随频道）' : ''}`);
  } else if (state.kind === 'channel') {
    log(`当前目标: 频道 ${state.channelUrl}（等待开播）`);
  } else {
    log('当前还没有设定直播目标');
  }
  log('切换: ytl <直播链接或视频ID>   关闭: ytl off   状态: ytl status');
});

setInterval(tickFollow, FOLLOW_MS).unref();
setInterval(() => monitor.tick().catch(error => log('自动下播监测失败', error.message)), 500).unref();
if (state.kind === 'channel') setTimeout(tickFollow, 3000).unref();
