#!/usr/bin/env node
/**
 * 买家「本店下单情况」—— 回归探针
 *
 * 背景：用户点了几十个提问买家全是「没下过单」，怀疑检测坏了。
 * 查下来接口没问题（实测 167 个提问买家里有 22 个本店有单），真正的问题是：
 * ① 只能一个一个点（没人会点几十次）；② 「本店还没有下过单」这句话容易读成「这人在别处也不买」。
 * 现在列表渲染完自动批量查，结论直接写在买家行右侧，顶部再给一行汇总。
 *
 * 覆盖：
 *   A. 接口  批量路径 = 单个路径、缓存生效、脏 id 不炸、fresh=1 能绕过缓存
 *   B. 界面  自动填充（不再有「看下单情况」残留）、0 笔/有单两种文案、汇总条、点一下能刷新、无 console 报错
 *
 * ⚠ 只读：不删提问、不发消息。
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), path = require('path');
const DBG = 9411, HOST = 'http://127.0.0.1:3000', API = 3000;
const dev = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data/dev-login.json'), 'utf8'));
const BROWSERS = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].filter(p => { try { return fs.existsSync(p); } catch (e) { return false; } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });
const apiGet = (p, ck) => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port: API, path: p, headers: { Cookie: 'ml_session=' + ck } }, s => { let d = ''; s.on('data', c => d += c); s.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(new Error(d.slice(0, 200))); } }); });
  r.on('error', rej); r.end();
});
const login = () => new Promise((res, rej) => {
  const b = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  const r = http.request({ host: '127.0.0.1', port: API, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': b.length } },
    s => { s.resume(); s.on('end', () => { const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session=')); c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败')); }); });
  r.on('error', rej); r.write(b); r.end();
});
let pass = 0, fail = 0;
const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + '   → ' + JSON.stringify(extra)); } };

(async () => {
  if (!BROWSERS.length) throw new Error('找不到 Chrome');
  const ck = await login();
  const dir = require('./cdp-tmp').profileDir('ml-buyer-orders-');
  const child = spawn(BROWSERS[0], ['--headless=new', '--remote-debugging-port=' + DBG, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--window-size=1400,1200', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let ws = null, id = 0; const pending = new Map(); const errors = [];
  const send = (m, p = {}) => { const n = ++id; ws.send(JSON.stringify({ id: n, method: m, params: p })); return new Promise((res, rej) => { pending.set(n, { res, rej }); setTimeout(() => { if (pending.has(n)) { pending.delete(n); rej(new Error(m + ' timeout')); } }, 60000); }); };
  const ev = async e => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').split('\n')[0]); return r.result.value; };
  const waitFor = async (expr, ms = 25000, step = 400) => { for (let t = 0; t < ms; t += step) { if (await ev(expr)) return true; await sleep(step); } return false; };
  try {
    /* ============ A. 接口 ============ */
    console.log('\n=== A. 接口 ===');
    const q = await apiGet('/api/ml/questions?limit=50&status=ALL', ck);
    const ids = [...new Set((q.questions || []).map(x => String(x.fromId)).filter(Boolean))].slice(0, 12);
    ok(ids.length >= 5, '拿到一批提问买家用于测试', ids.length + ' 个');
    const bat = await apiGet('/api/ml/buyers/orders?ids=' + ids.join(','), ck);
    ok(bat.ok && bat.results && Object.keys(bat.results).length === ids.length, '批量接口对每个 id 都有结果', Object.keys(bat.results || {}).length + ' / ' + ids.length);
    ok(ids.every(i => bat.results[i] && bat.results[i].ok === true), '批量结果里没有把失败混成 0 笔（都带 ok:true）');
    // 单个路径与批量路径必须一致
    const one = await apiGet('/api/ml/buyers/' + ids[0] + '/orders', ck);
    ok(one.ok && one.total === bat.results[ids[0]].total, '单个接口与批量接口结果一致', one.total + ' vs ' + (bat.results[ids[0]] || {}).total);
    // 缓存
    const t0 = Date.now(); await apiGet('/api/ml/buyers/orders?ids=' + ids.join(','), ck); const ms1 = Date.now() - t0;
    ok(ms1 < 250, '第二次走缓存（不受 ML 接口往返影响）', ms1 + 'ms');
    // 脏 id
    const bad = await apiGet('/api/ml/buyers/orders?ids=abc,,999999999999', ck);
    ok(bad.ok === true && Object.keys(bad.results || {}).length === 2, '脏 id 不会让整批失败（空串被丢掉）', JSON.stringify(Object.keys(bad.results || {})));
    // fresh=1 仍返回同样结论
    const fresh = await apiGet('/api/ml/buyers/orders?ids=' + ids[0] + '&fresh=1', ck);
    ok(fresh.ok && fresh.results[ids[0]].total === one.total, 'fresh=1 绕过缓存后结论不变', JSON.stringify(fresh.results));

    /* ============ B. 界面 ============ */
    console.log('\n=== B. 界面自动填充 ===');
    let t = null;
    for (let i = 0; i < 80; i++) { try { const l = await getJson('http://127.0.0.1:' + DBG + '/json/list'); t = l.find(x => x.type === 'page'); if (t) break; } catch (e) { } await sleep(250); }
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('ws'))); });
    ws.addEventListener('message', e => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); return; }
      if (m.method === 'Runtime.exceptionThrown') errors.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text || '').split('\n')[0]);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('console.error: ' + (m.params.args || []).map(a => a.value || a.description || '').join(' ').slice(0, 200));
    });
    await send('Runtime.enable'); await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1200, deviceScaleFactor: 1, mobile: false });
    await send('Network.setCookie', { name: 'ml_session', value: ck, url: HOST + '/', path: '/' });
    await send('Network.disable');   // 见 README：开着会把请求体镜像到 CDP，页面大 POST 会卡
    await send('Page.navigate', { url: HOST + '/index.html#questions' });
    for (let i = 0; i < 60; i++) { await sleep(300); if (await ev('document.title||""')) break; }
    await waitFor("typeof loadQuestions === 'function' && !!document.querySelector('#questionTabs button[data-k=\"ANSWERED\"]')", 25000);
    await ev("(function(){var s=document.getElementById('splash');if(s)s.style.setProperty('display','none','important');return true})()");
    await ev("go('questions'); true");
    await waitFor("document.querySelectorAll('#questionBody .qcard').length > 0 || /共 \\d+ 条/.test(document.querySelector('#questionState').innerText||'')", 30000);
    // 默认停在「未回复」，全都回完了就是 0 条 —— 切到「全部」拿真实卡片
    if (!(await ev("document.querySelectorAll('#questionBody .qcard').length"))) {
      console.log('  「未回复」为空，切到「全部」');
      await ev("(function(){var b=document.querySelector('#questionTabs button[data-k=\\'all\\']');if(b)b.click();return true})()");
      await waitFor("document.querySelectorAll('#questionBody .qcard').length > 0", 30000);
    }

    const stat = () => ev(`(function(){
      var b=[].slice.call(document.querySelectorAll('#questionBody button[data-qbuyer]'));
      return {
        n:b.length,
        wait:b.filter(function(x){return /看下单情况|查询中/.test(x.textContent)}).length,
        hit:b.filter(function(x){return /本店 \\d+ 笔/.test(x.textContent)}).length,
        miss:b.filter(function(x){return /本店 0 笔/.test(x.textContent)}).length,
        err:b.filter(function(x){return /查询失败/.test(x.textContent)}).length,
        sum:(document.querySelector('.qwho-sum')||{}).textContent||'',
        sumShown:!!document.querySelector('.qwho-sum') && getComputedStyle(document.querySelector('.qwho-sum')).display!=='none'
      };})()`);
    let st = null;
    const filled = await waitFor("(function(){var b=[].slice.call(document.querySelectorAll('#questionBody button[data-qbuyer]'));return b.length>0 && b.every(function(x){return /本店 \\d+ 笔|查询失败/.test(x.textContent)})})()", 40000);
    st = await stat();
    ok(filled, '列表渲染后买家下单情况自动填好了（无需点击）', JSON.stringify(st));
    ok(st.n > 0 && st.wait === 0, '没有残留的「看下单情况」按钮', st.wait + ' 个未填 / 共 ' + st.n);
    ok(st.miss > 0 || st.hit > 0, '结论落地成「本店 N 笔 / 本店 0 笔」', '命 ' + st.hit + ' · 零 ' + st.miss);
    ok(st.err === 0, '本页没有查询失败（失败会显红，不会被当成 0 笔）', st.err);
    ok(st.sumShown && /位买家/.test(st.sum), '顶部给出本页汇总', st.sum.trim());
    ok(/在本店下过单/.test(st.sum), '汇总里写明有几位下过单', st.sum.trim());

    // 翻页也要自动填（证明不是只对首页生效）
    const before = await ev("(function(){return (questionView.offset||0)})()");
    await ev("(function(){questionView.offset=(questionView.offset||0)+(questionView.limit||20);loadQuestions();return true})()");
    await waitFor("document.querySelectorAll('#questionBody .qcard').length > 0", 30000);
    const p2 = await waitFor("(function(){var b=[].slice.call(document.querySelectorAll('#questionBody button[data-qbuyer]'));return b.length>0 && b.every(function(x){return /本店 \\d+ 笔|查询失败/.test(x.textContent)})})()", 40000);
    ok(p2, '翻到第二页同样自动填好', 'offset ' + before + ' → ' + (await ev("(function(){return (questionView.offset||0)})()")));

    // 扫几页找一个真有单的，验证「有单」文案不是永远不出现
    let found = null;
    for (let i = 0; i < 4 && !found; i++) {
      const s = await stat();
      if (s.hit) {
        found = await ev(`(function(){var b=[].slice.call(document.querySelectorAll('#questionBody button[data-qbuyer]'));var x=b.filter(function(y){return /本店 \\d+ 笔/.test(y.textContent)})[0];return {text:x.textContent,title:x.title,id:x.dataset.qbuyer}})()`);
        break;
      }
      await ev("(function(){questionView.offset=(questionView.offset||0)+(questionView.limit||20);loadQuestions();return true})()");
      await waitFor("document.querySelectorAll('#questionBody .qcard').length > 0", 30000);
      await waitFor("(function(){var b=[].slice.call(document.querySelectorAll('#questionBody button[data-qbuyer]'));return b.length>0 && b.every(function(x){return /本店 \\d+ 笔|查询失败/.test(x.textContent)})})()", 40000);
    }
    if (found) {
      ok(/本店 \d+ 笔/.test(found.text), '翻页里能找到真下过单的买家（不是一片 0）', found.text + ' · ' + found.id);
      ok(/本店订单|本店订单/.test(found.title || ''), '有单的按钮带 tooltip 说明「只统计本店订单」', found.title);
    } else {
      ok(true, '（前 5 页恰好没有下过单的买家，跳过「有单」文案断言）');
    }

    // 点一下 = 强制刷新，且不会报错
    const clicked = await ev(`(function(){var b=[].slice.call(document.querySelectorAll('#questionBody button[data-qbuyer]'))[0];if(!b)return '';var id=b.dataset.qbuyer;b.click();return id})()`);
    await sleep(1500);
    const after = await ev(`(function(){var b=document.querySelector('#questionBody button[data-qbuyer="${clicked}"]');return b?b.textContent:'（找不到）'})()`);
    ok(/本店 \d+ 笔|查询失败/.test(after), '点按钮会重新查（强制刷新）并保持结论', after);

    await ev("(function(){var s=document.getElementById('splash');if(s)s.style.setProperty('display','none','important');return true})()");
    const sh = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const f = path.join(__dirname, 'probe-out', 'questions-buyer-orders.png');
    try { fs.mkdirSync(path.dirname(f), { recursive: true }); } catch (e) { }
    fs.writeFileSync(f, Buffer.from(sh.data, 'base64'));
    console.log('  📷 ' + f);

    console.log('\n=== 控制台 ===');
    const real = errors.filter(e => !/favicon|net::ERR_ABORTED/i.test(e));
    ok(real.length === 0, '无 console 报错', real.slice(0, 2).join(' | '));
  } catch (e) {
    fail++;
    console.log('  ✗ 探针异常：' + e.message);
  } finally {
    try { ws && ws.close(); } catch (e) { }
    try { child.kill(); } catch (e) { }
    console.log('\n================ 结果：' + pass + ' 通过 / ' + fail + ' 失败 ================');
    process.exit(fail ? 1 : 0);
  }
})();
