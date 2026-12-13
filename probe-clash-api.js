#!/usr/bin/env node
/**
 * 诊断 Clash(mihomo) 状态并可在必要时切换出站模式。
 * 只读为主：不带参数时打印 version / configs / proxies 摘要。
 * 用法：node probe-clash-api.js [set-direct|set-rule]
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const VERGE_DIR = path.join(process.env.APPDATA || '', 'io.github.clash-verge-rev.clash-verge-rev');
function findPipe() {
  try {
    const y = fs.readFileSync(path.join(VERGE_DIR, 'clash-verge.yaml'), 'utf8');
    const m = y.match(/^external-controller-pipe:\s*(.+)$/m);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  } catch (e) { }
  return '';
}

// 配置文件里写的是 sidecar-release，但实际服务进程用的是 production-… 变体，
// 所以两种都试一遍，谁通谁用。
const HASH = 'b9717dcdf6eddd0f8782d713fa77db68eb0345a06db7878f0e29158edbafe863';
const PIPE_CANDIDATES = [
  findPipe(),
  '\\\\.\\pipe\\verge-mihomo-production-' + HASH,
  '\\\\.\\pipe\\verge-mihomo-sidecar-release-' + HASH,
].filter(Boolean);
let PIPE = '';

function api(method, p, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({
      socketPath: PIPE, path: p, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ code: res.statusCode, body: d }));
    });
    r.on('error', (e) => resolve({ code: 0, body: e.code || e.message }));
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  const cmd = process.argv[2] || '';
  let v = { code: 0, body: '' };
  for (const p of PIPE_CANDIDATES) {
    PIPE = p;
    v = await api('GET', '/version');
    if (v.code === 200) break;
  }
  if (v.code !== 200) { console.error('Clash API 不可用:', v.body); process.exit(1); }
  console.log('pipe :', PIPE);
  console.log('版本 :', v.code, v.body.slice(0, 120));

  const c = await api('GET', '/configs');
  let cfg = {};
  try { cfg = JSON.parse(c.body); } catch (e) { }
  console.log('模式 :', cfg.mode, '| tun:', cfg.tun && cfg.tun.enable, '| mixed-port:', cfg['mixed-port']);

  const p = await api('GET', '/proxies');
  let px = {};
  try { px = (JSON.parse(p.body) || {}).proxies || {}; } catch (e) { }
  const groups = Object.entries(px).filter(([, x]) => x && Array.isArray(x.all) && x.all.length);
  console.log('代理组:', groups.map(([k, x]) => k + '(' + (x.now || '-') + ')').slice(0, 6).join(' · '));

  // 测当前选中节点与 GLOBAL 的延迟（真实探测，能看到节点是不是全挂）
  const testTarget = await api('GET', '/proxies/' + encodeURIComponent('GLOBAL') + '/delay?timeout=5000&url=' + encodeURIComponent('https://www.gstatic.com/generate_204'));
  console.log('GLOBAL 延迟:', testTarget.code, testTarget.body.slice(0, 80));

  if (cmd === 'set-direct' || cmd === 'set-rule') {
    const mode = cmd === 'set-direct' ? 'direct' : 'rule';
    const r = await api('PATCH', '/configs', { mode });
    console.log('\n切换模式 →', mode, ':', r.code, r.body.slice(0, 100));
  }
})();
