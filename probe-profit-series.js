#!/usr/bin/env node
/**
 * probe-profit-series.js —— 「按系列填成本」是否真的生效（会短暂改数据，finally 逐字节还原）
 *
 * 验证链：
 *   1) 给某个系列写 series:<型号> 成本 → 列表接口能带回来
 *   2) 把该系列某条 Listing 自己的成本清空 → 订单利润应该自动用系列值
 *   3) 清空后单件成本 = (系列成本 + 系列头程) × 汇率
 *   4) 还原：先 PUT 回原值（顺带清缓存），再用备份字节覆盖文件
 *
 * 用法：node probe-profit-series.js
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const COST_FILE = path.join(ROOT, 'auth-data', 'data', 'admin', 'product-profit.json');

const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'auth-data', 'dev-login.json'), 'utf8'));

function req(method, p, body, ck) {
  return new Promise((res, rej) => {
    const buf = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method,
      headers: { ...(buf ? { 'Content-Type': 'application/json', 'Content-Length': buf.length } : {}), ...(ck ? { Cookie: 'ml_session=' + ck } : {}) } },
      s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) { } res({ code: s.statusCode, json: j, body: d }); }); });
    r.on('error', rej); r.setTimeout(600000, () => { r.destroy(); rej(new Error('超时')); });
    if (buf) r.write(buf);
    r.end();
  });
}
function loginCk() {
  return new Promise((res, rej) => {
    const b = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': b.length } },
      s => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败')); }); });
    r.on('error', rej); r.write(b); r.end();
  });
}
const d2 = x => String(x).padStart(2, '0');
const day = dt => dt.getFullYear() + '-' + d2(dt.getMonth() + 1) + '-' + d2(dt.getDate());
const money = v => (Math.round((Number(v) || 0) * 100) / 100).toFixed(2);

let pass = 0, fail = 0;
const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + (extra ? ' → ' + extra : '')); } };

(async () => {
  const backup = fs.readFileSync(COST_FILE);
  const original = JSON.parse(backup.toString('utf8'));
  let ck = null;
  try {
    ck = await loginCk();

    const ls = await req('GET', '/api/ml/profit/listings?refresh=1', null, ck);
    const items = (ls.json && ls.json.items) || [];
    const bySeries = {};
    for (const it of items) { if (it.series && it.series !== '未识别型号') (bySeries[it.series] = bySeries[it.series] || []).push(it); }
    const pick = Object.entries(bySeries).sort((a, b) => b[1].length - a[1].length)[0];
    if (!pick) { console.log('没有 ≥2 个链接的系列，跳过'); return; }
    const [ser, members] = pick;
    console.log('用系列 ' + ser + '（' + members.length + ' 个链接）做验证\n');
    ok(members.every(m => 'series' in m), '列表接口给每条 Listing 都带上了 series');

    // 选一条有自己成本的成员来清空
    const target = members.find(m => m.cost && m.cost.costCny !== '' && m.cost.costCny != null) || members[0];
    const ownSaved = { ...(original[target.id] || {}) };
    console.log('  目标 Listing：' + target.id + '（原成本 ' + JSON.stringify(ownSaved) + '）');

    const SER_COST = 41.5, SER_FREIGHT = 41.5;   // 刻意用与现有一切都不同的数

    // 1) 写系列值 + 把目标 Listing 自己的成本清空
    let r = await req('PUT', '/api/ml/profit/items', { items: [
      { id: 'series:' + ser, costCny: SER_COST, freightCny: SER_FREIGHT, otherFee: 0 },
      { id: target.id, costCny: '', freightCny: '', otherFee: '' },
    ] }, ck);
    ok(r.code === 200 && r.json && r.json.ok, '保存系列成本 + 清空该 Listing 自有成本', JSON.stringify(r.json));

    // 2) 列表接口应带回系列值
    const ls2 = await req('GET', '/api/ml/profit/listings?refresh=1', null, ck);
    const got = ((ls2.json && ls2.json.items) || []).find(x => x.id === target.id);
    ok(!!(got && got.seriesCost && Number(got.seriesCost.freightCny) === SER_FREIGHT), '列表接口带回 seriesCost', JSON.stringify(got && got.seriesCost));

    // 3) 订单利润应改用系列值：单件成本(CNY) = 41.5 + 41.5 = 83
    const to = day(new Date()), from = day(new Date(Date.now() - 29 * 86400000));
    const po = await req('GET', '/api/ml/profit/orders?from=' + from + '&to=' + to + '&refresh=1', null, ck);
    const lines = ((po.json && po.json.orders) || []).filter(o => o.itemId === target.id && o.costCny != null && o.qty > 0);
    const perUnit = lines.length ? lines.map(o => o.costCny / o.qty) : [];
    const avg = perUnit.length ? perUnit.reduce((a, b) => a + b, 0) / perUnit.length : 0;
    console.log('  该 Listing 近 30 天行数 ' + lines.length + '，单件成本均值 ¥' + money(avg) + '（期望 ≈ 83）');
    ok(lines.length > 0, '该 Listing 近 30 天有订单可验证', '行数 0');
    ok(lines.length > 0 && Math.abs(avg - (SER_COST + SER_FREIGHT)) < 0.5, '清空自有成本后，利润按系列值计算（单件 ¥83）', '实际 ¥' + money(avg));
  } catch (e) {
    fail++; console.log('  ✗ 探针异常：' + e.message);
  } finally {
    // 还原：先 PUT 回原值（顺带 dropProfitCaches），再用备份字节覆盖，保证文件逐字节一致
    try {
      const rows = Object.keys(original).filter(id => !id.startsWith('series:')).map(id => ({ id, costCny: original[id].costCny, freightCny: original[id].freightCny, otherFee: original[id].otherFee || '' }));
      if (ck && rows.length) await req('PUT', '/api/ml/profit/items', { items: rows }, ck);
    } catch (e) { console.log('  还原（PUT）失败：' + e.message); }
    try { fs.writeFileSync(COST_FILE, backup); console.log('  ✓ 成本文件已逐字节还原'); } catch (e) { console.log('  还原失败：' + e.message); }
    console.log('\n  ' + (fail ? '失败 ' + fail + ' 项' : '全部通过') + '：' + pass + ' 通过 / ' + fail + ' 失败\n');
    process.exit(fail ? 1 : 0);
  }
})();
