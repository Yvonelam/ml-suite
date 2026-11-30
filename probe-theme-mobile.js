#!/usr/bin/env node
/**
 * 手机端「美术风格」入口（账户下拉里那一项）实测
 *
 * 背景：手机上侧边栏是收起的，点 Logo 换皮肤这条路走不通 —— 所以账户下拉里多了一项
 * 「美术风格」。这个探针专门验它：
 *   ① 账户菜单里有这一项，且在「退出账户」之前
 *   ② 点它之后账户菜单收起、风格面板弹出，并且**面板完整落在视口内**（不会被顶出屏幕）
 *   ③ 面板贴在账户按钮下方（横向与按钮有交集，纵向挨着）
 *   ④ 选一套皮肤 → data-theme 变了、面板收起、localStorage 记住
 *   ⑤ 刷新后仍是这套（提前注入脚本在首屏就生效，不闪）
 *   ⑥ 全程无 console 报错
 *
 * 用法：node probe-theme-mobile.js
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const DBG = 9392;
const API = Number(process.env.PORT || 3000);
const HOST = 'http://127.0.0.1:' + API;
const dev = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'dev-login.json'), 'utf8'));
const NAME = { classic: '经典深色', mist: '柔雾玻璃', glass: '彩色毛玻璃', gold: '典藏金', motion: '动态玻璃' };
const VW = 430, VH = 932;   // iPhone 15 Pro Max 的 CSS 像素

function login() {
  const body = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: API, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { const sc = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); sc ? res(decodeURIComponent(sc.split(';')[0].slice(11))) : rej(new Error(d)); }); });
    r.on('error', rej); r.write(body); r.end();
  });
}
const BROWSERS = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(p => { try { return p && fs.existsSync(p); } catch (e) { return false; } });
const browser = BROWSERS[0];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });

let pass = 0, fail = 0;
const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + (extra !== undefined ? ' → ' + JSON.stringify(extra).slice(0, 300) : '')); } };

(async () => {
  const ck = await login();
  const dir = require('./cdp-tmp').profileDir('ml-thm-');
  const outDir = path.join(__dirname, 'probe-out');
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { }
  const child = spawn(browser, ['--headless=new', '--remote-debugging-port=' + DBG, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--window-size=' + VW + ',' + VH, '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let ws = null, id = 0; const pending = new Map();
  const errors = [];
  const send = (m, p = {}) => { const n = ++id; ws.send(JSON.stringify({ id: n, method: m, params: p })); return new Promise((res, rej) => { pending.set(n, { res, rej }); setTimeout(() => { if (pending.has(n)) { pending.delete(n); rej(new Error(m + ' timeout')); } }, 60000); }); };
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) { console.log('  ⚠ 页面求值报错：' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || '').split('\n')[0].slice(0, 200)); return undefined; } return r.result.value; };

  const boot = async () => {
    await send('Runtime.enable'); await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: 2, mobile: true });
    await send('Network.setCookie', { name: 'ml_session', value: ck, url: HOST + '/', path: '/' });
    await send('Page.navigate', { url: HOST + '/index.html' });
    for (let i = 0; i < 80; i++) { await sleep(300); if (await ev('document.title||""')) break; }
    for (let i = 0; i < 40; i++) { const g = await ev("(function(){var s=document.getElementById('splash');if(!s)return true;if(s.classList.contains('leave'))return true;try{s.style.setProperty('display','none','important')}catch(e){}return false})()"); if (g) break; await sleep(250); }
    await ev("(function(){var st=document.createElement('style');st.textContent='*,*::before,*::after{transition:none!important;animation:none!important}';document.head.appendChild(st);return 1})()");
    await sleep(500);
  };

  try {
    let t = null;
    for (let i = 0; i < 80; i++) { try { const l = await getJson('http://127.0.0.1:' + DBG + '/json/list'); t = l.find(x => x.type === 'page'); if (t) break; } catch (e) { } await sleep(250); }
    if (!t) throw new Error('浏览器没起来');
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws'))); });
    ws.addEventListener('message', e => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); return; }
      if (m.method === 'Runtime.exceptionThrown') errors.push((m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text || '').split('\n')[0]);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 160));
    });
    await boot();

    console.log('\n— 1. 入口在账户下拉里 —');
    const vis = await ev("(function(){var b=document.getElementById('accountToggle');return !!b && getComputedStyle(b).display!=='none'})()");
    ok(vis === true, '手机端能看到账户头像按钮', vis);
    await ev("document.getElementById('accountToggle').click()");
    await sleep(300);
    const menu = JSON.parse(await ev(`JSON.stringify((function(){
      var m=document.getElementById('accountMenu');
      var items=[].map.call(m.querySelectorAll('.account-menu-item'),function(b){return {id:b.id,text:b.textContent.trim(),vis:getComputedStyle(b).display!=='none'}});
      return {open:!m.hidden, items:items};
    })())`) || '{}');
    ok(menu.open === true, '点头像弹出账户菜单', menu.open);
    const themeItem = (menu.items || []).find(x => x.id === 'accountTheme');
    ok(!!themeItem && themeItem.vis, '账户菜单里有「美术风格」项', themeItem);
    ok(!!themeItem && /美术风格/.test(themeItem.text), '文案是「美术风格」', themeItem && themeItem.text);
    const order = (menu.items || []).map(x => x.id);
    ok(order.indexOf('accountTheme') > -1 && order.indexOf('accountTheme') < order.indexOf('accountLogout'), '排在「退出账户」之前', order);
    await send('Page.captureScreenshot', { format: 'png' }).then(async s => { fs.writeFileSync(path.join(outDir, 'theme-mobile-account.png'), Buffer.from(s.data, 'base64')); console.log('  📷 ' + path.join(outDir, 'theme-mobile-account.png')); });

    console.log('\n— 2. 点它 → 风格面板弹出并贴边 —');
    await ev("document.getElementById('accountTheme').click()");
    await sleep(320);
    const st = JSON.parse(await ev(`JSON.stringify((function(){
      var tm=document.getElementById('themeMenu'), am=document.getElementById('accountMenu');
      var tr=tm.getBoundingClientRect(), ar=document.getElementById('accountToggle').getBoundingClientRect();
      return {themeOpen:!tm.hidden, accountOpen:!am.hidden,
              rect:{l:Math.round(tr.left),t:Math.round(tr.top),r:Math.round(tr.right),b:Math.round(tr.bottom),w:Math.round(tr.width),h:Math.round(tr.height)},
              acc:{l:Math.round(ar.left),t:Math.round(ar.top),r:Math.round(ar.right),b:Math.round(ar.bottom)},
              vw:innerWidth, vh:innerHeight, items:tm.querySelectorAll('.theme-item').length};
    })())`) || '{}');
    ok(st.themeOpen === true, '风格面板已弹出', st.themeOpen);
    ok(st.accountOpen === false, '账户菜单同时收起（不会两个面板叠一起）', st.accountOpen);
    ok(st.items === 5, '五套风格都在面板里', st.items);
    const r = st.rect || {}, vw = st.vw, vh = st.vh;
    ok(r.l >= 0 && r.t >= 0 && r.r <= vw && r.b <= vh, '面板完整落在屏幕内（' + r.w + '×' + r.h + ' @ ' + r.l + ',' + r.t + '，屏 ' + vw + '×' + vh + '）', r);
    ok(r.r <= vw && r.l >= 0, '右边也没越界', r);
    const acc = st.acc || {};
    ok(r.t >= acc.b - 2, '面板在账户按钮下方（不遮住头像）', { menuTop: r.t, btnBottom: acc.b });
    ok(r.t - acc.b <= 24, '贴着按钮，没有飘到屏幕中间', { gap: r.t - acc.b });
    ok(r.l < acc.r && r.r > acc.l, '横向对着账户按钮那一列', { menu: [r.l, r.r], acc: [acc.l, acc.r] });
    await send('Page.captureScreenshot', { format: 'png' }).then(async s => { fs.writeFileSync(path.join(outDir, 'theme-mobile-menu.png'), Buffer.from(s.data, 'base64')); console.log('  📷 ' + path.join(outDir, 'theme-mobile-menu.png')); });

    console.log('\n— 3. 选一套皮肤，立即生效 —');
    await ev("document.querySelector('.theme-item[data-t=\"mist\"]').click()");
    await sleep(360);
    const after = JSON.parse(await ev(`JSON.stringify({theme:document.documentElement.dataset.theme,
      menuHidden:document.getElementById('themeMenu').hidden,
      mistDisabled:document.getElementById('themeMist').disabled,
      stored:localStorage.getItem('mlsuiteTheme')})`) || '{}');
    ok(after.theme === 'mist', 'html[data-theme] = mist', after.theme);
    ok(after.mistDisabled === false, '柔雾玻璃样式表已启用', after.mistDisabled);
    ok(after.menuHidden === true, '选完面板自动收起', after.menuHidden);
    ok(after.stored === 'mist', '选择记进 localStorage', after.stored);

    console.log('\n— 4. 刷新后保持 —');
    await send('Page.reload', { ignoreCache: false });
    for (let i = 0; i < 80; i++) { await sleep(300); if (await ev('document.title||""')) break; }
    await ev("(function(){var s=document.getElementById('splash');if(s)s.style.setProperty('display','none','important')})()");
    await sleep(400);
    const kept = await ev("document.documentElement.dataset.theme");
    ok(kept === 'mist', '刷新后仍是「' + NAME.mist + '」', kept);
    await ev("document.getElementById('accountToggle').click()");
    await sleep(250);
    await ev("document.getElementById('accountTheme').click()");
    await sleep(300);
    const checked = await ev("(function(){var b=document.querySelector('.theme-item[data-t=\"mist\"]');return b?b.classList.contains('on'):null})()");
    ok(checked === true, '面板里当前那套打了勾', checked);

    console.log('\n— 5. 控制台 —');
    const real = errors.filter(e => e && !/favicon/i.test(e));
    ok(real.length === 0, '无 console 报错', real.slice(0, 3));
  } catch (e) {
    fail++;
    console.log('  ✗ 异常：' + e.message);
  } finally {
    try { ws && ws.close(); } catch (e) { }
    try { child.kill(); } catch (e) { }
  }
  console.log('\n================ 结果：' + pass + ' 通过 / ' + fail + ' 失败 ================');
  if (fail) process.exitCode = 1;
})();
