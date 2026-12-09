#!/usr/bin/env node
/**
 * audit-body-limits.js —— 验证请求体限额分级真的生效
 *
 * 背景：以前全局 `express.json({limit:'20mb'})`，等于给未登录的 /api/auth/login
 * 也开了一个「一次 POST 20MB 进内存」的口子。现在全局 256KB，只有两个报告导出
 * 路由用 20MB，并且统一拒绝压缩请求体（inflate:false）。
 *
 * ⚠️ 遵守「探针只读」铁律（见 README）：这里的 POST 全部打在
 *    ① 一个**不存在的路径** /api/__probe_body_limit —— 只经过 body 解析层，解析完就 404，不碰任何业务；
 *    ② /api/ml/profit/report.pdf —— 只发不带 <!DOCTYPE> 的垃圾，路由在生成 PDF 之前就 400 返回，
 *       不写文件、不发邮件、不动配置。
 *    任何一条都不会改到线上数据。
 *
 * 断言：
 *   1) 报告导出能收 1MB body（返回业务错误 400，不是 413）
 *   2) 普通请求 1MB body 直接 413
 *   3) gzip 压缩体被拒（4xx，且是 JSON 而不是 HTML 堆栈）
 *   4) 畸形 JSON 仍然是 400 JSON
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT || 3000);
// 不存在的路径：body 解析层照常走，解析完 404，绝不会碰到业务/写盘
const NOWHERE_PATH = '/api/__probe_body_limit';
const BASE = { host: '127.0.0.1', port: PORT };

let pass = 0, fail = 0;
const ok = (c, label, extra) => { if (c) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label + (extra ? '   → ' + extra : '')); } };

function login() {
  const dev = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-data', 'dev-login.json'), 'utf8'));
  const body = Buffer.from(JSON.stringify({ username: dev.username, password: dev.password }));
  return new Promise((res, rej) => {
    const r = http.request({ ...BASE, path: '/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      s => {
        s.resume();
        s.on('end', () => {
          const c = [].concat(s.headers['set-cookie'] || []).find(v => v.startsWith('ml_session='));
          c ? res(decodeURIComponent(c.split(';')[0].slice(11))) : rej(new Error('登录失败'));
        });
      });
    r.on('error', rej); r.write(body); r.end();
  });
}

function post(ck, p, payload, extraHeaders = {}) {
  return new Promise((res, rej) => {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const r = http.request({
      ...BASE, path: p, method: 'POST',
      headers: { Cookie: 'ml_session=' + ck, 'Content-Type': 'application/json', 'Content-Length': buf.length, ...extraHeaders },
    }, s => { let d = ''; s.on('data', c => d += c); s.on('end', () => res({ code: s.statusCode, body: d, type: s.headers['content-type'] || '' })); });
    r.on('error', rej); r.write(buf); r.end();
  });
}

(async () => {
  const ck = await login();
  console.log('  登录 OK\n');

  // 1) 导出路由：1MB 应该能进到业务逻辑（400 缺报告内容，或 200）
  //    故意不带 <!DOCTYPE html>：路由会立刻回 400，不去真的开 Chrome 生成 PDF
  const big = JSON.stringify({ html: 'x'.repeat(1024 * 1024) });
  const a = await post(ck, '/api/ml/profit/report.pdf', big);
  ok(a.code !== 413, '报告导出仍能收 1MB body（不是 413）', 'code=' + a.code + ' ' + a.body.slice(0, 80));

  // 2) 普通接口：1MB 应当 413
  const b = await post(ck, NOWHERE_PATH, JSON.stringify({ keyword: 'x'.repeat(1024 * 1024) }));
  ok(b.code === 413, '普通接口 1MB body 被拦（413）', 'code=' + b.code);

  // 3) gzip 压缩体：应当 4xx 且是 JSON
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ keyword: 'a' })));
  const c = await post(ck, NOWHERE_PATH, gz, { 'Content-Encoding': 'gzip' });
  ok(c.code >= 400 && c.code < 500, 'gzip 请求体被拒（4xx）', 'code=' + c.code);
  ok(/json/i.test(c.type), '拒绝时回的是 JSON 而不是 HTML 堆栈', c.type);

  // 4) 畸形 JSON
  const d = await post(ck, NOWHERE_PATH, '{oops');
  ok(d.code === 400 && /json/i.test(d.type), '畸形 JSON 回 400 JSON', 'code=' + d.code + ' ' + d.type);

  console.log('\n' + (fail === 0 ? '全部通过' : '有失败') + '：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：' + e.message); process.exit(1); });
