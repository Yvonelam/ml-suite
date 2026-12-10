#!/usr/bin/env node
/**
 * probe-profit-save-cache.js —— 「保存了成本，利润却不按新数据算」专项回归
 *
 * 2026-12-10 的 bug：订单利润缓存的 key 是 `ads-v2-total|<uid>|...`，而保存成本后
 * 清理缓存按 `<uid>|` 前缀删 —— 前缀对不上，一条都没删掉。于是保存完 30 秒内
 * 切到利润页（初始加载不带 refresh），拿到的还是按旧成本算的结果。
 *
 * 这个探针**会短暂改一条成本的「其他费用」再精确还原**（整文件备份 → 逐字节写回 → 校验），
 * 因为它要验证的正是写接口之后缓存有没有失效。任何一步失败都会在 finally 里还原。
 *
 * 断言：
 *   1) 第一次查询 cached=false（真算）
 *   2) 立刻再查 cached=true（说明缓存确实在生效，第 4 步才有意义）
 *   3) 保存一条成本后，不带 refresh 再查 cached=false（缓存被清掉了）
 *   4) 该 Listing 的 cost 变化与改动金额一致（新数据真的进了计算）
 *   5) 还原后文件与备份逐字节一致
 *
 * 用法：node probe-profit-save-cache.js [YYYY-MM-DD]   （默认今天，单天最快）
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const today = (() => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); })();
const DAY = process.argv[2] || today;

let pass = 0, fail = 0;
const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + (extra ? '   → ' + extra : '')); } };

function login() {
  const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'auth-data', 'dev-login.json'), 'utf8'));
  const body = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      s => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败')); }); });
    r.on('error', rej); r.write(body); r.end();
  });
}
function req(ck, p, method = 'GET', bodyObj) {
  const payload = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj));
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { Cookie: 'ml_session=' + ck, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) } },
      s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) { } res({ code: s.statusCode, json: j, body: d }); }); });
    r.on('error', rej); r.setTimeout(200000); if (payload) r.write(payload); r.end();
  });
}

(async () => {
  const uid = 'admin';
  const file = path.join(ROOT, 'auth-data', 'data', uid, 'product-profit.json');
  const bak = file + '.probe-bak';
  const original = fs.readFileSync(file);
  fs.writeFileSync(bak, original);
  let restored = false, ck = null, forced = null;
  const restore = () => { try { fs.writeFileSync(file, fs.readFileSync(bak)); fs.unlinkSync(bak); restored = true; } catch (e) { console.log('  ⚠ 还原失败：' + e.message + '（备份留在 ' + bak + '）'); } };

  try {
    ok(fs.readFileSync(file).equals(original), '已备份 product-profit.json（' + original.length + ' 字节）');
    const costs = JSON.parse(original.toString('utf8')) || {};
    const ids = Object.keys(costs).filter(id => {
      const c = costs[id] || {};
      return c.costCny !== '' && c.freightCny !== '' && c.costCny != null && c.freightCny != null;
    });
    if (!ids.length) { console.log('  ⚠ 没有已填成本和头程的 Listing，无法测试'); return; }

    ck = await login();
    const url = '/api/ml/profit/orders?from=' + DAY + '&to=' + DAY;

    console.log('\n  查询 ' + DAY + '（第一次，不带 refresh）…');
    const r1 = await req(ck, url);
    if (!r1.json || r1.json.ok === false) { console.log('  ⚠ 接口不可用：' + String(r1.body).slice(0, 120)); return; }
    ok(r1.json.cached !== true, '第一次查询是真算的（cached 不为 true）', 'cached=' + r1.json.cached);

    console.log('  立刻再查一次（应当命中缓存）…');
    const r2 = await req(ck, url);
    ok(r2.json && r2.json.cached === true, '再查命中缓存（证明缓存确实在生效）', 'cached=' + (r2.json && r2.json.cached));

    // 挑一条本区间真的出过单的 Listing；没有就随便挑一条已填成本的
    const orderItemId = (r1.json.orders || []).map(o => o.itemId).find(id => ids.indexOf(id) >= 0);
    const testId = orderItemId || ids[0];
    const before = { ...costs[testId] }; forced = { id: testId, cost: before };
    const beforeLine = (r1.json.orders || []).find(o => o.itemId === testId) || null;
    const probeOther = Number(before.otherFee || 0) + 0.02;   // 只动 0.02，影响可忽略，但足够看出差异

    const put = await req(ck, '/api/ml/profit/items/' + encodeURIComponent(testId), 'PUT', { costCny: before.costCny, freightCny: before.freightCny, otherFee: probeOther });
    ok(put.code === 200 && put.json && put.json.ok, '改一条成本（' + testId + ' 其他费用 → ' + probeOther + '）', 'code=' + put.code);

    console.log('  保存后立刻再查（不带 refresh）…');
    const r3 = await req(ck, url);
    ok(r3.json && r3.json.cached !== true, '保存后缓存已失效（cached 不为 true）', 'cached=' + (r3.json && r3.json.cached));

    if (beforeLine) {
      const afterLine = (r3.json.orders || []).find(o => o.itemId === testId && o.orderId === beforeLine.orderId) || null;
      if (afterLine) {
        const delta = Number(afterLine.cost) - Number(beforeLine.cost);
        const expect = 0.02 * Number(afterLine.fxRate || 0) * Number(afterLine.qty || 1);
        ok(Math.abs(delta - expect) < 0.005, '这一行的成本按新数据变了（Δ=' + delta.toFixed(4) + '，期望 ' + expect.toFixed(4) + '）',
          'before=' + beforeLine.cost + ' after=' + afterLine.cost);
      } else ok(false, '新结果里找不到同一订单行（订单数据可能已变）');
    } else {
      console.log('  · 该 Listing 当天没有订单，跳过「行成本变化」断言（缓存失效那条已覆盖）');
    }
  } catch (e) {
    console.log('  ✗ 探针异常：' + e.message);
    fail++;
  } finally {
    // 先用原值再 PUT 一次：把服务端缓存也刷回原值（否则未来 30 秒内读到的还是测试数据），
    // 再用备份字节覆盖文件，保证逐字节还原。
    if (ck && forced) { try { await req(ck, '/api/ml/profit/items/' + encodeURIComponent(forced.id), 'PUT', { costCny: forced.cost.costCny, freightCny: forced.cost.freightCny, otherFee: forced.cost.otherFee }); } catch (e) { } }
    restore();
    try {
      const same = fs.readFileSync(file).equals(original);
      ok(same, '成本文件已逐字节还原');
    } catch (e) { ok(false, '还原校验失败：' + e.message); }
    console.log('\n' + (fail === 0 ? '全部通过' : '有失败') + '：' + pass + ' 通过 / ' + fail + ' 失败' + (restored ? '' : '  ⚠ 文件未还原！'));
    process.exitCode = fail ? 1 : 0;
  }
})();
