'use strict';

const fs = require('node:fs');
const path = require('node:path');

function localSetting(name) {
  try {
    return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function probeProxy() {
  let value = (process.env.PUREYTB_PROXY ?? localSetting('.ytl-proxy')).trim();
  if (!value || value === 'system') return null;
  if (!value.includes('://')) value = 'http://' + value;
  let url;
  try { url = new URL(value); } catch { /* 统一报错，避免泄露代理凭据 */ }
  if (!url?.hostname || !['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
    throw new Error('代理地址无效，请检查 PUREYTB_PROXY 或 .ytl-proxy，例如 http://127.0.0.1:7897。');
  }
  return url;
}

module.exports = { localSetting, probeProxy };
