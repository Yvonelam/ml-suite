#!/usr/bin/env node
/**
 * probe-shipment-fees.js —— 运费/平台扣费结构取样（只读，直连美客多 API）
 * 取 N 个 11 月订单，打印 shipment 与 costs 的完整结构，看有没有「卖家实际承担但我们没取」的字段。
 * 用法：node probe-shipment-fees.js [n]
 */
'use strict';
const fs = require('fs');
const path = require('path');
let ProxyAgent, setGlobalDispatcher;
try { ({ ProxyAgent, setGlobalDispatcher } = require('undici')); } catch (e) { console.error('缺 undici'); process.exit(1); }
setGlobalDispatcher(new ProxyAgent(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || 'http://127.0.0.1:7897'));

const API = 'https://api.mercadolibre.com';
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'configs', 'admin.json'), 'utf8'));
const H = { Accept: 'application/json', Authorization: 'Bearer ' + cfg.mlAccessToken };
async function api(p) {
  const r = await fetch(API + p, { headers: H, signal: AbortSignal.timeout(45000) });
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, data: d };
}
const pick = (o, keys) => { const r = {}; for (const k of keys) if (o && o[k] !== undefined) r[k] = o[k]; return r; };

(async () => {
  const n = Number(process.argv[2] || 5);
  const q = 'order.date_created.from=2026-11-05T00:00:00.000-03:00&order.date_created.to=2026-11-25T23:59:59.999-03:00';
  const r = await api(`/orders/search?seller=${cfg.mlUserId}&${q}&order.status=paid&sort=date_asc&limit=${n}`);
  if (r.status !== 200) { console.error('拉订单失败', r.status, JSON.stringify(r.data).slice(0, 200)); process.exit(1); }
  const orders = r.data.results || [];
  console.log('取样 ' + orders.length + ' 单\n');
  for (const o of orders) {
    const sid = String(o.shipping && o.shipping.id || '');
    const price = (o.order_items || []).reduce((s, it) => s + Number(it.unit_price) * Number(it.quantity), 0);
    const fee = (o.order_items || []).reduce((s, it) => s + Number(it.sale_fee || 0) * Number(it.quantity), 0);
    console.log('── order ' + o.id + '  售价 ' + price.toFixed(2) + ' ' + o.currency_id + '  佣金 ' + fee.toFixed(2) + '  shipment ' + sid);
    const costs = await api('/marketplace/shipments/' + sid + '/costs');
    const costs2 = costs.status === 200 ? costs : await api('/shipments/' + sid + '/costs?seller_id=' + cfg.mlUserId);
    const d = costs2.data || {};
    console.log('   costs: ' + JSON.stringify(pick(d, ['gross_amount', 'base_cost', 'shipping_fee', 'currency_id', 'discounts'])).slice(0, 300));
    if (Array.isArray(d.senders)) console.log('   senders: ' + JSON.stringify(d.senders.map(s => pick(s, ['user_id', 'cost', 'type', 'name']))).slice(0, 300));
    if (Array.isArray(d.receivers)) console.log('   receivers: ' + JSON.stringify(d.receivers.map(s => pick(s, ['user_id', 'cost', 'type']))).slice(0, 300));
    const sh = await api('/shipments/' + sid);
    if (sh.status === 200) {
      const s = sh.data || {};
      console.log('   shipment: ' + JSON.stringify(pick(s, ['status', 'mode', 'logistic_type', 'base_cost', 'shipping_option'])).slice(0, 400));
      console.log('   shipping_option: ' + JSON.stringify(pick(s.shipping_option, ['id', 'name', 'cost', 'list_cost', 'currency_id', 'delivery_type'])).slice(0, 300));
    } else console.log('   shipment 取不到：' + sh.status);
    console.log('');
  }
})().catch(e => { console.error('失败：' + e.message); process.exit(1); });
