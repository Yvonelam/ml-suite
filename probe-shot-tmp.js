/* 临时：把报告里的「系列利润明细」表截出来看排版（跑完即删） */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const DBG = 9397;
const BROWSERS = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(p => { try { return fs.existsSync(p); } catch (e) { return false; } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });
(async () => {
  const dir = require('./cdp-tmp').profileDir('ml-shot-');
  const child = spawn(BROWSERS[0], ['--headless=new', '--remote-debugging-port=' + DBG, '--no-first-run', '--no-proxy-server', '--hide-scrollbars', '--window-size=1700,1400', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let ws = null, id = 0; const pending = new Map();
  const send = (m, p = {}) => { const n = ++id; ws.send(JSON.stringify({ id: n, method: m, params: p })); return new Promise((res, rej) => { pending.set(n, { res, rej }); setTimeout(() => { if (pending.has(n)) { pending.delete(n); rej(new Error(m + ' timeout')); } }, 60000); }); };
  const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;
  try {
    let t = null;
    for (let i = 0; i < 80; i++) { try { const l = await getJson('http://127.0.0.1:' + DBG + '/json/list'); t = l.find(x => x.type === 'page'); if (t) break; } catch (e) { } await sleep(250); }
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws'))); });
    ws.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } });
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1700, height: 1400, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: 'file:///E:/ML-suite/probe-out/profit-report.html' });
    for (let i = 0; i < 40; i++) { await sleep(250); if (await ev('document.querySelectorAll("table").length>=2')) break; }
    const r = await ev("(function(){var t=document.querySelectorAll('table')[0];var b=t.getBoundingClientRect();return {x:b.x,y:b.y,w:b.width,h:b.height};})()");
    console.log('rect', JSON.stringify(r));
    const sh = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: Math.max(0, r.y - 10), width: Math.min(1700, r.w + 60), height: Math.min(1200, r.h + 80), scale: 1 } });
    const out = path.join(__dirname, 'probe-out', 'shot-series-table.png');
    fs.writeFileSync(out, Buffer.from(sh.data, 'base64'));
    console.log(out);
  } catch (e) { console.error('ERR', e.message); }
  finally { try { ws && ws.close(); } catch (e) { } try { child.kill(); } catch (e) { } }
})();
