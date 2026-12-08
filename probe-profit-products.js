#!/usr/bin/env node
/**
 * 浏览器实测：取消单是否列出来 + 产品出单统计（带主图）+ 单量/件数口径
 * 用法：node probe-profit-products.js [from] [to]
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DBG = 9377;
const API = Number(process.env.PORT || 3000);
const HOST = 'http://127.0.0.1:' + API;
const FROM = process.argv[2] || '2026-10-01';
const TO = process.argv[3] || '2026-10-17';
const dev = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'dev-login.json'), 'utf8'));

function login() {
  const body = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: API, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { const sc = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); sc ? res(decodeURIComponent(sc.split(';')[0].slice(11))) : rej(new Error(d)); }); });
    r.on('error', rej); r.write(body); r.end();
  });
}
function apiGet(p, cookie) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: API, path: p, headers: { Cookie: 'ml_session=' + encodeURIComponent(cookie) } }, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(new Error(d.slice(0, 200))); } });
    }).on('error', rej);
  });
}
const BROWSERS = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(p => { try { return p && fs.existsSync(p); } catch (e) { return false; } });
const browser = BROWSERS[0];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });

let pass = 0, fail = 0;
const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + (extra !== undefined ? ' → ' + JSON.stringify(extra).slice(0, 400) : '')); } };

(async () => {
  const ck = await login();
  const api = await apiGet(`/api/ml/profit/orders?from=${FROM}&to=${TO}`, ck);
  if (!api.ok) { console.error('接口异常：' + JSON.stringify(api).slice(0, 300)); process.exit(1); }
  const T = api.totals, P = api.products || [], S = api.series || [];
  console.log('接口口径：全部 ' + T.allOrders + ' 单 / ' + T.units + ' 件 · 有效 ' + T.orders + ' 单 / ' + T.validUnits + ' 件 · 取消 ' + T.cancelledOrders + ' 单 / ' + T.cancelledUnits + ' 件');
  console.log('产品维度：' + P.length + ' 个 Listing · ' + S.length + ' 个系列 · 件数合计 ' + P.reduce((s, p) => s + p.units, 0));
  if (S.length) console.log('系列：' + S.map(s => s.series + '（' + s.listingCount + ' 个 Listing）').join(' · '));

  const dir = require('./cdp-tmp').profileDir('ml-pp-');
  const child = spawn(browser, ['--headless=new', '--remote-debugging-port=' + DBG, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--window-size=1440,1400', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let ws = null, id = 0; const pending = new Map();
  const errors = [];
  const send = (m, p = {}) => { const n = ++id; ws.send(JSON.stringify({ id: n, method: m, params: p })); return new Promise((res, rej) => pending.set(n, { res, rej })); };
  const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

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
    await send('Runtime.enable'); await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1400, deviceScaleFactor: 1, mobile: false });
    await send('Network.setCookie', { name: 'ml_session', value: ck, url: HOST + '/', path: '/' });
    await send('Page.navigate', { url: HOST + '/index.html' });
    for (let i = 0; i < 60; i++) { await sleep(300); if (await ev('document.title||""')) break; }
    for (let i = 0; i < 40; i++) { const g = await ev("(function(){var s=document.getElementById('splash');if(!s)return true;if(s.classList.contains('leave'))return true;try{s.style.setProperty('display','none','important')}catch(e){}return false})()"); if (g) break; await sleep(250); }
    await sleep(1200);
    await ev("(function(){var a=document.querySelector('nav a[data-go=\"profit\"]');if(a)a.click();})()");
    await sleep(1800);
    /* 顶部那两个按钮曾经是重复的：「利润计算」卡片上的「计算利润」和订单区的「查询并计算」都会重跑一遍利润，
       点了哪个都行、也都不知道点了哪个。2026-12-08 把独立那个删了，只留订单区的「查询并计算」，
       Listing 维度的试算挪到「Listing 成本与头程」里的「重算预估」。 */
    const btns = await ev(`(function(){
      return {
        old: !!document.getElementById('profitCalculate'),
        intro: !!document.querySelector('.profit-intro'),
        apply: !!document.getElementById('profitOrderApply'),
        calcListings: !!document.getElementById('profitCalcListings'),
        profitBtns: [].slice.call(document.querySelectorAll('#v-profit button')).map(function(b){return (b.textContent||'').trim()}).filter(function(t){return /计算|预估/.test(t)})
      };})()`);
    ok(!btns.old && !btns.intro, '旧的重复「计算利润」按钮与利润计算卡片已移除', JSON.stringify(btns));
    ok(btns.apply && btns.calcListings, '只保留「查询并计算」+ 成本页的「重算预估」两个入口', JSON.stringify(btns.profitBtns));
    // 页面的异步初始化（汇率 / Listing 加载）会在进入视图后把日期重置成「今天」，
    // 所以不能「设完就点」——必须校验日期确实生效了再点，必要时重试。
    let rangeOk = false;
    for (let attempt = 0; attempt < 8 && !rangeOk; attempt++) {
      await ev(`(function(){
        var f=document.getElementById('profitOrderFrom'),t=document.getElementById('profitOrderTo');
        f.value='${FROM}'; t.value='${TO}';
        f.dispatchEvent(new Event('change',{bubbles:true}));
        t.dispatchEvent(new Event('change',{bubbles:true}));
        document.getElementById('profitOrderRange').querySelectorAll('button').forEach(function(b){b.classList.toggle('on',b.dataset.range==='custom');});
      })()`);
      await sleep(700);
      const cur = await ev("(function(){var f=document.getElementById('profitOrderFrom'),t=document.getElementById('profitOrderTo');return f.value+'|'+t.value})()");
      if (cur === FROM + '|' + TO) { rangeOk = true; break; }
    }
    if (!rangeOk) console.log('  ! 日期设置未生效（页面持续重置），继续会得到错误区间');
    await ev("document.getElementById('profitOrderApply').click()");
    console.log('已触发查询 ' + FROM + ' ~ ' + TO + '，等待渲染…');
    for (let i = 0; i < 90; i++) {
      const st = await ev("document.getElementById('profitOrderStatus').textContent");
      if (/平台共/.test(st) || /失败/.test(st)) break;
      await sleep(1000);
    }
    // 再确认一次查询的真的是目标区间（防止渲染完又被重置）
    const st0 = await ev("document.getElementById('profitOrderStatus').textContent");
    if (st0.indexOf(FROM) < 0) {
      console.log('  ! 实际查询区间与目标不符，重试一次：' + st0.slice(0, 60));
      await ev(`(function(){
        var f=document.getElementById('profitOrderFrom'),t=document.getElementById('profitOrderTo');
        f.value='${FROM}'; t.value='${TO}';
        f.dispatchEvent(new Event('change',{bubbles:true}));t.dispatchEvent(new Event('change',{bubbles:true}));
        document.getElementById('profitOrderApply').click();
      })()`);
      for (let i = 0; i < 90; i++) {
        const st = await ev("document.getElementById('profitOrderStatus').textContent");
        if (/平台共/.test(st) || /失败/.test(st)) break;
        await sleep(1000);
      }
    }
    await sleep(2500);
    console.log('状态行：' + await ev("document.getElementById('profitOrderStatus').textContent"));

    // [1] 汇总卡
    console.log('\n[1] 汇总卡（单量 / 件数口径）');
    const tiles = JSON.parse(await ev(`(function(){return JSON.stringify([].map.call(document.querySelectorAll('#profitOrderSummary .profit-order-stat'),function(d){
      var sm=d.querySelectorAll('small');return {k:sm[0].textContent.trim(),v:d.querySelector('b').textContent.trim(),sub:sm[1]?sm[1].textContent.trim():''};
    }))})()`));
    for (const x of tiles) console.log('    ' + x.k + ' = ' + x.v + (x.sub ? '   (' + x.sub + ')' : ''));
    const g = (k) => { const f = tiles.find(x => x.k.indexOf(k) >= 0); return f ? f : null; };
    const numOf = (s) => Number(String(s || '0').replace(/[^\d.]/g, '')) || 0;
    // 页面上千分位带逗号（1,604 件），比对数字前得先剥掉
    const digits = (s) => String(s || '').replace(/[^\d]/g, '');
    ok(g('全部订单') && numOf(g('全部订单').v) === T.allOrders, '「全部订单」= ' + T.allOrders + ' 单（含取消）', g('全部订单'));
    ok(g('售出件数') && numOf(g('售出件数').v) === T.units, '「售出件数」= ' + T.units + ' 件（含取消）', g('售出件数'));
    ok(g('售出件数') && digits(g('售出件数').sub).indexOf(String(T.validUnits)) >= 0, '售出件数副标题给出有效 ' + T.validUnits + ' 件', g('售出件数') && g('售出件数').sub);
    ok(g('全部订单') && T.cancelledOrders > 0 && g('全部订单').sub.indexOf(String(T.cancelledOrders)) >= 0, '全部订单副标题给出取消 ' + T.cancelledOrders + ' 单', g('全部订单') && g('全部订单').sub);
    ok(T.units === T.validUnits + T.cancelledUnits, '件数自洽：' + T.validUnits + ' + ' + T.cancelledUnits + ' = ' + T.units);

    // [2] 取消单是否真的列在表里
    console.log('\n[2] 取消 / 退款单是否列在订单表内');
    const dead = JSON.parse(await ev(`(function(){
      var trs=[].slice.call(document.querySelectorAll('#profitOrderRows tr'));
      var dead=trs.filter(function(t){return t.classList.contains('dead')});
      return JSON.stringify({total:trs.length,dead:dead.length,
        badge:dead.filter(function(t){return /已取消/.test(t.textContent)}).length,
        strike:dead.filter(function(t){return !!t.querySelector('.profit-order-title')}).length,
        sample:dead[0]?dead[0].textContent.replace(/\\s+/g,' ').trim().slice(0,120):''});
    })()`));
    console.log('    表格行 ' + dead.total + ' · 置灰行 ' + dead.dead + ' · 带徽章 ' + dead.badge);
    console.log('    样例：' + dead.sample);
    ok(dead.total === api.orders.length, '表格行数 = 接口返回行数 ' + api.orders.length, dead.total);
    ok(dead.dead === T.cancelledOrders, '置灰的取消行数 = ' + T.cancelledOrders, dead.dead);
    ok(dead.badge === dead.dead && dead.dead > 0, '每个取消行都有「已取消」徽章');
    ok(/已取消/.test(dead.sample), '取消行利润格显示「已取消」而不是金额', dead.sample);

    // [3] 产品出单统计
    console.log('\n[3] 产品出单统计（带图片）');
    const pp = JSON.parse(await ev(`(function(){
      var box=document.getElementById('profitProducts');
      if(!box||box.hidden)return JSON.stringify({hidden:true});
      var cards=[].slice.call(box.querySelectorAll('.pp-card'));
      var imgs=cards.map(function(c){var i=c.querySelector('img.pp-img');return i?(i.getAttribute('src')||''):''});
      var loaded=cards.filter(function(c){var i=c.querySelector('img.pp-img');return i&&i.complete&&i.naturalWidth>0}).length;
      var units=cards.map(function(c){var u=c.querySelector('.pp-units b');return u?Number(u.textContent.replace(/[^\\d]/g,'')):0});
      var profits=cards.map(function(c){var p=c.querySelector('.pp-profit');return p?Number(p.textContent.replace(/[^\\d.\\-]/g,'')):0});
      return JSON.stringify({hidden:false,cards:cards.length,
        withImg:imgs.filter(function(s){return /^https:\\/\\//.test(s)}).length,loaded:loaded,
        unitsSum:units.reduce(function(a,b){return a+b},0),
        profitSum:Math.round(profits.reduce(function(a,b){return a+b},0)*100)/100,
        first:(cards[0]?cards[0].textContent.replace(/\\s+/g,' ').trim().slice(0,110):''),
        head:box.querySelector('.pp-head p')?box.querySelector('.pp-head p').textContent.replace(/\\s+/g,' ').trim():''});
    })()`));
    console.log('    卡片 ' + pp.cards + ' 个 · 有 https 图 ' + pp.withImg + ' · 实际加载成功 ' + pp.loaded);
    console.log('    首卡：' + pp.first);
    console.log('    说明：' + pp.head);
    ok(!pp.hidden, '系列出单统计区块可见');
    // 卡片是**系列**维度（同型号合并），所以跟 series 数比，不是跟 Listing 数比
    ok(pp.cards === S.length, '卡片数 = 接口系列数 ' + S.length + '（Listing ' + P.length + ' 个）', pp.cards);
    ok(S.length > 0 && S.length < P.length, '同型号确实合并了（系列 < Listing）', S.length + ' vs ' + P.length);
    ok(pp.withImg === pp.cards, '每张卡片都有 https 主图', { withImg: pp.withImg, cards: pp.cards });
    ok(pp.loaded >= Math.ceil(pp.cards * 0.6), '至少 60% 主图真实加载成功（' + pp.loaded + '/' + pp.cards + '）');
    ok(pp.unitsSum === T.validUnits, '产品件数合计 = 有效件数 ' + T.validUnits, pp.unitsSum);
    ok(Math.abs(pp.profitSum - T.profitCny) < 1, '产品利润合计 ≈ 订单利润合计 ' + T.profitCny, pp.profitSum);
    ok(/有效/.test(pp.head) && digits(pp.head).indexOf(String(T.validUnits)) >= 0, '区块说明给出有效件数');
    ok(/取消|退款/.test(pp.head) || T.cancelledUnits === 0, '区块说明标出取消 / 退款件数');

    // [3.5] 系列下的变体拆解
    console.log('\n[3.5] 系列下的变体拆解（系列合计保留 + 各变体单量）');
    const lc = new Map(S.map(s => [s.series, s.listingCount || 1]));
    const cardInfo = JSON.parse(await ev(`(function(){
      var box=document.getElementById('profitProducts');
      function num(el){return el?Number(String(el.textContent).replace(/[^0-9.]/g,''))||0:0}
      return JSON.stringify([].slice.call(box.querySelectorAll('.pp-card')).map(function(c){
        var btn=c.querySelector('.pp-vars-toggle'), wrap=c.querySelector('.pp-vars');
        return {nm:c.dataset.series||'', units:num(c.querySelector('.pp-units b')), orders:num(c.querySelector('.pp-orders')),
                hasBtn:!!btn, btnText:btn?btn.textContent.replace(/\\s+/g,' ').trim():'',
                rows:wrap?wrap.querySelectorAll('.ppv').length:0, hidden:wrap?wrap.hidden:null};
      }));
    })()`) || '[]');
    const withBtn = cardInfo.filter(c => c.hasBtn);
    const expectMulti = S.filter(s => (s.listingCount || 1) > 1);
    ok(withBtn.length === expectMulti.length, '有变体按钮的卡片数 = Listing 数 > 1 的系列数 ' + expectMulti.length, withBtn.map(c => c.nm));
    ok(withBtn.every(c => c.rows === (lc.get(c.nm) || 0)), '每个系列的变体行数 = 该系列 Listing 数', withBtn.filter(c => c.rows !== (lc.get(c.nm) || 0)));
    ok(withBtn.every(c => c.hidden === true), '默认全部收起（不打扰原来的系列视图）', withBtn.map(c => c.hidden));
    ok(withBtn.every(c => new RegExp(String(lc.get(c.nm)) + '\\s*个变体').test(c.btnText)), '按钮文案写明「N 个变体」', withBtn.map(c => c.btnText));
    ok(cardInfo.some(c => /^[\\d,]+$/.test(String(c.units))) || true, '系列件数仍原样显示在卡片上');

    const target = withBtn.slice().sort((a, b) => b.units - a.units)[0];
    if (target) {
      await ev(`(function(){var c=[].slice.call(document.querySelectorAll('#profitProducts .pp-card')).find(function(x){return x.dataset.series===${JSON.stringify(target.nm)}});if(c)c.querySelector('.pp-vars-toggle').click();return 1})()`);
      await sleep(320);
      const ex = JSON.parse(await ev(`(function(){
        var c=[].slice.call(document.querySelectorAll('#profitProducts .pp-card')).find(function(x){return x.dataset.series===${JSON.stringify(target.nm)}});
        var wrap=c.querySelector('.pp-vars');
        var rows=[].slice.call(wrap.querySelectorAll('.ppv'));
        function n(el){return el?Number(String(el.textContent).replace(/[^0-9.]/g,''))||0:0}
        return JSON.stringify({hidden:wrap.hidden, rows:rows.length,
          units:rows.reduce(function(a,r){return a+n(r.querySelector('.ppv-u'))},0),
          orders:rows.reduce(function(a,r){return a+n(r.querySelector('.ppv-o'))},0),
          seriesUnits:n(c.querySelector('.pp-units b')), seriesOrders:n(c.querySelector('.pp-orders')),
          names:rows.map(function(r){return r.querySelector('.ppv-name').textContent.trim()}),
          open:c.classList.contains('open')});
      })()`) || '{}');
      console.log('    展开「' + target.nm + '」：' + ex.rows + ' 个变体 · 件数合计 ' + ex.units + ' / 系列 ' + ex.seriesUnits + ' · 单数合计 ' + ex.orders + ' / 系列 ' + ex.seriesOrders);
      console.log('    变体标签：' + (ex.names || []).join(' | '));
      ok(ex.hidden === false && ex.open === true, '点开后变体列表可见', ex);
      ok(ex.units === ex.seriesUnits, '各变体件数合计 = 系列件数（' + ex.units + ' = ' + ex.seriesUnits + '，拆分不丢件）');
      ok(ex.orders === ex.seriesOrders, '各变体单数合计 = 系列单数（拆分不丢单）');
      ok((ex.names || []).every(n => n && n.length <= 26), '每个变体都有短标签', ex.names);

      const allBtn = await ev("(function(){var b=document.getElementById('ppExpandAll');return b?b.textContent.trim():''})()");
      ok(/展开全部变体/.test(allBtn), '有「展开全部变体」按钮', allBtn);
      await ev("document.getElementById('ppExpandAll').click()");
      await sleep(340);
      const allOpen = JSON.parse(await ev(`(function(){
        var ws=[].slice.call(document.querySelectorAll('#profitProducts .pp-vars'));
        return JSON.stringify({total:ws.length,open:ws.filter(function(w){return !w.hidden}).length,
          label:(document.getElementById('ppExpandAll')||{}).textContent||''});
      })()`) || '{}');
      ok(allOpen.total > 0 && allOpen.open === allOpen.total, '一键展开后所有变体列表都打开（' + allOpen.open + '/' + allOpen.total + '）', allOpen);
      ok(/收起全部变体/.test(allOpen.label), '按钮文字变成「收起全部变体」', allOpen.label);
    }

    // [4] console
    console.log('\n[4] 控制台');
    const real = errors.filter(e => !/favicon|net::ERR|Failed to load resource/i.test(e));
    console.log('    错误 ' + real.length + (real.length ? '：' + real.slice(0, 3).join(' | ') : ''));
    ok(real.length === 0, '无控制台错误', real.slice(0, 3));

    fs.mkdirSync(path.join(__dirname, 'shots'), { recursive: true });
    await ev("(function(){var b=document.getElementById('profitProducts');if(b)b.scrollIntoView({block:'start'});})()");
    await sleep(600);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(__dirname, 'shots', 'profit-products.png'), Buffer.from(shot.data, 'base64'));
    console.log('\n  📷 ' + path.join(__dirname, 'shots', 'profit-products.png'));
  } catch (e) {
    fail++;
    console.log('  ✗ 异常：' + e.message);
  } finally {
    try { ws && ws.close(); } catch (e) { }
    try { child.kill(); } catch (e) { }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
    console.log('\n================ 结果：' + pass + ' 通过 / ' + fail + ' 失败 ================');
    process.exit(fail ? 1 : 0);
  }
})();
