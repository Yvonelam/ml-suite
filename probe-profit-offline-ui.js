#!/usr/bin/env node
/**
 * probe-profit-offline-ui.js —— 「已下架 Listing 是否出现在成本表」界面回归（只读）
 *
 * 背景（2026-12-10）：MLB4463974607 状态 paused、库存 0，但历史订单还在，
 * 利润照样读它的成本（头程 8 元）。成本表原来只拉 status=active → 它在界面上彻底消失，
 * 用户只能看到「凭空多出来的 8 元头程」，改不了也删不掉。
 *
 * 断言：
 *   1) 成本表里存在带 `profit-offline` 的行
 *   2) 该行文字含「已下架」
 *   3) 状态行写明「另有 N 个…已下架」
 *   4) 页面无脚本异常
 *
 * 用法：node probe-profit-offline-ui.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

const HOST = 'http://127.0.0.1:' + (process.env.PORT || 3000);
const PORT = 9333;
const OUT = path.join(__dirname, 'shots');

function getJson(url) {
  return new Promise((res, rej) => {
    const r = http.get(url, (s) => { let d = ''; s.on('data', (c) => d += c); s.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.setTimeout(5000, () => { r.destroy(); rej(new Error('timeout')); });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  const cands = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ];
  return cands.find((p) => fs.existsSync(p));
}

(async () => {
  const browser = findBrowser();
  if (!browser) { console.log('没找到 Chrome/Edge'); process.exit(1); }
  const { profileDir } = require('./cdp-tmp');
  const child = spawn(browser, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--no-proxy-server', '--hide-scrollbars', '--mute-audio',
    '--window-size=1360,1100', '--user-data-dir=' + profileDir('ml-offline-'), 'about:blank',
  ], { stdio: 'ignore' });

  let ws = null, msgId = 0;
  const pending = new Map();
  const send = (method, params = {}) => {
    const id = ++msgId; ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => { pending.set(id, { res, rej }); setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(method + ' 超时')); } }, 30000); });
  };
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
    return r.result.value;
  };

  let pass = 0, fail = 0;
  const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + (extra ? ' → ' + extra : '')); } };

  try {
    let target = null;
    for (let i = 0; i < 80; i++) {
      try { const list = await getJson('http://127.0.0.1:' + PORT + '/json/list'); target = list.find((t) => t.type === 'page'); if (target) break; } catch (e) { }
      await sleep(250);
    }
    if (!target) throw new Error('Chrome 调试端口没起来');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws 失败'))); });
    ws.addEventListener('message', (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
    });
    await send('Page.enable'); await send('Runtime.enable');

    const errs = [];
    ws.addEventListener('message', (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.method === 'Runtime.exceptionThrown') errs.push(JSON.stringify(m.params.exceptionDetails).slice(0, 200));
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errs.push((m.params.args || []).map((a) => a.value || a.description).join(' ').slice(0, 200));
    });

    // 登录
    const dev = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'dev-login.json'), 'utf8'));
    const ck = await new Promise((res, rej) => {
      const body = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
      const r = http.request(HOST + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
        (s) => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find((v) => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败')); }); });
      r.on('error', rej); r.write(body); r.end();
    });
    await send('Network.enable');
    await send('Network.setCookie', { name: 'ml_session', value: ck, domain: '127.0.0.1', path: '/' });
    await send('Network.disable');   // 别镜像请求体，页面大 POST 会卡死

    await send('Page.navigate', { url: HOST + '/index.html#profit' });
    await sleep(2500);
    // 切到「Listing 成本与头程」
    await ev("document.querySelector('#profitSubTabs button[data-p=\"costs\"]').click()");
    // Listing 列表要逐条查平台费，缓存失效后可能要十几秒 —— 轮询等它同步完，别用固定 sleep
    for (let i = 0; i < 60; i++) {
      const s = await ev("document.querySelector('#profitStatus')?.textContent||''");
      if (s && !/正在同步/.test(s)) break;
      await sleep(800);
    }
    await sleep(600);

    const info = await ev(`(()=>{
      const rows=[...document.querySelectorAll('#profitRows tr')];
      const off=rows.filter(r=>r.classList.contains('profit-offline'));
      return {total:rows.length, off:off.length,
        offText:(off[0]?off[0].innerText.replace(/\\s+/g,' ').slice(0,160):''),
        status:document.querySelector('#profitStatus')?.textContent||''};
    })()`);
    console.log('  成本表行数 ' + info.total + '，其中已下架 ' + info.off + ' 行');
    ok(info.total > 0, '成本表有数据');
    ok(info.off >= 1, '存在「已下架」行', 'off=' + info.off);
    ok(/已下架/.test(info.offText), '该行文字标了「已下架」', info.offText);
    ok(/已下架/.test(info.status), '状态行说明了已下架数量', info.status.slice(0, 90));

    // 系列分组：同型号多链接合并成一个「系列头行」，填一次即可
    const g = await ev(`(()=>{const rows=[...document.querySelectorAll('#profitRows tr.profit-series-row')];return {n:rows.length,first:rows[0]?rows[0].innerText.replace(/\\s+/g,' ').slice(0,90):''}})()`);
    console.log('  系列头行 ' + g.n + ' 个');
    ok(g.n >= 1, '成本表按系列分组（组头可一次填完）', g.first);
    ok(/系列/.test(g.first), '组头写明「N 系列」与继承说明', g.first);

    // 「套用到本组」只清空输入框（不保存），验证它确实把组内链接改成继承状态
    const applyInfo = await ev(`(()=>{
      const btn=document.querySelector('#profitRows .profit-series-apply');if(!btn)return {found:false};
      const ser=btn.dataset.applyseries;btn.click();
      const rows=[...document.querySelectorAll('#profitRows tr[data-series]')].filter(t=>t.dataset.series===ser);
      const left=rows.reduce((n,t)=>n+[...t.querySelectorAll('.profit-input')].filter(i=>i.value!=='').length,0);
      return {found:true,ser,rows:rows.length,left};
    })()`);
    console.log('  「套用到本组」：' + (applyInfo.found ? (applyInfo.ser + ' 系列 ' + applyInfo.rows + ' 行，剩余非空输入 ' + applyInfo.left) : '按钮不存在'));
    ok(applyInfo.found, '组头有「套用到本组」按钮');
    ok(applyInfo.found && applyInfo.left === 0, '点击后组内链接全部改为继承（输入框清空）', '剩余 ' + applyInfo.left);

    // 分组边界：每条 Listing 都必须落在「与它自己的 series 一致」的组头下面
    const boundary = await ev(`(()=>{
      const rows=[...document.querySelectorAll('#profitRows tr')];let cur='',bad=[];
      for(const tr of rows){
        if(tr.classList.contains('profit-series-row')){cur=((tr.querySelector('.profit-series b')||{}).textContent||'').replace(' 系列','').trim();}
        else if(tr.dataset.series!==undefined){
          const got=tr.dataset.series||'未识别型号';
          if(cur!==got)bad.push(got+'≠'+cur);
        }
      }
      return {n:rows.length,bad:bad.slice(0,5)};
    })()`);
    console.log('  组头边界检查：' + boundary.n + ' 行，错位 ' + boundary.bad.length + ' 条');
    ok(boundary.bad.length === 0, '每个 Listing 都落在自己的系列组头下（不会看着像混进别的组）', boundary.bad.join(' / '));
    ok(errs.length === 0, '页面无脚本异常', errs.slice(0, 2).join(' | '));

    fs.mkdirSync(OUT, { recursive: true });
    // 截图前重渲染一次：「套用到本组」刚才只是清空了输入框（没保存），重渲染能把原值显示回来
    await ev("typeof renderProfitListings==='function'&&renderProfitListings()");
    await sleep(400);
    // 启动动画（#splash）会盖住页面，截图前先点「跳过」并隐藏，否则截到的是欢迎页
    await ev("(()=>{const s=document.querySelector('#skip');if(s)s.click();const sp=document.querySelector('#splash');if(sp)sp.style.display='none';return true})()");
    await sleep(600);
    // 已下架那行排在最后，滚到底才看得见
    await ev("(()=>{const r=document.querySelector('#profitRows tr.profit-offline');if(r)r.scrollIntoView({block:'center'});return !!r})()");
    await sleep(400);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'profit-offline.png'), Buffer.from(shot.data, 'base64'));
    console.log('  截图：shots/profit-offline.png');
    console.log('\n  ' + (fail ? '失败 ' + fail + ' 项' : '全部通过') + '：' + pass + ' 通过 / ' + fail + ' 失败\n');
  } catch (e) {
    console.error('探针失败：' + e.message);
    fail++;
  } finally {
    try { ws && ws.close(); } catch (e) { }
    try { child.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
