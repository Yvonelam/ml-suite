#!/usr/bin/env node
/**
 * probe-profit-month.js —— 月度利润构成拆解（只读）
 *
 * 回答「为什么工具算的利润和我实际到手差这么多」：
 *   把 收入 / 平台佣金 / 运费 / 税 / 采购成本 / 广告费 逐项摊开，
 *   并单独统计「状态不是 paid、但没被识别成取消/退款」的行有多少钱。
 *
 * 用法：node probe-profit-month.js [from] [to]     默认上个月整月
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const REQ_TIMEOUT = Number(process.env.PROBE_TIMEOUT || 900000);

function readDev() { return JSON.parse(fs.readFileSync(path.join(ROOT, 'auth-data', 'dev-login.json'), 'utf8')); }
function req(ck, p) {
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'GET', headers: ck ? { Cookie: 'ml_session=' + ck } : {} },
      s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) { } res({ code: s.statusCode, body: d, json: j }); }); });
    r.on('error', rej); r.setTimeout(REQ_TIMEOUT, () => { r.destroy(); rej(new Error('超时（' + Math.round(REQ_TIMEOUT / 1000) + 's）')); });
    r.end();
  });
}
function login() {
  const dev = readDev();
  const body = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      s => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败')); }); });
    r.on('error', rej); r.write(body); r.end();
  });
}
const d2 = (x) => String(x).padStart(2, '0');
const fmtDay = (dt) => dt.getFullYear() + '-' + d2(dt.getMonth() + 1) + '-' + d2(dt.getDate());
const money = (v) => (v === null || v === undefined || !isFinite(v)) ? '—' : (Math.round(v * 100) / 100).toLocaleString('zh-CN');
const cny = (v) => (v === null || v === undefined || !isFinite(v)) ? '—' : '¥' + money(v);

(async () => {
  const args = process.argv.slice(2);
  let from, to;
  if (args.length >= 2) { from = args[0]; to = args[1]; }
  else {
    const now = new Date();
    from = fmtDay(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    to = fmtDay(new Date(now.getFullYear(), now.getMonth(), 0));
  }
  console.log('区间：' + from + ' ~ ' + to + '（refresh=1，首次拉运费可能要几分钟）\n');

  const ck = await login();
  const r = await req(ck, '/api/ml/profit/orders?from=' + from + '&to=' + to + '&refresh=1');
  if (r.code !== 200) { console.log('接口 ' + r.code + '：' + String(r.body).slice(0, 300)); process.exit(1); }
  const d = r.json || {};
  if (d.ok === false) { console.log('业务失败：' + (d.message || d.error)); process.exit(1); }

  const lines = d.orders || [];
  const T = d.totals || {};
  const ads = d.ads || {};
  console.log('订单行 ' + lines.length + '（有效 ' + T.validLines + ' / 取消 ' + T.cancelledOrders + ' 单）');
  console.log('工具给的：利润 ' + cny(T.profitCny) + '，扣广告后 ' + cny(T.profitAfterAdsCny) + '，利润率 ' + T.margin + '%');
  console.log('广告：' + (ads.available ? (money(ads.costLocal) + ' ' + (ads.currency || '') + ' = ' + cny(ads.costCny)) : ('未计入 —— ' + ads.error)));
  console.log('估算税率：' + (Number(d.taxRate) * 100).toFixed(2) + '%' + (d.taxRate !== d.defaultTaxRate ? '（自定义）' : '（默认）'));

  // ---- 逐项汇总（只统计真正参与利润的行）----
  const S = { revenue: 0, saleFee: 0, shipping: 0, tax: 0, cost: 0, profit: 0, revenueCny: 0, saleFeeCny: 0, shippingCny: 0, taxCny: 0, costCny: 0, profitCny: 0, qty: 0 };
  const statusCount = {};      // 状态 → 行数
  const statusRevenue = {};    // 状态 → 收入（当地币）
  const statusProfit = {};     // 状态 → 已计入利润
  const suspect = [];          // 状态非 paid 却当成有效单算了利润
  for (const o of lines) {
    const st = String(o.status || '(空)') + (o.statusDetail ? '/' + o.statusDetail : '');
    statusCount[st] = (statusCount[st] || 0) + 1;
    statusRevenue[st] = (statusRevenue[st] || 0) + (o.revenue || 0);
    if (o.cancelled) continue;
    if (o.profit !== null) {
      S.revenue += o.revenue || 0; S.saleFee += o.saleFee || 0; S.shipping += o.shipping || 0;
      S.tax += o.tax || 0; S.cost += o.cost || 0; S.profit += o.profit || 0;
      S.revenueCny += o.revenueCny || 0; S.saleFeeCny += o.saleFeeCny || 0; S.shippingCny += o.shippingCny || 0;
      S.taxCny += o.taxCny || 0; S.costCny += o.costCny || 0; S.profitCny += o.profitCny || 0;
      S.qty += o.qty || 0;
      statusProfit[st] = (statusProfit[st] || 0) + (o.profitCny || 0);
      if (!/^paid$/i.test(String(o.status || ''))) suspect.push(o);
    }
  }

  console.log('\n════ 利润构成（人民币，只含已算出利润的行）════');
  console.log('  收入      ' + cny(S.revenueCny).padStart(14));
  console.log('－ 平台佣金 ' + cny(S.saleFeeCny).padStart(14) + '  ' + pct(S.saleFeeCny, S.revenueCny));
  console.log('－ 卖家运费 ' + cny(S.shippingCny).padStart(14) + '  ' + pct(S.shippingCny, S.revenueCny));
  console.log('－ 税费估算 ' + cny(S.taxCny).padStart(14) + '  ' + pct(S.taxCny, S.revenueCny));
  console.log('－ 采购+头程 ' + cny(S.costCny).padStart(13) + '  ' + pct(S.costCny, S.revenueCny));
  console.log('  ─────────────────────────────────');
  console.log('＝ 工具利润 ' + cny(S.profitCny).padStart(14) + '  ' + pct(S.profitCny, S.revenueCny));
  if (ads.available) console.log('－ 广告费   ' + cny(ads.costCny).padStart(15) + '  ' + pct(ads.costCny, S.revenueCny));
  if (ads.available) console.log('＝ 扣广告后 ' + cny(S.profitCny - ads.costCny).padStart(14));

  console.log('\n════ 订单状态分布（看有没有「退款了却当正常单算」）════');
  const sts = Object.entries(statusCount).sort((a, b) => b[1] - a[1]);
  for (const [st, n] of sts) {
    const dead = lines.filter(o => !o.cancelled && o.profit !== null && (String(o.status || '') + (o.statusDetail ? '/' + o.statusDetail : '')) === st).length > 0 ? '' : '';
    console.log('  ' + String(n).padStart(5) + ' 行  ' + st.padEnd(28) + ' 收入 ' + money(statusRevenue[st]).padStart(14) + '  计入利润 ' + cny(statusProfit[st] || 0));
  }
  if (suspect.length) {
    console.log('\n⚠ 有 ' + suspect.length + ' 行状态不是 paid，但被当成正常单算进了利润：');
    const by = {};
    for (const o of suspect) { const k = String(o.status) + (o.statusDetail ? '/' + o.statusDetail : ''); by[k] = by[k] || { n: 0, r: 0, p: 0 }; by[k].n++; by[k].r += o.revenue || 0; by[k].p += o.profitCny || 0; }
    for (const [k, v] of Object.entries(by)) console.log('  ' + String(v.n).padStart(4) + ' 行  ' + k.padEnd(28) + ' 收入 ' + money(v.r) + '  利润 ' + cny(v.p));
  } else {
    console.log('\n✓ 没有「非 paid 状态」被算进利润的行');
  }

  // ---- 敏感性：税率改成多少才能对上用户的实际数 ----
  console.log('\n════ 税费敏感性（收入不变，只改税率）════');
  const revCny = S.revenueCny;
  for (const rate of [0.08, 0.10, 0.12, 0.15, 0.18, 0.20]) {
    const delta = (rate - Number(d.taxRate)) * revCny;
    console.log('  税率 ' + (rate * 100).toFixed(0).padStart(2) + '%  →  利润 ' + cny(S.profitCny - delta));
  }

  console.log('\n════ 未计入利润的行 ════');
  const miss = {};
  for (const o of lines) for (const m of (o.missing || [])) miss[m] = (miss[m] || 0) + 1;
  const mrs = Object.entries(miss).sort((a, b) => b[1] - a[1]);
  if (!mrs.length) console.log('  （无）');
  for (const [k, n] of mrs) console.log('  ' + String(n).padStart(4) + ' 行  ' + k);

  console.log('\n════ 汇率（实际参与折算） ════');
  for (const [code, v] of Object.entries(d.fx || {})) console.log('  ' + code + '  100 ' + code + ' = ' + v.cnyPer100 + ' CNY  （' + (v.rateType || '') + ' ' + (v.publishedAt || '') + '）');
})().catch(e => { console.error('失败：' + e.message); process.exit(1); });

function pct(a, b) { return b ? (Math.round(a / b * 1000) / 10) + '%' : '—'; }
