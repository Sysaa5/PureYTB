'use strict';

const SIZES = { 横屏: [1920, 1080], 竖屏: [1080, 1920] };

// 「横屏」「竖屏」仅表示用途，OBS 里的源名称可以任意设置。
function directionOf(input, base) {
  const s = input.inputSettings;
  if (input.inputKind !== 'browser_source' || s?.is_local_file || !s?.url) return;
  let url;
  try { url = new URL(s.url); } catch { return; }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  if (url.origin !== base || url.username || url.password || url.search || url.hash ||
      !['/', '/index.html', '/player'].includes(url.pathname.replace(/\/$/, '') || '/')) return;
  return Object.keys(SIZES).find(key => {
    const [width, height] = SIZES[key];
    return s.width === width && s.height === height;
  });
}

// 两个字幕浏览器源可以使用相同的 URL 和尺寸，只按明确的名称匹配。
function findSubtitles(items) {
  const wide = process.env.PUREYTB_SUBTITLE_LANDSCAPE || '横屏字幕';
  const tall = process.env.PUREYTB_SUBTITLE_PORTRAIT || '竖屏字幕';
  if (wide === tall) return {};
  const subtitles = {};
  for (const [direction, name] of Object.entries({ 横屏: wide, 竖屏: tall })) {
    const matches = items.filter(item => item.sourceName === name);
    if (matches.length === 1) subtitles[direction] = matches[0];
  }
  return subtitles;
}

async function inspect(call, base, preferred = process.env.PUREYTB_SCENE) {
  const { scenes, currentProgramSceneName } = await call('GetSceneList');
  const names = scenes.map(scene => scene.sceneName);
  if (preferred && !names.includes(preferred)) {
    throw new Error(`找不到 PUREYTB_SCENE 指定的「${preferred}」。可用场景：${names.join('、') || '无'}。`);
  }
  const cache = new Map();
  const matches = [];
  const details = [];
  for (const sceneName of preferred ? [preferred] : names) {
    const { sceneItems } = await call('GetSceneItemList', { sceneName });
    const candidates = { 横屏: [], 竖屏: [] };
    const otherBrowsers = [];
    for (const item of sceneItems) {
      if (item.isGroup || item.sourceType === 'OBS_SOURCE_TYPE_SCENE' ||
          (item.inputKind && item.inputKind !== 'browser_source')) continue;
      const inputName = item.sourceName;
      if (!cache.has(inputName)) {
        const input = await call('GetInputSettings', { inputName });
        cache.set(inputName, { direction: directionOf(input, base), browser: input.inputKind === 'browser_source' });
      }
      const { direction, browser } = cache.get(inputName);
      if (direction) candidates[direction].push(item);
      else if (browser) otherBrowsers.push(item);
    }
    const { 横屏, 竖屏 } = candidates;
    if (横屏.length === 1 && 竖屏.length === 1) {
      matches.push({ sceneName, sources: { 横屏: 横屏[0], 竖屏: 竖屏[0] }, subtitles: findSubtitles(otherBrowsers) });
    } else {
      details.push(`「${sceneName}」横屏 ${横屏.length} 个、竖屏 ${竖屏.length} 个`);
    }
  }
  if (matches.length === 1) return matches[0];
  if (!matches.length) {
    throw new Error(`未找到匹配的 OBS 浏览器源。请在同一场景直接放置各一个 ${base}/ 的 1920×1080 和 1080×1920 浏览器源。检查结果：${details.join('，') || '没有场景'}。`);
  }
  const current = matches.find(match => match.sceneName === currentProgramSceneName);
  if (current) return current;
  throw new Error(`多个场景符合要求：${matches.map(m => m.sceneName).join('、')}。请在 OBS 选中目标场景，或用 PUREYTB_SCENE 指定。`);
}

module.exports = { inspect, SIZES };
