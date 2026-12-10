#!/usr/bin/env node
/**
 * probe-order-fees.js —— 平台到底还扣了什么（只读，直连美客多 API）
 *
 * 利润页只用了 order_items.sale_fee + shipment.costs + order.taxes。
 * 这个探针把原始订单里的其他钱都翻出来：
 *   · payments[].taxes_amount      平台代扣的真实税费（对比我们按 8% 估的）
 *   · payments[].fee_details       Mercado Pago 手续费 / 分期手续费（是否已含在 sale_fee 里）
 *   · payments[].status            refunded / cancelled 的付款 —— 退款有没有被识别
 *   · order.tags                   not_delivered / fraud 之类的标记
 *
 * 用法：node probe-order-fees.js [from] [to]      默认上个月整月
 */
'use strict';
const fs = require('fs');
const path = require('path');

let ProxyAgent, setGlobalDispatcher;
try { ({ ProxyAgent, setGlobalDispatcher } = require('undici')); } catch (e) { console.error('缺少 undici'); process.exit(1); }
const PROXY = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || 'http://127.0.0.1:7897';
setGlobalDispatcher(new ProxyAgent(PROXY));

const API = 'https://api.mercadolibre.com';
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'configs', 'admin.json'), 'utf8'));
if (!cfg.mlAccessToken) { console.error('配置里没有 mlAccessToken'); process.exit(1); }
const H = { Accept: 'application/json', Authorization: 'Bearer ' + cfg.mlAccessToken };
const SELLER = cfg.mlUserId;

async function api(p) {
  const r = await fetch(API + p, { headers: H, signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let d = null; try { d = text ? JSON.parse(text) : null; } catch { d = { raw: text.slice(0, 300) }; }
  return { status: r.status, data: d };
}
const d2 = (x) => String(x).padStart(2, '0');
const fmtDay = (dt) => dt.getFullYear() + '-' + d2(dt.getMonth() + 1) + '-' + d2(dt.getDate());
const money = (v) => (v === null || v === undefined || !isFinite(v)) ? '—' : (Math.round(v * 100) / 100).toLocaleString('zh-CN');

(async () => {
  const args = process.argv.slice(2);
  let from, to;
  if (args.length >= 2) { from = args[0]; to = args[1]; }
  else { const now = new Date(); from = fmtDay(new Date(now.getFullYear(), now.getMonth() - 1, 1)); to = fmtDay(new Date(now.getFullYear(), now.getMonth(), 0)); }
  console.log('卖家 ' + SELLER + ' · 区间 ' + from + ' ~ ' + to + '（巴西时间）\n');

  const q = `order.date_created.from=${from}T00:00:00.000-03:00&order.date_created.to=${to}T23:59:59.999-03:00`;
  const all = [];
  let offset = 0, total = Infinity;
  while (all.length < total) {
    const r = await api(`/orders/search?seller=${SELLER}&${q}&sort=date_asc&limit=50&offset=${offset}`);
    if (r.status !== 200) { console.error('拉订单失败 ' + r.status + '：' + JSON.stringify(r.data).slice(0, 200)); break; }
    const rows = r.data.results || [];
    total = Number(r.data.paging && r.data.paging.total || rows.length);
    all.push(...rows);
    offset += rows.length;
    process.stdout.write('\r  已拉 ' + all.length + ' / ' + total + ' 单');
    if (!rows.length) break;
  }
  console.log('\n');

  const A = {
    orders: all.length,
    orderStatus: {}, payStatus: {}, tags: {},
    revenue: 0, saleFee: 0, payTotal: 0, payTaxes: 0, payFeeDetails: 0,
    refundedOrders: [], refundedAmount: 0,
    taxNonNull: 0, taxSample: null,
    feeDetailKinds: {},
  };
  for (const o of all) {
    const st = String(o.status || '') + (o.status_detail ? '/' + o.status_detail : '');
    A.orderStatus[st] = (A.orderStatus[st] || 0) + 1;
    (o.tags || []).forEach(t => A.tags[t] = (A.tags[t] || 0) + 1);
    if (o.taxes && o.taxes.amount !== null && o.taxes.amount !== undefined) A.taxNonNull++;

    for (const it of (o.order_items || [])) {
      A.revenue += (Number(it.unit_price) || 0) * (Number(it.quantity) || 1);
      A.saleFee += (Number(it.sale_fee) || 0) * (Number(it.quantity) || 1);
    }
    let refundedHere = 0;
    for (const p of (o.payments || [])) {
      const ps = String(p.status || '') + (p.status_detail ? '/' + p.status_detail : '');
      A.payStatus[ps] = (A.payStatus[ps] || 0) + 1;
      A.payTotal += Number(p.total_paid_amount ?? p.transaction_amount) || 0;
      if (p.taxes_amount !== null && p.taxes_amount !== undefined) {
        A.payTaxes += Number(p.taxes_amount) || 0;
        if (!A.taxSample) A.taxSample = { orderId: o.id, taxes_amount: p.taxes_amount, total: p.total_paid_amount ?? p.transaction_amount };
      }
      for (const f of (p.fee_details || [])) {
        A.payFeeDetails += Number(f.amount) || 0;
        const k = f.type + '/' + f.fee_payer;
        A.feeDetailKinds[k] = (A.feeDetailKinds[k] || 0) + 1;
      }
      if (/refund|cancel/i.test(String(p.status || ''))) refundedHere += Number(p.total_paid_amount ?? p.transaction_amount) || 0;
    }
    if (refundedHere) { A.refundedOrders.push({ id: o.id, status: st, amount: refundedHere }); A.refundedAmount += refundedHere; }
  }

  console.log('════ 订单状态 ════');
  for (const [k, n] of Object.entries(A.orderStatus).sort((a, b) => b[1] - a[1])) console.log('  ' + String(n).padStart(5) + '  ' + k);
  console.log('\n════ 付款(payments)状态 ════');
  for (const [k, n] of Object.entries(A.payStatus).sort((a, b) => b[1] - a[1])) console.log('  ' + String(n).padStart(5) + '  ' + k);
  if (Object.keys(A.tags).length) {
    console.log('\n════ 订单标签 ════');
    for (const [k, n] of Object.entries(A.tags).sort((a, b) => b[1] - a[1])) console.log('  ' + String(n).padStart(5) + '  ' + k);
  }

  console.log('\n════ 金额口径（当地币 BRL，全量订单）════');
  console.log('  订单商品金额合计        ' + money(A.revenue).padStart(14));
  console.log('  sale_fee 合计（佣金）   ' + money(A.saleFee).padStart(14) + '  ' + pct(A.saleFee, A.revenue));
  console.log('  payments 实付合计       ' + money(A.payTotal).padStart(14));
  console.log('  payments.taxes_amount   ' + money(A.payTaxes).padStart(14) + '  （order.taxes 有值 ' + A.taxNonNull + ' 单 / ' + A.orders + '）');
  console.log('  payments.fee_details    ' + money(A.payFeeDetails).padStart(14) + '  ' + pct(A.payFeeDetails, A.revenue));
  if (A.taxSample) console.log('    样本：order ' + A.taxSample.orderId + '  taxes_amount=' + A.taxSample.taxes_amount + '  total=' + A.taxSample.total);

  console.log('\n════ fee_details 类型 ════');
  if (!Object.keys(A.feeDetailKinds).length) console.log('  （接口没返回 fee_details —— 佣金只体现在 sale_fee 里）');
  for (const [k, n] of Object.entries(A.feeDetailKinds).sort((a, b) => b[1] - a[1])) console.log('  ' + String(n).padStart(5) + ' 次  ' + k);

  console.log('\n════ 已退款的付款 ════');
  console.log('  共 ' + A.refundedOrders.length + ' 单，退款金额 ' + money(A.refundedAmount) + ' ' + (cfg.mlSite === 'MLB' ? 'BRL' : ''));
  // 按「订单状态」分组：状态是 cancelled 的已被利润表排除；状态是 paid 的却被退了钱 = 被算成正常单
  const byOrderStatus = {};
  let leakedRevenue = 0, leakedCount = 0;
  for (const x of A.refundedOrders) {
    const dead = /cancelled|invalid/i.test(x.status) || /refund|cancel/i.test(x.status);
    const k = dead ? '已被排除（' + x.status + '）' : '⚠ 未排除（' + x.status + '）';
    byOrderStatus[k] = byOrderStatus[k] || { n: 0, amount: 0 };
    byOrderStatus[k].n++; byOrderStatus[k].amount += x.amount;
    if (!dead) { leakedCount++; leakedRevenue += x.amount; }
  }
  for (const [k, v] of Object.entries(byOrderStatus).sort((a, b) => b[1].amount - a[1].amount)) {
    console.log('  ' + String(v.n).padStart(4) + ' 单  ' + money(v.amount).padStart(12) + '  ' + k);
  }
  if (leakedCount) {
    console.log('\n  ⚠ ' + leakedCount + ' 单已退款但订单状态仍是 paid → 利润表把它们当正常单算了收入');
    console.log('     涉及订单金额 ' + money(leakedRevenue) + ' BRL（这就是「多算的利润」里最实的一块）');
  }
  console.log('\n  明细（前 20 单）：');
  for (const x of A.refundedOrders.slice(0, 20)) console.log('    order ' + x.id + '  订单状态 ' + x.status + '  退款 ' + money(x.amount));
  if (A.refundedOrders.length > 20) console.log('    … 还有 ' + (A.refundedOrders.length - 20) + ' 单');

  console.log('\n════ 结论提示 ════');
  const taxRate8 = A.revenue * 0.08;
  console.log('  我们按 8% 估的税：' + money(taxRate8));
  console.log('  平台 payments 里真实 taxes_amount：' + money(A.payTaxes) + (A.payTaxes ? '（真按这个算，差额 ' + money(A.payTaxes - taxRate8) + '）' : '（巴西站不返回，只能估）'));
})().catch(e => { console.error('失败：' + e.message); process.exit(1); });

function pct(a, b) { return b ? (Math.round(a / b * 1000) / 10) + '%' : '—'; }
