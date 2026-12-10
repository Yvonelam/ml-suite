#!/usr/bin/env node
/**
 * probe-profit-save-ui.js —— 保存成本后，利润表到底会不会自己重算（界面级回归）
 *
 * 2026-12-10 用户反馈：「利润那里没有根据我保存的数据进行计算」。
 * 根因两条：① 服务端缓存没被清（已由 probe-profit-save-cache.js 覆盖）；
 *          ② 前端点了保存只改状态行，屏幕上还是上一次的表 → 看着就像没生效。
 *
 * 这个探针**不改任何数据**：点保存时输入框里的值就是当前已保存的值，PUT 一遍等于原样写回。
 * 断言：
 *   1) 先在利润表查出数据（记下 lastProfitOrderData.updatedAt）
 *   2) 去成本页点「保存成本与头程」
 *   3) 状态行要说明正在重算；随后 lastProfitOrderData.updatedAt 必须变大（表真的重查了）
 *   4) 表格重新出现数据行
 *
 * 前置：本地服务在跑。用法：node probe-profit-save-ui.js
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const HOST = 'http://127.0.0.1:' + PORT;
const DBG = 9371;

const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(p => { try { return p && fs.existsSync(p); } catch (e) { return false; } });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });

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
  const ck = await login();
  const dir = require('./cdp-tmp').profileDir('ml-saveui-');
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
      if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; errors.push(String((d.exception && d.exception.description) || d.text || '').split('\n')[0].slice(0, 160)); }
    });

    await send('Page.enable'); await send('Runtime.enable');
    await send('Network.enable');
    await send('Network.setCookie', { name: 'ml_session', value: ck, url: HOST + '/', path: '/' });
    await send('Network.disable');

    await send('Page.navigate', { url: HOST + '/index.html#profit' });
    await sleep(2500);

    // 1) 切到「按订单计算利润」，选今天，查询
    await ev("document.querySelector('#profitSubTabs button[data-p=\"orders\"]').click()");
    // 直接把区间设成最近 7 天：单天有可能一单都没有，7 天必定有数据，断言才有意义
    await ev(`(()=>{
      const d=new Date(),p=(n)=>{const x=new Date(d.getTime()-n*86400000);return new Date(x.getTime()-x.getTimezoneOffset()*60000).toISOString().slice(0,10)};
      const f=document.querySelector('#profitOrderFrom'),t=document.querySelector('#profitOrderTo');
      f.value=p(6);t.value=p(0);f.dispatchEvent(new Event('change'));t.dispatchEvent(new Event('change'));
      return f.value+'~'+t.value;
    })()`);
    await sleep(300);
    await ev("document.querySelector('#profitOrderApply').click()");

    let rows = 0, up1 = 0;
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      const st = await ev("JSON.stringify({rows:document.querySelectorAll('#profitOrderRows tr').length,up:(typeof lastProfitOrderData!=='undefined'&&lastProfitOrderData?lastProfitOrderData.updatedAt:0),txt:(document.querySelector('#profitOrderStatus')||{}).textContent||''})");
      const o = JSON.parse(st);
      rows = o.rows; up1 = o.up;
      if (rows > 1 && up1) break;
    }
    ok(rows > 1 && up1 > 0, '利润表已查出数据（' + rows + ' 行）', 'rows=' + rows + ' updatedAt=' + up1);
    if (!up1) { console.log('  ⚠ 今天没有订单，无法验证重算行为（换个有单的日期再跑）'); return; }

    // 2) 切到成本页并保存（值不变，等于原样写回）
    await ev("document.querySelector('#profitSubTabs button[data-p=\"costs\"]').click()");
    let inputs = 0;
    for (let i = 0; i < 40; i++) { await sleep(500); inputs = await ev("document.querySelectorAll('#profitRows .profit-input').length"); if (inputs > 0) break; }
    ok(inputs > 0, '成本页列出 ' + inputs + ' 个输入框', String(inputs));

    await ev("document.querySelector('#profitSave').click()");

    // 3) 状态行应提示重算；updatedAt 必须变大
    let saidRecalc = false, up2 = 0, rows2 = 0;
    for (let i = 0; i < 120; i++) {
      await sleep(1000);
      const st = await ev("JSON.stringify({rows:document.querySelectorAll('#profitOrderRows tr').length,up:(typeof lastProfitOrderData!=='undefined'&&lastProfitOrderData?lastProfitOrderData.updatedAt:0),txt:(document.querySelector('#profitStatus')||{}).textContent||''})");
      const o = JSON.parse(st);
      if (/重算/.test(o.txt)) saidRecalc = true;
      up2 = o.up; rows2 = o.rows;
      if (up2 > up1 && rows2 > 1) break;
    }
    ok(saidRecalc, '保存后的状态行说明了「正在按新成本重算」');
    ok(up2 > up1, '利润表被真的重查了（updatedAt ' + up1 + ' → ' + up2 + '）');
    ok(rows2 > 1, '重算后表格仍有数据（' + rows2 + ' 行）');

    ok(errors.length === 0, '页面无脚本异常', errors.slice(0, 2).join(' | '));
    console.log('\n' + (fail === 0 ? '全部通过' : '有失败') + '：' + pass + ' 通过 / ' + fail + ' 失败');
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
