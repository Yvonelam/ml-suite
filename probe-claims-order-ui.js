#!/usr/bin/env node
/**
 * probe-claims-order-ui.js —— 纠纷卡片上「买家下单时间 / 买了什么」是否正常显示（只读）
 *
 * 断言：
 *   1) 卡片里出现 🛒 下单区块
 *   2) 区块里带「买家下单：<时间>」
 *   3) 至少一条商品行（含 ×数量）
 *   4) 页面无脚本异常
 *
 * 用法：node probe-claims-order-ui.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

const HOST = 'http://127.0.0.1:' + (process.env.PORT || 3000);
const PORT = 9334;
const OUT = path.join(__dirname, 'shots');

function getJson(url) {
  return new Promise((res, rej) => {
    const r = http.get(url, (s) => { let d = ''; s.on('data', (c) => d += c); s.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.setTimeout(5000, () => { r.destroy(); rej(new Error('timeout')); });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function findBrowser() {
  return ['C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p => fs.existsSync(p));
}

(async () => {
  const browser = findBrowser();
  if (!browser) { console.log('没找到 Chrome/Edge'); process.exit(1); }
  const { profileDir } = require('./cdp-tmp');
  const child = spawn(browser, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--no-proxy-server', '--hide-scrollbars', '--mute-audio',
    '--window-size=1360,1250', '--user-data-dir=' + profileDir('ml-claims-'), 'about:blank',
  ], { stdio: 'ignore' });

  let ws = null, msgId = 0;
  const pending = new Map();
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
    ws.addEventListener('message', (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } });
    await send('Page.enable'); await send('Runtime.enable');
    const errs = [];
    ws.addEventListener('message', (e) => {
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

    await send('Page.navigate', { url: HOST + '/index.html#claims' });
    await sleep(1500);
    // 默认停在「待我处理」，没有待办时是空的 —— 挨个页签试，找到有卡片的那个再断言
    let cards = 0, tab = '';
    for (const k of ['mediation', 'buyer', 'auto', 'ignored', 'closed', 'todo']) {
      await ev(`(()=>{const b=document.querySelector('#claimTabs button[data-k="${k}"]');if(b)b.click();return !!b})()`);
      for (let i = 0; i < 30; i++) {
        cards = await ev("document.querySelectorAll('#claimBody .ccard').length||0");
        if (cards > 0) break;
        await sleep(600);
      }
      if (cards > 0) { tab = k; break; }
    }
    console.log('  页签 ' + (tab || '(全部为空)') + ' 有 ' + cards + ' 张卡片');
    if (!cards) {
      const dbg = await ev("({href:location.href,hasBody:!!document.querySelector('#claimBody'),body:(document.querySelector('#claimBody')?document.querySelector('#claimBody').innerText:document.body.innerText).replace(/\\s+/g,' ').slice(0,160)})");
      console.log('  诊断：' + JSON.stringify(dbg));
    }
    ok(cards > 0, '纠纷卡片已渲染', '卡片数 0');

    const info = await ev(`(()=>{
      const blocks=[...document.querySelectorAll('#claimBody .corder')];
      const first=blocks[0]?blocks[0].innerText.replace(/\\s+/g,' ').trim():'';
      const items=blocks.reduce((n,b)=>n+b.querySelectorAll('.corder-item').length,0);
      return {blocks:blocks.length,items,first};
    })()`);
    console.log('  下单区块 ' + info.blocks + ' 个，商品行 ' + info.items + ' 条');
    console.log('  示例：' + info.first.slice(0, 110));
    ok(info.blocks >= 1, '卡片里有 🛒 下单区块');
    ok(/买家下单[:：]/.test(info.first), '显示了下单时间', info.first.slice(0, 60));
    ok(/\d{4}-\d{2}-\d{2}/.test(info.first), '时间格式正常（YYYY-MM-DD）', info.first.slice(0, 60));
    ok(info.items >= 1, '显示了购买的商品与数量');

    // 第二类卡片：Pós-venda 买家私信（.ccard.postsale）。用户明确要求这里也要显示下单信息，
    // 之前它走的是独立渲染函数 postSaleCard()，漏了 🛒 区块。
    let ps = { cards: 0, withBlock: 0, withItem: 0, sample: '' };
    for (const k of ['buyer', 'todo']) {
      await ev(`(()=>{const b=document.querySelector('#claimTabs button[data-k="${k}"]');if(b)b.click();return !!b})()`);
      await sleep(1200);
      const cur = await ev(`(()=>{
        const cards=[...document.querySelectorAll('#claimBody .ccard.postsale')];
        const blocks=cards.map(c=>c.querySelector('.corder')).filter(Boolean);
        const withItem=blocks.filter(b=>b.querySelectorAll('.corder-item').length).length;
        return {cards:cards.length,withBlock:blocks.length,withItem,sample:blocks[0]?blocks[0].innerText.replace(/\\s+/g,' ').trim().slice(0,120):''};
      })()`);
      if (cur.cards > ps.cards) ps = cur;
      if (cur.cards && cur.withBlock) break;
    }
    console.log('  私信卡片 ' + ps.cards + ' 张，带 🛒 区块 ' + ps.withBlock + '，其中带商品行 ' + ps.withItem);
    if (ps.sample) console.log('  示例：' + ps.sample);
    // 数据层：看接口给 postSale 补了多少条订单信息（有 1 条 404 老订单属实查不到）
    const pd = await ev(`(()=>{const ps=(typeof claimView!=='undefined'&&claimView.postSale)||[];return {n:ps.length,withItems:ps.filter(p=>(p.orderItems||[]).length).length,notFound:ps.filter(p=>p.orderNotFound).length}})()`);
    console.log('  数据层 postSale：' + pd.n + ' 条，带商品 ' + pd.withItems + ' 条，平台查不到 ' + pd.notFound + ' 条');
    if (ps.cards >= 1) {
      ok(ps.withBlock === ps.cards, '每张私信卡片都有 🛒 下单区块', ps.withBlock + '/' + ps.cards);
      ok(pd.withItems + pd.notFound >= pd.n, '每条私信订单都有结论（补到商品 / 明确说明平台查不到）', JSON.stringify(pd));
    } else {
      console.log('  （当前没有未读 Pós-venda 私信，实时断言跳过 —— 用下面的函数级断言验证渲染）');
    }
    // 线上当前那条私信订单平台查不到，所以再直接调一次 postSaleCard() 验「带商品」的分支（纯前端渲染，不写数据）
    const fake = await ev(`(()=>{const d=document.createElement('div');d.innerHTML=postSaleCard({id:'t',packId:'1',orderId:'1',orderDate:'2026-12-16T10:00:00.000-03:00',orderStatus:'paid',orderTotal:278.99,orderCurrency:'BRL',orderItems:[{title:'Fone Teste',qty:2,price:139.5,thumbnail:''}],buyerId:'',count:1,text:'oi',canReply:true,status:'active'},{});return {items:d.querySelectorAll('.corder-item').length,date:/买家下单/.test(d.innerText),qty:/×2/.test(d.innerText)}})()`);
    ok(fake.items === 1 && fake.date && fake.qty, '私信卡片（有商品时）渲染出下单时间与商品行', JSON.stringify(fake));
    ok(errs.length === 0, '页面无脚本异常', errs.slice(0, 2).join(' | '));

    await ev("(()=>{const s=document.querySelector('#skip');if(s)s.click();const sp=document.querySelector('#splash');if(sp)sp.style.display='none';return 1})()");
    await sleep(500);
    fs.mkdirSync(OUT, { recursive: true });
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'claims-order.png'), Buffer.from(shot.data, 'base64'));
    console.log('  截图：shots/claims-order.png');
    console.log('\n  ' + (fail ? '失败 ' + fail + ' 项' : '全部通过') + '：' + pass + ' 通过 / ' + fail + ' 失败\n');
  } catch (e) {
    console.error('探针失败：' + e.message); fail++;
  } finally {
    try { ws && ws.close(); } catch (e) { }
    try { child.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
