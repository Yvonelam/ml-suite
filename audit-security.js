#!/usr/bin/env node
/**
 * audit-security.js —— 安全体检（静态 + 运行时）
 *
 * 只读：不改任何文件、不打任何写接口。跑完打印「问题清单」。
 * 用法：node audit-security.js            （只跑静态）
 *       node audit-security.js --live     （顺带打本机 3000 端口的只读接口）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = __dirname;
const LIVE = process.argv.includes('--live');
const BASE = 'http://127.0.0.1:' + (process.env.PORT || 3000);

const findings = [];
function add(sev, where, what, how) { findings.push({ sev, where, what, how }); }

function read(f) { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch (e) { return ''; } }

/* ---------------- 1. 路由：GET 是否被拿来改状态 ---------------- */
function checkStateChangingGet() {
  const src = read('server.js').split(/\r?\n/);
  const writePat = [
    /saveConfig\(/, /saveAccountConfig\(/, /fs\.writeFileSync/, /fs\.appendFileSync/,
    /db\.prepare\([^)]*(INSERT|UPDATE|DELETE)/i,
    /method:\s*['"](POST|PUT|DELETE)['"]/,
    /\.sendMail\(/, /transporter\.sendMail/,
    /saveReportState\(/, /saveUsers\(/,
  ];
  let cur = null;
  src.forEach((line, i) => {
    const m = line.match(/^app\.(get|post|put|delete|patch)\(\s*['"]([^'"]+)/);
    if (m) { cur = { method: m[1], route: m[2], line: i + 1, hits: [] }; return; }
    if (!cur || cur.method !== 'get') return;
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*')) return;
    for (const p of writePat) if (p.test(line)) { cur.hits.push(t.slice(0, 100)); break; }
  });
  // 重新扫一遍，累积每个 GET 路由体内的写操作
  const routes = [];
  let active = null;
  src.forEach((line, i) => {
    const m = line.match(/^app\.(get|post|put|delete|patch)\(\s*['"]([^'"]+)/);
    if (m) { active = { method: m[1], route: m[2], line: i + 1, hits: [] }; routes.push(active); return; }
    if (!active) return;
    const t = line.trim();
    if (t.startsWith('//')) return;
    for (const p of writePat) if (p.test(line)) { active.hits.push(t.slice(0, 100)); break; }
  });
  for (const r of routes) {
    if (r.method !== 'get' || !r.hits.length) continue;
    add('中', 'server.js:' + r.line + ' GET ' + r.route,
      'GET 接口里出现了写操作（' + r.hits.length + ' 处）',
      r.hits.slice(0, 3).join(' ｜ '));
  }
  return routes.length;
}

/* ---------------- 2. 客户端 IP 是否可伪造 ---------------- */
function checkClientIp() {
  const files = ['server.js', 'auth.js'];
  let raw = 0, guarded = 0;
  for (const f of files) {
    const src = read(f).split(/\r?\n/);
    src.forEach((line, i) => {
      if (/cf-connecting-ip/i.test(line)) {
        raw++;
        // 是否做了「只有来自本机/回环才信」的判断
        const ctx = src.slice(Math.max(0, i - 4), i + 2).join('\n');
        if (/loopback|127\.0\.0\.1|::1|isLocal|trusted/i.test(ctx)) guarded++;
        else add('中', f + ':' + (i + 1), '无条件信任 cf-connecting-ip（可伪造 → 绕过登录限流）', line.trim().slice(0, 110));
      }
    });
  }
  return { raw, guarded };
}

/* ---------------- 3. 安全响应头 ---------------- */
function checkHeaders() {
  const src = read('server.js');
  const need = {
    'X-Content-Type-Options': /X-Content-Type-Options/i,
    'X-Frame-Options': /X-Frame-Options/i,
    'Referrer-Policy': /Referrer-Policy/i,
    'Content-Security-Policy': /Content-Security-Policy/i,
    'Strict-Transport-Security': /Strict-Transport-Security/i,
  };
  for (const [h, re] of Object.entries(need)) {
    if (!re.test(src)) add('低', 'server.js', '没有下发 ' + h + ' 响应头', '可在统一的中间件里补');
  }
}

/* ---------------- 4. 配置接口是否漏密钥 ---------------- */
function checkConfigLeak() {
  const src = read('server.js');
  for (const k of ['smtpPass', 'mlSecret', 'mlAccessToken', 'mlRefreshToken', 'pushToken', 'dmApiKey']) {
    const del = new RegExp('delete\\s+safe\\.' + k);
    if (!del.test(src)) add('高', 'server.js /api/config', '没有剔除敏感字段 ' + k, 'GET /api/config 会把它下发到浏览器');
  }
}

/* ---------------- 5. 源码里有没有硬编码密钥 ---------------- */
function checkHardcodedSecrets() {
  const files = fs.readdirSync(ROOT).filter(f => /\.(js|json|bat|vbs)$/i.test(f) && !/^(package-lock\.json|daily-search-config)/.test(f));
  const pats = [
    [/APP_USR-[0-9a-f-]{20,}/i, '美客多 access token'],
    [/sk-[A-Za-z0-9]{20,}/, 'OpenAI 风格 key'],
    [/ghp_[A-Za-z0-9]{30,}/, 'GitHub token'],
    [/eyJhbGciOi[A-Za-z0-9._-]{40,}/, 'JWT'],
  ];
  for (const f of files) {
    const src = read(f);
    for (const [re, name] of pats) {
      const m = src.match(re);
      if (m) add('高', f, '源码里出现疑似 ' + name, m[0].slice(0, 24) + '…');
    }
  }
}

/* ---------------- 6. 前端转义覆盖 ---------------- */
function checkEscape() {
  const src = read('public/app.js');
  const lines = src.split(/\r?\n/);
  let risky = 0;
  lines.forEach((line, i) => {
    if (!/innerHTML\s*=/.test(line)) return;
    if (!/\$\{/.test(line)) return;
    if (/escHtml|fmtNum|priceStr|fmtDate|String\(|\.length|Math\.|toFixed/.test(line)) return;
    risky++;
    add('中', 'public/app.js:' + (i + 1), 'innerHTML 里有未转义的插值', line.trim().slice(0, 110));
  });
  return { total: lines.filter(l => /innerHTML\s*=/.test(l)).length, risky };
}

/* ---------------- 7. 危险 API ---------------- */
function checkDangerous() {
  const files = fs.readdirSync(ROOT).filter(f => f.endsWith('.js'));
  for (const f of files) {
    const src = read(f).split(/\r?\n/);
    src.forEach((line, i) => {
      if (/\beval\s*\(|new Function\s*\(/.test(line)) add('高', f + ':' + (i + 1), '使用了 eval / new Function', line.trim().slice(0, 90));
      if (/(exec|execSync)\(\s*[`'"]/.test(line) && !/execFileSync/.test(line)) add('中', f + ':' + (i + 1), 'exec 拼接字符串执行命令', line.trim().slice(0, 90));
      if (/rejectUnauthorized\s*:\s*false/.test(line)) add('高', f + ':' + (i + 1), '关闭了 TLS 证书校验', line.trim().slice(0, 90));
      if (/crypto\.createHash\(['"](md5|sha1)['"]\)/.test(line)) add('低', f + ':' + (i + 1), '使用 md5/sha1 做摘要', line.trim().slice(0, 90));
    });
  }
}

/* ---------------- 8. 运行时只读探测 ---------------- */
async function liveChecks() {
  const j = async (p, opt) => {
    try {
      const r = await fetch(BASE + p, { redirect: 'manual', ...opt });
      const ct = r.headers.get('content-type') || '';
      const text = await r.text();
      return { status: r.status, ct, text, headers: r.headers };
    } catch (e) { return { error: e.message }; }
  };

  const home = await j('/');
  if (home.error) { add('高', '运行时', '本机服务打不通：' + home.error, '先 npm run public 或 双击启动公网服务.bat'); return; }
  if (home.status !== 200) add('中', '运行时 GET /', '首页返回 ' + home.status, '');

  for (const h of ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'content-security-policy']) {
    if (!home.headers.get(h)) add('低', '运行时 GET /', '响应缺少 ' + h, '');
  }

  const cfg = await j('/api/config');
  if (cfg.status === 200) {
    let d = null; try { d = JSON.parse(cfg.text); } catch (e) { }
    if (d) {
      for (const k of ['smtpPass', 'mlSecret', 'mlAccessToken', 'mlRefreshToken', 'pushToken', 'dmApiKey']) {
        if (d[k]) add('高', '运行时 GET /api/config', '把 ' + k + ' 明文下发了', '');
      }
    }
  } else if (cfg.status !== 401) {
    add('中', '运行时 GET /api/config', '未登录时返回 ' + cfg.status + '（期望 401）', String(cfg.text).slice(0, 80));
  }

  const bad = await j('/api/ml/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  if (bad.status !== 400 || !/json/i.test(bad.ct)) add('低', '运行时 畸形 JSON', '返回 ' + bad.status + ' / ' + bad.ct + '（期望 400 JSON）', String(bad.text).slice(0, 80));

  const dm = await j('/api/dm/hot-keywords');
  if (dm.status !== 401 && dm.status !== 404) add('低', '运行时 /api/dm/hot-keywords', '返回 ' + dm.status, '大麦已下线，应为 404 或未登录 401');
}

/* ---------------- 跑 ---------------- */
(async () => {
  console.log('=== ML Suite 安全体检 ===\n');
  const nRoutes = checkStateChangingGet();
  const ip = checkClientIp();
  checkHeaders();
  checkConfigLeak();
  checkHardcodedSecrets();
  const esc = checkEscape();
  checkDangerous();

  console.log('扫描：server.js 路由 ' + nRoutes + ' 个；cf-connecting-ip 引用 ' + ip.raw + ' 处（其中 ' + ip.guarded + ' 处做了来源校验）；innerHTML ' + esc.total + ' 处（可疑 ' + esc.risky + ' 处）\n');

  if (LIVE) { console.log('运行时探测：' + BASE); await liveChecks(); console.log(''); }

  if (!findings.length) { console.log('未发现问题。'); return; }
  const order = { 高: 0, 中: 1, 低: 2 };
  findings.sort((a, b) => order[a.sev] - order[b.sev]);
  const count = { 高: 0, 中: 0, 低: 0 };
  for (const f of findings) { count[f.sev]++; console.log('[' + f.sev + '] ' + f.where + '\n      ' + f.what + (f.how ? '\n      → ' + f.how : '')); }
  console.log('\n合计：高 ' + count.高 + ' / 中 ' + count.中 + ' / 低 ' + count.低);
  process.exit(count.高 ? 1 : 0);
})();
