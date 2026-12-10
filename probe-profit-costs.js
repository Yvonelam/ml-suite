#!/usr/bin/env node
/**
 * probe-profit-costs.js —— 「利润有没有按我保存的成本算」专项诊断
 *
 * 只读：登录后 GET /api/ml/profit/orders，再拿本地 product-profit.json 对账。
 * 断言 / 输出：
 *   1) 已保存成本的 Listing，在订单行上确实带了 cost（并按 fx 换算过）
 *   2) 没算进利润的行，到底是哪一类原因（未保存成本 / 未填成本头程 / 运费缺失 / 无牌价…）
 *   3) 订单里出现的 Listing 有多少压根没保存成本 —— 直接列出 ID
 *
 * 用法：node probe-profit-costs.js [from] [to]     默认最近 7 天
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;

function readDev() { return JSON.parse(fs.readFileSync(path.join(ROOT, 'auth-data', 'dev-login.json'), 'utf8')); }
function users() { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'auth-data', 'users.json'), 'utf8')); } catch (e) { return []; } }

function req(ck, p) {
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'GET', headers: ck ? { Cookie: 'ml_session=' + ck } : {} },
      s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) { } res({ code: s.statusCode, body: d, json: j }); }); });
    r.on('error', rej); r.on('timeout', () => { r.destroy(); rej(new Error('超时')); });
    r.setTimeout(180000);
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
const day = (d) => { const x = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return x.toISOString().slice(0, 10); };

(async () => {
  const me = users().find(u => u.username.toLowerCase() === String(readDev().username).toLowerCase());
  const uid = me ? me.id : 'admin';
  const costFile = path.join(ROOT, 'auth-data', 'data', uid, 'product-profit.json');
  let costs = {};
  try { costs = JSON.parse(fs.readFileSync(costFile, 'utf8')) || {}; } catch (e) { }
  const savedIds = Object.keys(costs);
  console.log('账号：' + (me ? me.username + ' (' + uid + ')' : '(未知，按 admin 读)'));
  console.log('本地已保存成本：' + savedIds.length + ' 个 Listing  →  ' + costFile);
  const filled = savedIds.filter(id => {
    const c = costs[id] || {};
    const ok = (v) => v !== '' && v !== null && v !== undefined;
    return ok(c.costCny) && ok(c.freightCny);
  });
  console.log('其中「成本 + 头程」都填了（能算利润）的：' + filled.length + ' 个');
  if (savedIds.length && filled.length < savedIds.length) {
    const partial = savedIds.filter(id => filled.indexOf(id) < 0);
    console.log('  ⚠ 只填了一半的：' + partial.slice(0, 10).map(id => id + '=' + JSON.stringify(costs[id])).join('  '));
  }

  const args = process.argv.slice(2);
  const to = args[1] || day(new Date());
  const from = args[0] || day(new Date(Date.now() - 6 * 86400000));
  console.log('\n查询区间：' + from + ' ~ ' + to + '（refresh=1）\n');

  const ck = await login();
  const r = await req(ck, '/api/ml/profit/orders?from=' + from + '&to=' + to + '&refresh=1');
  if (r.code !== 200) { console.log('接口返回 ' + r.code + '：' + String(r.body).slice(0, 200)); process.exit(1); }
  const d = r.json || {};
  if (d.ok === false) { console.log('接口业务失败：' + (d.message || d.error)); process.exit(1); }

  const orders = d.orders || [];
  console.log('订单行：' + orders.length + '  有效行：' + (d.totals && d.totals.validLines) + '  匹配到成本的行：' + (d.totals && d.totals.matched));
  if (d.totals) console.log('合计利润：¥' + d.totals.profitCny + '（扣广告后 ¥' + d.totals.profitAfterAdsCny + '）');

  const reasons = {};
  let withCost = 0, costMismatch = [];
  for (const o of orders) {
    if (o.cost != null) withCost++;
    for (const m of (o.missing || [])) reasons[m] = (reasons[m] || 0) + 1;
    // 校验换算：cost 应等于 (成本+头程)*fx*qty + 其他*qty
    const s = costs[o.itemId];
    if (s && o.cost != null && o.fxRate) {
      const expect = (Number(s.costCny) + Number(s.freightCny)) * o.fxRate * o.qty + (Number(s.otherFee) || 0) * o.qty;
      if (Math.abs(expect - o.cost) > 0.02) costMismatch.push({ id: o.itemId, got: o.cost, expect: Math.round(expect * 100) / 100, qty: o.qty, fx: o.fxRate });
    }
  }
  console.log('\n【1】订单行里带上了成本的行：' + withCost + ' / ' + orders.length);
  if (costMismatch.length) {
    console.log('  ⚠ 成本换算对不上（' + costMismatch.length + ' 行）：');
    for (const x of costMismatch.slice(0, 5)) console.log('    ' + x.id + '  qty=' + x.qty + ' fx=' + x.fx + '  得到 ' + x.got + '  期望 ' + x.expect);
  } else if (withCost) {
    console.log('  ✓ 所有带成本的行都与「(成本+头程)×汇率×件数」吻合（说明保存的数据确实参与了计算）');
  }

  console.log('\n【2】没算进利润的原因分布：');
  const rs = Object.entries(reasons).sort((a, b) => b[1] - a[1]);
  if (!rs.length) console.log('  （没有缺项，全部行都算出了利润）');
  for (const [k, n] of rs) console.log('  ' + String(n).padStart(4) + ' 行  ' + k);

  console.log('\n【3】订单里出现、但本地没保存成本的 Listing：');
  const idsInOrders = [...new Set(orders.map(o => o.itemId).filter(Boolean))];
  const missingIds = idsInOrders.filter(id => !costs[id]);
  console.log('  订单涉及 ' + idsInOrders.length + ' 个 Listing，其中 ' + missingIds.length + ' 个没有成本记录');
  if (missingIds.length) {
    for (const id of missingIds.slice(0, 15)) {
      const o = orders.find(x => x.itemId === id);
      console.log('    ' + id + '  ' + String(o && o.title || '').slice(0, 46) + '  (' + (o && o.qty) + ' 件)');
    }
    if (missingIds.length > 15) console.log('    … 还有 ' + (missingIds.length - 15) + ' 个');
  }

  console.log('\n【4】已保存但这段区间没卖过的 Listing：' + savedIds.filter(id => idsInOrders.indexOf(id) < 0).length + ' 个（正常，不影响）');
})().catch(e => { console.error('诊断失败：' + e.message); process.exit(1); });
