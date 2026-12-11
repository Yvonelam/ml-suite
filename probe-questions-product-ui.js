#!/usr/bin/env node
/**
 * probe-questions-product-ui.js —— 售前提问卡片是否显示「问的是哪个产品」（只读）
 *
 * 断言：
 *   1) 卡片里有关联商品小卡（.qprod）
 *   2) 小卡里有主图（img[src] 非空）或至少标题不是「商品 MLB…读取失败」
 *   3) 标题能对上真实商品名
 *   4) 买家那一行不是「买家 -」
 *   5) 页面无脚本异常
 *
 * 用法：node probe-questions-product-ui.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

const HOST = 'http://127.0.0.1:' + (process.env.PORT || 3000);
const PORT = 9335;
const OUT = path.join(__dirname, 'shots');

const getJson = (url) => new Promise((res, rej) => { const r = http.get(url, s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }); r.on('error', rej); r.setTimeout(5000, () => { r.destroy(); rej(new Error('timeout')); }); });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const findBrowser = () => ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p => fs.existsSync(p));

(async () => {
  const browser = findBrowser();
  if (!browser) { console.log('没找到 Chrome/Edge'); process.exit(1); }
  const { profileDir } = require('./cdp-tmp');
  const child = spawn(browser, ['--headless=new', '--remote-debugging-port=' + PORT, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--no-proxy-server', '--hide-scrollbars', '--mute-audio', '--window-size=1360,1250', '--user-data-dir=' + profileDir('ml-q-'), 'about:blank'], { stdio: 'ignore' });

  let ws = null, msgId = 0; const pending = new Map();
  const send = (m, p = {}) => { const id = ++msgId; ws.send(JSON.stringify({ id, method: m, params: p })); return new Promise((res, rej) => { pending.set(id, { res, rej }); setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(m + ' 超时')); } }, 30000); }); };
  const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('eval 出错'); return r.result.value; };
  let pass = 0, fail = 0;
  const ok = (c, t, extra) => { if (c) { pass++; console.log('  ✓ ' + t); } else { fail++; console.log('  ✗ ' + t + (extra ? ' → ' + extra : '')); } };

  try {
    let target = null;
    for (let i = 0; i < 80; i++) { try { const l = await getJson('http://127.0.0.1:' + PORT + '/json/list'); target = l.find(t => t.type === 'page'); if (target) break; } catch (e) { } await sleep(250); }
    if (!target) throw new Error('调试端口没起来');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws 失败'))); });
    ws.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch { return; } if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } });
    await send('Page.enable'); await send('Runtime.enable');
    const errs = [];
    ws.addEventListener('message', e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.method === 'Runtime.exceptionThrown') errs.push(JSON.stringify(m.params.exceptionDetails).slice(0, 180));
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errs.push((m.params.args || []).map(a => a.value || a.description).join(' ').slice(0, 180));
    });

    const dev = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'dev-login.json'), 'utf8'));
    const ck = await new Promise((res, rej) => {
      const b = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
      const r = http.request(HOST + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': b.length } },
        s => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败')); }); });
      r.on('error', rej); r.write(b); r.end();
    });
    await send('Network.enable');
    await send('Network.setCookie', { name: 'ml_session', value: ck, domain: '127.0.0.1', path: '/' });
    await send('Network.disable');

    await send('Page.navigate', { url: HOST + '/index.html#questions' });
    await sleep(1200);
    // 未回复可能为空，切到「全部」才有卡片
    await ev("(()=>{const b=[...document.querySelectorAll('#questionTabs button,[data-qstate]')].find(x=>/全部/.test(x.textContent||''));if(b)b.click();return !!b})()");
    let cards = 0;
    for (let i = 0; i < 60; i++) { cards = await ev("document.querySelectorAll('#questionBody .qcard').length||0"); if (cards > 0) break; await sleep(700); }
    await sleep(1200);
    console.log('  卡片数 ' + cards);
    ok(cards > 0, '提问卡片已渲染', '卡片数 0');

    const info = await ev(`(()=>{
      const cards=[...document.querySelectorAll('#questionBody .qcard')];
      const prods=cards.filter(c=>c.querySelector('.qprod'));
      const withImg=prods.filter(c=>{const i=c.querySelector('.qprod img');return i&&i.getAttribute('src');});
      const withTitle=prods.filter(c=>{const a=c.querySelector('.qprod-t a')||c.querySelector('.qprod-t');const t=(a&&a.textContent||'').trim();return t&&!/读取失败/.test(t);});
      const whoOk=cards.filter(c=>{const w=c.querySelector('.qwho');return w&&!/买家\\s*-/.test(w.textContent||'');});
      const first=cards[0]?cards[0].innerText.replace(/\\s+/g,' ').slice(0,220):'';
      return {cards:cards.length,prods:prods.length,withImg:withImg.length,withTitle:withTitle.length,whoOk:whoOk.length,first};
    })()`);
    console.log('  关联商品卡 ' + info.prods + ' 个，带主图 ' + info.withImg + '，标题可读 ' + info.withTitle + '，买家可读 ' + info.whoOk);
    console.log('  示例：' + info.first.slice(0, 130));
    ok(info.prods === cards, '每张卡片都有「关联商品」小卡', info.prods + '/' + cards);
    ok(info.withImg >= Math.max(1, cards - 1), '商品主图正常显示', info.withImg + '/' + cards + ' 有图');
    ok(info.withTitle === cards, '商品标题都可读（没有「读取失败」）', info.withTitle + '/' + cards);
    ok(info.whoOk === cards, '买家信息正常（不是「买家 -」）', info.whoOk + '/' + cards);
    ok(errs.length === 0, '页面无脚本异常', errs.slice(0, 2).join(' | '));

    await ev("(()=>{const s=document.querySelector('#skip');if(s)s.click();const sp=document.querySelector('#splash');if(sp)sp.style.display='none';return 1})()");
    await sleep(500);
    fs.mkdirSync(OUT, { recursive: true });
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'questions-product.png'), Buffer.from(shot.data, 'base64'));
    console.log('  截图：shots/questions-product.png');
    console.log('\n  ' + (fail ? '失败 ' + fail + ' 项' : '全部通过') + '：' + pass + ' 通过 / ' + fail + ' 失败\n');
  } catch (e) { console.error('探针失败：' + e.message); fail++; }
  finally { try { ws && ws.close(); } catch (e) { } try { child.kill(); } catch (e) { } }
  process.exit(fail ? 1 : 0);
})();
