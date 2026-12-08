/* 临时：利润页顶部 + 成本页（跑完即删） */
'use strict';
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), path = require('path');
const DBG = 9427, HOST = 'http://127.0.0.1:3000';
const dev = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data/dev-login.json'), 'utf8'));
const B = ['C:/Program Files/Google/Chrome/Application/chrome.exe'].filter(p => { try { return fs.existsSync(p); } catch (e) { return false; } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });
const login = () => new Promise((res, rej) => {
  const b = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  const r = http.request({ host: '127.0.0.1', port: 3000, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': b.length } },
    s => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('login')); }); });
  r.on('error', rej); r.write(b); r.end();
});
(async () => {
  const ck = await login();
  const dir = require('./cdp-tmp').profileDir('ml-shot-cost2-');
  const child = spawn(B[0], ['--headless=new', '--remote-debugging-port=' + DBG, '--no-first-run', '--no-proxy-server', '--hide-scrollbars', '--window-size=1560,1200', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let ws = null, id = 0; const pending = new Map();
  const send = (m, p) => { const n = ++id; ws.send(JSON.stringify({ id: n, method: m, params: p })); return new Promise((res, rej) => { pending.set(n, { res, rej }); setTimeout(() => { if (pending.has(n)) { pending.delete(n); rej(new Error(m + ' timeout')); } }, 90000); }); };
  const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;
  try {
    let t = null;
    for (let i = 0; i < 80; i++) { try { const l = await getJson('http://127.0.0.1:' + DBG + '/json/list'); t = l.find(x => x.type === 'page'); if (t) break; } catch (e) { } await sleep(250); }
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws'))); });
    ws.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } });
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1560, height: 1200, deviceScaleFactor: 1, mobile: false });
    await send('Network.setCookie', { name: 'ml_session', value: ck, url: HOST + '/', path: '/' });
    await send('Network.disable');
    await send('Page.navigate', { url: HOST + '/index.html#profit' });
    for (let i = 0; i < 60; i++) { await sleep(300); if (await ev('document.title||""')) break; }
    for (let i = 0; i < 40; i++) { await ev("(function(){var a=document.querySelector('nav a[data-go=\"profit\"]');if(a)a.click();var s=document.getElementById('splash');if(s)s.style.setProperty('display','none','important');return true})()"); await sleep(300); if (await ev("(function(){var v=document.getElementById('v-profit');return !!v&&getComputedStyle(v).display!=='none'})()")) break; }
    await sleep(1500);
    const top = await ev(`(function(){return {old:!!document.getElementById('profitCalculate'),apply:(document.getElementById('profitOrderApply')||{}).textContent}})()`);
    console.log('top', JSON.stringify(top));
    let s1 = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join('probe-out', 'profit-top2.png'), Buffer.from(s1.data, 'base64'));
    await ev("(function(){var b=document.querySelector('#profitSubTabs button[data-p=\"costs\"]');if(b)b.click();return true})()");
    await sleep(3000);
    const costs = await ev(`(function(){var rows=document.querySelectorAll('#profitRows tr.profit-product, #profitRows tr');var inputs=document.querySelectorAll('#profitRows input.profit-input').length;return {rows:rows.length,inputs:inputs,status:(document.getElementById('profitStatus')||{}).textContent,calcBtn:!!document.getElementById('profitCalcListings')}})()`);
    console.log('costs', JSON.stringify(costs));
    let s2 = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join('probe-out', 'profit-costs2.png'), Buffer.from(s2.data, 'base64'));
    console.log('shots ok');
  } catch (e) { console.error('ERR', e.message); }
  finally { try { ws && ws.close(); } catch (e) { } try { child.kill(); } catch (e) { } }
})();
