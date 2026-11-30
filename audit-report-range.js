#!/usr/bin/env node
/*
 * 指定日期区间 → 真的把利润报表导出来（HTML / PDF / Excel / CSV 四份）
 *
 * 为什么不直接用 probe-profit-report.js 的产物：那个探针为了跑得快固定用「近 7 天」，
 * 拿它的产物去对后台「近 30 天 / 本月」的数字，一定对不上（7 天 400 多件 vs 30 天 1500 件）。
 * 需要一份「和后台同区间」的表时用这个。
 *
 * 用法：
 *   node audit-report-range.js 2026-10-28 2026-11-27
 *   node audit-report-range.js 2026-11-01 2026-11-27      # 本月
 *
 * 产物：probe-out/report-<from>_<to>.{html,pdf,xlsx,csv}
 * 同时打印页面上的件数/单数/利润，以及「有效件数 + 取消件数 = 后台件数」的对账行。
 * ⚠ 只读：只点「下载」，不写账号任何数据。
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const API = Number(process.env.PORT || 3000);
const HOST = 'http://127.0.0.1:' + API;
const DBG = 9411;
const FROM = process.argv[2] || '';
const TO = process.argv[3] || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BROWSERS = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
const browser = BROWSERS.find(p => { try { return fs.existsSync(p); } catch { return false; } });
const dev = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'dev-login.json'), 'utf8')); } catch { return {}; } })();

function login() {
  const body = Buffer.from(JSON.stringify({ username: process.env.ML_ADMIN_USER || dev.username, password: process.env.ML_ADMIN_PASSWORD || dev.password }));
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: API, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { const sc = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); sc ? res(decodeURIComponent(sc.split(';')[0].slice(11))) : rej(new Error(d)); }); });
    r.on('error', rej); r.write(body); r.end();
  });
}

(async () => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(FROM) || !/^\d{4}-\d{2}-\d{2}$/.test(TO)) {
    console.error('用法：node audit-report-range.js 2026-10-28 2026-11-27'); process.exit(1);
  }
  if (!browser) { console.error('找不到 Chrome / Edge'); process.exit(1); }
  const outDir = path.join(__dirname, 'probe-out');
  fs.mkdirSync(outDir, { recursive: true });
  const base = 'report-' + FROM + '_' + TO;
  const dir = require('./cdp-tmp').profileDir('ml-rpt-');
  const child = spawn(browser, ['--headless=new', '--remote-debugging-port=' + DBG, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--no-proxy-server', '--hide-scrollbars', '--mute-audio', '--window-size=1440,1200', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let ws = null, id = 0, CK = ''; const pending = new Map();
  // 60 秒不够：Excel/PDF 导出时页面要 stringify 几千行订单再转 base64，长区间会超
  const send = (m, p = {}) => { const n = ++id; ws.send(JSON.stringify({ id: n, method: m, params: p })); return new Promise((res, rej) => { pending.set(n, { res, rej }); setTimeout(() => { if (pending.has(n)) { pending.delete(n); rej(new Error(m + ' timeout')); } }, 180000); }); };
  // 页面里抛异常时 Runtime.evaluate 只回一个没有 value 的 result，光看 undefined 完全查不出原因
  const ev = async e => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) {
      const desc = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || '';
      console.log('  ⚠ 页面求值报错：' + String(desc).split('\n')[0].slice(0, 200));
      return undefined;
    }
    return r && r.result ? r.result.value : undefined;
  };
  /* 探活专用：页面主线程被卡住时 Runtime.evaluate 会一直不返回，
     一次超时就把整轮审计干掉太亏 —— 用软超时，只报告「卡了多久」，继续等。 */
  const evSoft = async (e, ms = 8000) => {
    const p = send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    p.catch(() => { });
    const r = await Promise.race([p, sleep(ms).then(() => null)]);
    if (!r) return undefined;
    if (r.exceptionDetails) {
      const desc = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || '';
      console.log('  ⚠ 页面求值报错：' + String(desc).split('\n')[0].slice(0, 200));
      return undefined;
    }
    return r.result ? r.result.value : undefined;
  };
  const waitJson = async url => new Promise((res, rej) => { http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });
  // 直接用登录 cookie 打后端接口（xlsx / pdf 生成），不经过浏览器
  const postApi = (path, body, timeoutMs = 300000) => new Promise((res, rej) => {
    const buf = Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: API, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': buf.length, Cookie: 'ml_session=' + CK } },
      s => { const ch = []; s.on('data', c => ch.push(c)); s.on('end', () => res({ status: s.statusCode, buf: Buffer.concat(ch) })); });
    r.on('error', rej);
    r.setTimeout(timeoutMs, () => { r.destroy(); rej(new Error(path + ' 超时 ' + Math.round(timeoutMs / 1000) + ' 秒')); });
    r.write(buf); r.end();
  });

  try {
    let t = null;
    for (let i = 0; i < 80; i++) { try { const l = await waitJson('http://127.0.0.1:' + DBG + '/json/list'); t = l.find(x => x.type === 'page'); if (t) break; } catch (e) { } await sleep(250); }
    if (!t) throw new Error('浏览器没起来');
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws'))); });
    ws.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } });
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    try { await send('Inspector.enable'); } catch (e) { }
    const ck = await login(); CK = ck;
    await send('Network.setCookie', { name: 'ml_session', value: ck, url: HOST + '/', path: '/' });
    /* 设完 cookie 就把 Network 域关掉：开着的话 Chrome 会把每个请求（含 7MB 的 POST body）
       整份抄一份通过 CDP 发过来，实测会让页面侧 fetch 卡住不返回（2026-11-30）。
       cookie 已经落到浏览器里，关掉不影响后续请求。 */
    try { await send('Network.disable'); } catch (e) { }
    await send('Page.navigate', { url: HOST + '/index.html#profit' });
    for (let i = 0; i < 60; i++) { await sleep(300); if (await ev('document.title||""')) break; }
    await ev("(function(){var s=document.getElementById('splash');if(s)s.style.setProperty('display','none','important');})()");
    for (let i = 0; i < 40; i++) {
      await ev("(function(){var a=document.querySelector('nav a[data-go=\"profit\"]');if(a)a.click();})()");
      await sleep(200);
      if (await ev("(function(){var v=document.getElementById('v-profit');return !!v && getComputedStyle(v).display!=='none';})()")) break;
    }
    console.log('区间 ' + FROM + ' ~ ' + TO + '：正在拉订单并算利润…');
    // 页面进来会自己先加载一次「当天」。那一次请求可能比我们的晚回来，把区间覆盖回今天，
    // 所以设完日期要**反复确认 lastProfitOrderData.range 真的变成目标区间**，不成就再点一次。
    // 超过 90 天的区间页面会自己切成 45 天一段逐段取（广告指标硬卡 90 天），耗时会成倍增加：
    // 实测约 1.2 秒/天，所以等待上限按区间长度算，别用固定 45 秒把长区间判成失败。
    const spanDays = Math.round((new Date(TO + 'T12:00:00Z') - new Date(FROM + 'T12:00:00Z')) / 86400000) + 1;
    const waitSec = Math.min(1500, 90 + Math.round(spanDays * 1.6));
    if (spanDays > 90) console.log('（跨度 ' + spanDays + ' 天，页面会自动分段查询，最长等 ' + waitSec + ' 秒）');
    /* ⚠ 点「查询并计算」前必须等按钮**可点**：页面进来会先跑一次「当天」，
       那期间 applyBtn.disabled=true，此时 b.click() 会被浏览器直接丢掉，
       表现为「状态行一直停在今天、等多久都不动」（2026-11-30 踩过，白等 8 分钟）。 */
    const clickApply = async () => {
      for (let i = 0; i < 120; i++) {
        const en = await ev("(function(){var b=document.getElementById('profitOrderApply');return !!b && !b.disabled})()");
        if (en) break;
        await sleep(500);
      }
      const before = await ev("(function(){var e=document.getElementById('profitOrderStatus');return e?e.textContent:''})()") || '';
      await ev("(function(){var f=document.getElementById('profitOrderFrom'),t=document.getElementById('profitOrderTo'),b=document.getElementById('profitOrderApply');" +
        "f.value=" + JSON.stringify(FROM) + ";t.value=" + JSON.stringify(TO) + ";b.click();})()");
      // 点完 6 秒内状态行一点没变 = 这次点击又没生效，直接调函数兜底（照样走真实的分段 + 合并逻辑）
      for (let i = 0; i < 12; i++) {
        await sleep(500);
        const now = await ev("(function(){var e=document.getElementById('profitOrderStatus');return e?e.textContent:''})()") || '';
        if (now !== before) return 'click';
      }
      console.log('  ⚠ 点按钮没反应，改为直接调用 loadProfitOrders(true)');
      await ev("(function(){try{loadProfitOrders(true);}catch(e){}})()");
      return 'direct';
    };
    let ready = false;
    for (let attempt = 0; attempt < 3 && !ready; attempt++) {
      await clickApply();
      let lastLog = 0;
      for (let i = 0; i < waitSec; i++) {
        const st = await ev("(function(){var d=(typeof lastProfitOrderData!=='undefined'?lastProfitOrderData:null);if(!d||!d.range||!d.range.from)return '';return d.range.from+'|'+d.range.to+'|'+((d.series||[]).length)})()") || '';
        const parts = st.split('|');
        if (parts[0] === FROM && parts[1] === TO && Number(parts[2]) > 0) { ready = true; break; }
        if (i - lastLog >= 15) {
          lastLog = i;
          const prog = await ev("(function(){var e=document.getElementById('profitOrderStatus');return e?e.textContent:''})()") || '';
          console.log('  … ' + i + 's ' + String(prog).slice(0, 130));
        }
        await sleep(1000);
      }
    }
    if (!ready) {
      const st = await ev("(function(){var e=document.getElementById('profitOrderStatus');return e?e.textContent:''})()");
      throw new Error('等不到 ' + FROM + '~' + TO + ' 的数据：' + String(st || '').slice(0, 200));
    }
    // 取的每个数都要能对上：系列合计、卡片合计、Listing 合计、totals 三方互相咬死
    const READ_EXPR = [
      '(function(){',
      ' var d=(typeof lastProfitOrderData!=="undefined"?lastProfitOrderData:null);',
      ' if(!d) return "{}";',
      ' var S=d.series||[], P=d.products||[], T=d.totals||{};',
      ' var s=function(a,k){return a.reduce(function(x,y){return x+(Number(y[k])||0)},0)};',
      ' var cardEls=document.querySelectorAll("#profitProducts .pp-card");',
      ' var cardUnits=[].slice.call(document.querySelectorAll("#profitProducts .pp-units b")).reduce(function(a,b){return a+Number(String(b.textContent).replace(/[^0-9]/g,""))},0);',
      ' return JSON.stringify({',
      '  range:d.range, apiTotal:d.apiTotal, pulled:d.pulled,',
      '  series:S.length, listings:P.length, lines:(d.orders||[]).length,',
      '  noSeries:(d.orders||[]).filter(function(x){return !x.series}).length,',
      '  totals:T,',
      '  sumSeriesUnits:s(S,"units"), sumSeriesCancelled:s(S,"cancelledUnits"), sumSeriesOrders:s(S,"orders"),',
      '  sumSeriesProfit:Math.round(s(S,"profitCny")*100)/100,',
      '  sumProdUnits:s(P,"units"), sumProdCancelled:s(P,"cancelledUnits"), sumProdProfit:Math.round(s(P,"profitCny")*100)/100,',
      '  cards:cardEls.length, cardUnits:cardUnits,',
      '  chunked:d.chunked||0, ads:d.ads||{},',
      ' });',
      '})()',
    ].join('\n');
    try { new Function(READ_EXPR); } catch (e) { throw new Error('取数表达式有语法错误：' + e.message); }
    const d = JSON.parse(await ev(READ_EXPR) || '{}');
    const T = d.totals || {};
    console.log('\n--- 页面数字 ---');
    console.log('区间            ' + (d.range ? d.range.from + ' ~ ' + d.range.to : '?'));
    console.log('平台单 / 实抓    ' + d.apiTotal + ' / ' + d.pulled + (d.apiTotal === d.pulled ? ' ✓' : ' ✗ 少抓了'));
    console.log('订单行          ' + d.lines + '（缺系列的 ' + d.noSeries + ' 行）');
    console.log('系列 / Listing   ' + d.series + ' / ' + d.listings + '（卡片 ' + d.cards + ' 张）');
    console.log('全部订单        ' + T.allOrders + ' 单（取消 ' + T.cancelledOrders + '）');
    console.log('售出件数(含取消) ' + T.units + ' 件 = 有效 ' + T.validUnits + ' + 取消 ' + T.cancelledUnits);
    console.log('订单数(有效)     ' + T.orders);
    console.log('系列合计        有效件 ' + d.sumSeriesUnits + ' · 取消件 ' + d.sumSeriesCancelled + ' · 订单 ' + d.sumSeriesOrders + ' · 利润 ¥' + d.sumSeriesProfit);
    console.log('卡片合计件数    ' + d.cardUnits);
    console.log('订单利润        ¥' + T.profitCny + '（扣广告后 ¥' + T.profitAfterAdsCny + '）');
    const bad = [];
    if (d.sumSeriesUnits !== T.validUnits) bad.push('系列有效件 ' + d.sumSeriesUnits + ' ≠ totals.validUnits ' + T.validUnits);
    if (d.sumSeriesCancelled !== T.cancelledUnits) bad.push('系列取消件 ' + d.sumSeriesCancelled + ' ≠ totals.cancelledUnits ' + T.cancelledUnits);
    if (d.sumSeriesUnits + d.sumSeriesCancelled !== T.units) bad.push('系列合计 ' + (d.sumSeriesUnits + d.sumSeriesCancelled) + ' ≠ 售出件数 ' + T.units);
    if (d.sumSeriesOrders !== T.orders) bad.push('系列订单 ' + d.sumSeriesOrders + ' ≠ 有效订单 ' + T.orders);
    if (Math.abs(d.sumSeriesProfit - Number(T.profitCny)) > 0.05) bad.push('系列利润 ' + d.sumSeriesProfit + ' ≠ 合计 ' + T.profitCny);
    if (d.cardUnits !== d.sumSeriesUnits) bad.push('卡片件数 ' + d.cardUnits + ' ≠ 系列件数 ' + d.sumSeriesUnits);
    if (d.sumProdUnits !== d.sumSeriesUnits) bad.push('Listing 件数 ' + d.sumProdUnits + ' ≠ 系列件数 ' + d.sumSeriesUnits);
    console.log(d.chunked ? '分段合并        ' + d.chunked + ' 段' : '分段合并        未分段（≤90 天一次取完）');
    const A = d.ads || {};
    console.log('广告费          ' + (A.available
      ? (A.partial ? '⚠ 仅覆盖 ' + (A.covers ? A.covers.from + '~' + A.covers.to : '部分区间') : '✓ 全区间')
        + ' · ' + A.costLocal + ' ' + (A.currency || '') + '（折合 ¥' + A.costCny + '）'
      : '✗ 未计入：' + (A.error || '')));
    console.log(bad.length ? '\n❌ 对账失败：\n  ' + bad.join('\n  ') : '\n✅ 对账通过：有效件+取消件 = 后台件数，系列 = Listing，卡片 = 系列');

    // 分段合并的正确性：同一区间**一次性查**（后端已放开到 400 天，只是广告费会降级）
    // 和「分 N 段查完再合并」的总数必须一致。这一步会再跑一遍全区间，耗时约翻倍，默认关闭。
    if (spanDays > 90 && process.env.VERIFY_MERGE === '1') {
      console.log('\n--- 用「一次性查询」复核分段合并（约再跑一遍全区间）---');
      const one = await ev("(async function(){var d=await mlGet('/api/ml/profit/orders?from=" + FROM + "&to=" + TO + "&refresh=1');" +
        "return JSON.stringify({t:d.totals,lines:(d.orders||[]).length,apiTotal:d.apiTotal,pulled:d.pulled,ads:d.ads})})()");
      if (!one) throw new Error('一次性查询没返回，看上面的页面求值报错');
      const o = JSON.parse(one), oT = o.t || {};
      const pairs = [['有效订单', T.orders, oT.orders], ['有效件数', T.validUnits, oT.validUnits], ['取消件数', T.cancelledUnits, oT.cancelledUnits], ['售出件数', T.units, oT.units], ['利润合计', T.profitCny, oT.profitCny], ['平台单数', d.apiTotal, o.apiTotal]];
      const diff = pairs.filter(p => Math.abs(Number(p[1]) - Number(p[2])) > 0.05);
      pairs.forEach(p => console.log('  ' + p[0].padEnd(8) + ' 分段 ' + p[1] + ' / 一次 ' + p[2] + (Math.abs(Number(p[1]) - Number(p[2])) > 0.05 ? '  ✗' : '  ✓')));
      console.log('  订单行   分段 ' + d.lines + ' / 一次 ' + o.lines + (d.lines === o.lines ? '  ✓' : '  ✗'));
      if (diff.length || d.lines !== o.lines) { bad.push('分段合并与一次性查询不一致：' + diff.map(p => p[0]).join('、')); console.log('\n❌ 分段合并有偏差'); }
      else console.log('\n✅ 分段合并 = 一次性查询（数字完全一致）');
    }

    /* ---- 导出四份文件 ----
       不用「点按钮再截 Blob」那套了：几千行订单时 headless Chrome 点一下按钮会卡住
       （Runtime.evaluate 180 秒不返回，2026-11-30 实测两次），而且截 Blob 还要再 base64 一趟。
       改成：页面里只负责**生成文本**（JSON / 报告 HTML / CSV 表格），
       xlsx 与 pdf 由 Node 直接 POST 给后端 —— 走的还是那几个真实接口，文件也一样。 */
    console.log('\n--- 导出四份文件 ---');
    const writeOut = (ext, buf) => {
      const f = path.join(outDir, base + '.' + ext);
      fs.writeFileSync(f, buf);
      console.log('  📄 ' + f + '（' + Math.round(buf.length / 1024) + ' KB）');
      return f;
    };
    let exportFail = 0;
    const fail = (label, e) => { exportFail++; console.log('  ❌ ' + label + '：' + (e && e.message ? e.message : e)); };

    /* 一次性把 7MB 字符串当 returnByValue 丢回来，CDP 会卡到超时（全年 10304 行实测 120 秒不返回）。
       所以先在页面里求值存到 window，再按 1.5MB 切片逐段取回来拼。 */
    const readBig = async (expr, label) => {
      const t = Date.now();
      // 先探活：渲染进程挂了的话后面全是超时，得先知道是「页面死了」还是「字符串太大」
      const alive = await evSoft('1+1', 6000);
      if (alive !== 2) { fail(label, '页面已无响应（渲染进程可能被大区间撑挂了）'); return null; }
      const len = await evSoft('(function(){try{window.__bigTxt=String(' + expr + ');return window.__bigTxt.length}catch(e){return -1}})()', 180000);
      if (typeof len !== 'number' || len < 0) { fail(label, '页面求值失败/超时'); return null; }
      if (!len) { fail(label, '生成结果为空'); return null; }
      const SLICE = 1500000;
      let out = '';
      for (let i = 0; i < len; i += SLICE) {
        const part = await evSoft('window.__bigTxt.slice(' + i + ',' + (i + SLICE) + ')', 60000);
        if (typeof part !== 'string') { fail(label, '第 ' + (Math.floor(i / SLICE) + 1) + ' 片取回失败'); return null; }
        out += part;
      }
      await evSoft('window.__bigTxt=null', 10000);
      console.log('  ⚙ ' + label + ' ' + (len / 1048576).toFixed(2) + ' MB（' + (Date.now() - t) + 'ms）');
      return out;
    };

    // 1) 页面数据（xlsx 用）
    const raw = await readBig('JSON.stringify(lastProfitOrderData)', '页面数据 JSON');
    // 顺带做一次「浏览器自己 POST」的自检：真实按钮就是这么发的，
    // 只要这里 200 + 有文件，说明页面上点「下载 Excel」不会因为数据大而失败。
    const selfTest = await evSoft("(async function(){try{var r=await fetch('/api/ml/profit/report.xlsx',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:lastProfitOrderData,name:'selftest.xlsx'})});var b=await r.blob();return r.status+' / '+Math.round(b.size/1024)+' KB'}catch(e){return 'ERR '+e.message}})()", 240000);
    console.log('  🔎 浏览器侧 POST 自检：' + (selfTest || '超时/无响应'));
    if (raw) {
      try {
        const r = await postApi('/api/ml/profit/report.xlsx', { data: JSON.parse(raw), name: base + '.xlsx' });
        if (r.status !== 200) throw new Error('HTTP ' + r.status + ' ' + r.buf.toString('utf8').slice(0, 160));
        if (r.buf.slice(0, 2).toString('hex') !== '504b') throw new Error('不是 zip（504b）');
        writeOut('xlsx', r.buf);
      } catch (e) { fail('Excel', e); }
    }

    // 2) 报告 HTML（与按钮同函数；PDF 用截断版，和页面上「下载 PDF」完全一致）
    const fullHtml = await readBig('buildProfitReportHTML(lastProfitOrderData)', 'HTML 报告');
    if (fullHtml) writeOut('html', Buffer.from(fullHtml, 'utf8'));
    const pdfHtml = await readBig("buildProfitReportHTML(lastProfitOrderData,{orderLimit:(typeof PDF_ORDER_LIMIT!=='undefined'?PDF_ORDER_LIMIT:600)})", 'PDF 报告 HTML');
    if (pdfHtml) {
      try {
        const r = await postApi('/api/ml/profit/report.pdf', { html: pdfHtml, name: base + '.pdf' }, 360000);
        if (r.status !== 200) throw new Error('HTTP ' + r.status + ' ' + r.buf.toString('utf8').slice(0, 160));
        if (r.buf.slice(0, 5).toString() !== '%PDF-') throw new Error('不是 PDF 头');
        writeOut('pdf', r.buf);
      } catch (e) { fail('PDF', e); }
    }

    // 3) CSV：拦住 downloadCSV 拿到「表头 + 行」，自己拼成文件（不碰 Blob）
    const csvJson = await evSoft("(function(){var o=null,_f=window.downloadCSV;window.downloadCSV=function(n,h,r){o={n:n,h:h,r:r}};try{exportProfitProductsCSV()}finally{if(_f)window.downloadCSV=_f}return o?JSON.stringify({n:o.n,h:o.h,r:o.r}):''})()", 60000);
    if (csvJson) {
      const o = JSON.parse(csvJson);
      const csv = '\uFEFF' + [o.h.join(','), ...o.r.map(r => r.join(','))].join('\n');
      writeOut('csv', Buffer.from(csv, 'utf8'));
    } else fail('CSV', '取不到表格数据');

    if (exportFail) { console.log('\n⚠ 有 ' + exportFail + ' 份没导出成功'); process.exitCode = 1; }
  } catch (e) {
    console.error('❌ ' + e.message);
    process.exitCode = 1;
  } finally {
    try { ws && ws.close(); } catch (e) { }
    try { child.kill(); } catch (e) { }
  }
})();
