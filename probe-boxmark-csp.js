#!/usr/bin/env node
/**
 * probe-boxmark-csp.js —— 箱唛视图在「带 CSP 的页面上」还画得出来吗
 *
 * 为什么专门做这个探针：2026-12-09 加了 CSP，而箱唛视图是用 pdf.js 渲染 PDF 页面的，
 * pdf.js 渲染字形时会 `new Function(...)` —— CSP 少了 'unsafe-eval' 就白屏。
 * 这种「安全加固把功能搞挂」的事，只有真丢一个 PDF 进去才看得出来。
 *
 * 做法：真 PDF（D:/Downloads 里那份）+ DOM.setFileInputFiles 塞进 #file，
 *       等 boxState.pages 出来，再核对画布真的画了东西、且页面没有报错。
 *
 * 用法：node probe-boxmark-csp.js [pdf路径]
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const HOST = 'http://127.0.0.1:' + PORT;
const DBG = 9369;
const PDF = process.argv[2] || 'D:/Downloads/Envio-83915643-Etiquetas-do-volumes_箱唛单页.pdf';

const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(p => { try { return p && fs.existsSync(p); } catch (e) { return false; } });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => {
  http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej);
});

function login() {
  const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'auth-data', 'dev-login.json'), 'utf8'));
  const body = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      s => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败')); }); });
    r.on('error', rej); r.write(body); r.end();
  });
}

let pass = 0, fail = 0;
const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + (extra ? '   → ' + extra : '')); } };

(async () => {
  if (!fs.existsSync(PDF)) { console.log('  ⚠ 找不到测试 PDF：' + PDF + '\n     用法：node probe-boxmark-csp.js <某个真实箱唛PDF>'); process.exit(2); }
  const ck = await login();
  const dir = require('./cdp-tmp').profileDir('ml-boxcsp-');
  const child = spawn(BROWSERS[0], ['--headless=new', '--remote-debugging-port=' + DBG, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--window-size=1440,1000', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });

  let ws = null, id = 0; const pending = new Map(); const errors = [];
  const send = (m, p = {}) => { const n = ++id; ws.send(JSON.stringify({ id: n, method: m, params: p })); return new Promise((res, rej) => pending.set(n, { res, rej })); };
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text || '').split('\n')[0]); return r.result.value; };

  try {
    let t = null;
    for (let i = 0; i < 80; i++) { try { const l = await getJson('http://127.0.0.1:' + DBG + '/json/list'); t = l.find(x => x.type === 'page'); if (t) break; } catch (e) { } await sleep(250); }
    if (!t) throw new Error('浏览器没起来');
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws 打不开'))); });
    ws.addEventListener('message', e => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); return; }
      if (m.method === 'Log.entryAdded' && m.params && m.params.entry && m.params.entry.level === 'error') errors.push(String(m.params.entry.text || '').slice(0, 200));
      if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; errors.push(String((d.exception && d.exception.description) || d.text || '').split('\n')[0].slice(0, 200)); }
    });

    await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable'); await send('Log.enable');
    await send('Network.enable');
    await send('Network.setCookie', { name: 'ml_session', value: ck, url: HOST + '/', path: '/' });
    await send('Network.disable');

    await send('Page.navigate', { url: HOST + '/index.html#box' });
    for (let i = 0; i < 60; i++) { await sleep(300); try { if (String(await ev('location.hash')) === '#box') break; } catch (e) { } }
    await sleep(1500);

    ok(true, '已用登录态打开发票/箱唛视图（#box）');

    // 页面里 eval 是否被 CSP 挡住（pdf.js 需要）
    const evalProbe = await ev("(()=>{try{const f=new Function('return 7');return f()===7?'eval-ok':'eval-weird'}catch(e){return 'eval-blocked:'+e.message.slice(0,60)}})()");
    ok(String(evalProbe).indexOf('eval-ok') === 0, "CSP 放行 new Function（pdf.js 需要）", String(evalProbe));

    // 真丢一个 PDF 进去
    const doc = await send('DOM.getDocument', { depth: -1 });
    const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file' });
    ok(!!q.nodeId, '找到文件输入框 #file', 'nodeId=' + q.nodeId);
    await send('DOM.setFileInputFiles', { files: [PDF], nodeId: q.nodeId });

    let pages = 0;
    for (let i = 0; i < 60; i++) {
      await sleep(400);
      // boxState 是顶层 const（脚本作用域），不走 window，直接按名字读
      try { pages = Number(await ev("(typeof boxState !== 'undefined' && boxState.pages) ? boxState.pages.length : -1")) || 0; } catch (e) { pages = 0; }
      if (pages > 0) break;
    }
    ok(pages > 0, 'PDF 解析出页面（' + pages + ' 页）', pages ? '' : '解析失败：' + errors.slice(-2).join(' | '));

    // 缩略画布是内存里的 canvas（boxState.pages[i].thumb），不是 DOM 节点 —— 直接读像素证明真渲染了
    const painted = await ev(`(()=>{
      const p = (typeof boxState !== 'undefined' && boxState.pages && boxState.pages[0]) || null;
      if (!p) return 'no-page';
      if (p.failed) return 'page-failed';
      const c = p.thumb;
      if (!c) return 'no-thumb';
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4 * 53) { if (d[i] < 245 || d[i+1] < 245 || d[i+2] < 245) dark++; }
      return c.width + 'x' + c.height + ':dark=' + dark;
    })()`);
    ok(/:dark=[1-9]/.test(String(painted)), '缩略画布上确实渲染出了内容（不是白板）', String(painted));

    const cspErr = errors.filter(e => /Content Security Policy|unsafe-eval|Refused to/i.test(e));
    ok(cspErr.length === 0, '没有 CSP 拦截报错', cspErr.slice(0, 2).join(' | '));

    console.log('\n' + (fail === 0 ? '全部通过' : '有失败') + '：' + pass + ' 通过 / ' + fail + ' 失败');
    if (errors.length) { console.log('  页面报错（前 5 条）：'); errors.slice(0, 5).forEach(e => console.log('    ⚠ ' + e)); }
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.log('\n  ✗ 探针异常：' + e.message);
    process.exitCode = 1;
  } finally {
    try { if (ws) ws.close(); } catch (e) { }
    try { child.kill(); } catch (e) { }
    await sleep(300);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
  }
})();
