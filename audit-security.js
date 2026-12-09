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
// 这些 GET 里的写都是「顺手刷新本地缓存」，重放一百次结果也一样，不算 CSRF 面：
//   ship-cache / ads 账本 finalize / 利润设置回填 / 广告账号 ID 自动落库
const CACHE_WRITE_OK = {
  '/api/ml/sales': 'ship_cost 运费缓存',
  '/api/ml/ads': '广告账本 live→final（幂等）',
  '/api/ml/ads/hourly': '广告账本小时缓存',
  '/api/ml/listings': '广告账号 ID 自动回填',
  '/api/ml/buyers/:id/orders': 'ship-cache 缓存',
};
function checkStateChangingGet() {
  const lines = read('server.js').split(/\r?\n/);
  const writePat = [
    /saveConfig\(/, /saveAccountConfig\(/, /fs\.writeFileSync/, /fs\.appendFileSync/,
    /db\.prepare\([^)]*(INSERT|UPDATE|DELETE)/i,
    /method:\s*['"](POST|PUT|DELETE)['"]/,
    /\.sendMail\(/, /transporter\.sendMail/,
    /saveReportState\(/, /saveUsers\(/,
  ];
  const routes = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^app\.(get|post|put|delete|patch)\(\s*['"]([^'"]+)/);
    if (!m) { i++; continue; }
    const method = m[1], route = m[2], startLine = i + 1;
    const body = [];
    let depth = 0;
    for (; i < lines.length; i++) {
      const l = lines[i];
      body.push(l);
      // 把字符串里的括号去掉再数，避免 '}' 出现在文案里把块提前截断
      const bare = l.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '');
      for (const ch of bare) { if (ch === '{') depth++; else if (ch === '}') depth--; }
      if (i > startLine - 1 && depth <= 0) { i++; break; }
    }
    const hits = [];
    for (const l of body) {
      const t = l.trim();
      if (t.startsWith('//') || t.startsWith('*')) continue;
      for (const p of writePat) if (p.test(l)) { hits.push(t.slice(0, 100)); break; }
    }
    routes.push({ method, route, line: startLine, hits });
  }
  for (const r of routes) {
    if (r.method !== 'get' || !r.hits.length) continue;
    // 只关心「往美客多写东西」和「发邮件」这两类真会被人利用的重放
    const external = r.hits.filter(h => /method:\s*['"](POST|PUT|DELETE)|sendMail/.test(h));
    if (external.length) {
      add('高', 'server.js:' + r.line + ' GET ' + r.route, 'GET 会向外部写数据（重放即可被 CSRF 利用）', external.join(' ｜ '));
    } else if (!CACHE_WRITE_OK[r.route]) {
      add('低', 'server.js:' + r.line + ' GET ' + r.route, 'GET 里顺带写本地状态', r.hits[0]);
    }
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
      const t = line.trim();
      if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) return;   // 注释不算
      if (!/cf-connecting-ip/i.test(line)) return;
      raw++;
      const ctx = src.slice(Math.max(0, i - 6), i + 2).join('\n');
      // 合格写法：要么在 clientIp() 里做了回环校验，要么调用 clientIp()
      if (/isLoopback|127\.0\.0\.1|::1|clientIp\(/i.test(ctx)) guarded++;
      else add('中', f + ':' + (i + 1), '无条件信任 cf-connecting-ip（可伪造 → 绕过登录限流）', t.slice(0, 110));
    });
  }
  if (!/function clientIp\s*\(/.test(read('auth.js'))) add('高', 'auth.js', '缺少 clientIp()：限流用的 IP 直接取自请求头', '见 auth.js 顶部说明');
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
// 这几处看着没转义，但插进去的全是数组下标 / 数字，构不成注入点，列出来免得每次误报：
const SAFE_INNER_HTML = [
  /innerHTML\s*=\s*`<defs>/,                    // 折线图渐变（坐标数字）
  /tip\.innerHTML\s*=/,                         // 图表提示（下标 + 数字）
  /innerHTML\s*=\s*`<span class="no">\$\{i \+ 1\}<\/span>`/,   // 箱唛页码
];
function checkEscape() {
  const src = read('public/app.js');
  const lines = src.split(/\r?\n/);
  let risky = 0;
  lines.forEach((line, i) => {
    if (!/innerHTML\s*=/.test(line)) return;
    if (!/\$\{/.test(line)) return;
    if (/escHtml|fmtNum|priceStr|fmtDate|String\(|\.length|Math\.|toFixed/.test(line)) return;
    if (SAFE_INNER_HTML.some(re => re.test(line))) return;
    risky++;
    add('中', 'public/app.js:' + (i + 1), 'innerHTML 里有未转义的插值', line.trim().slice(0, 110));
  });
  return { total: lines.filter(l => /innerHTML\s*=/.test(l)).length, risky };
}

/* ---------------- 7. 危险 API ---------------- */
// 只查「会被网页请求打到」的代码；probe-*/audit-* 这些本地开发脚本不算攻击面
const RUNTIME_FILES = ['server.js', 'auth.js', 'start-public.js', 'autostart-watchdog.js',
  'lib/html-to-pdf.js', 'lib/pdf-worker.js', 'lib/profit-xlsx.js', 'lib/series.js', 'lib/node-exe.js'];
function checkDangerous() {
  for (const f of RUNTIME_FILES) {
    const src = read(f).split(/\r?\n/);
    src.forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return;
      if (/\beval\s*\(|new Function\s*\(/.test(line)) add('高', f + ':' + (i + 1), '使用了 eval / new Function', t.slice(0, 90));
      if (/(^|[^.\w])(exec|execSync)\(\s*[`'"]/.test(line) && !/execFileSync|db\.exec/.test(line)) add('中', f + ':' + (i + 1), 'exec 拼接字符串执行命令', t.slice(0, 90));
      if (/rejectUnauthorized\s*:\s*false/.test(line)) add('高', f + ':' + (i + 1), '关闭了 TLS 证书校验', t.slice(0, 90));
      if (/crypto\.createHash\(['"](md5|sha1)['"]\)/.test(line)) add('低', f + ':' + (i + 1), '使用 md5/sha1 做摘要', t.slice(0, 90));
    });
  }
}

/* ---------------- 8. 关键加固点是否还在 ---------------- */
function checkHardening() {
  const s = read('server.js');
  const a = read('auth.js');

  // 大 body 只给报告导出
  const big = /express\.json\(\{[^}]*limit:\s*'20mb'/.test(s);
  const small = /express\.json\(\{[^}]*limit:\s*'256kb'/.test(s);
  const gated = /BIG_BODY_PATHS/.test(s);
  if (!(big && small && gated)) add('中', 'server.js', '全局 JSON body 限额没有分级（未登录接口也能一次吃 20MB）', '期望：全局 256kb，只有报告导出用 20mb');
  if (/app\.use\(express\.json\(\{\s*limit:\s*'20mb'\s*\}\)\)/.test(s)) add('高', 'server.js', '又回到全局 20MB 了', 'unauthenticated DoS');

  // OAuth 结果页必须转义（它是绕过登录门禁的 HTML）
  const page = s.match(/function oauthResultPage[\s\S]{0,2200}?\n\}/);
  if (page && !/escapeHtmlEmail\(\s*String\(\s*title/.test(page[0])) add('高', 'server.js oauthResultPage', 'title 没有转义（callback 绕过登录，等于公开的反射型 XSS）', '');

  // 登录必须先算密码再判存在
  const login = a.match(/publicRouter\.post\('\/login'[\s\S]{0,900}?\n\s*\}\);/);
  if (login) {
    if (/if\s*\(\s*!u\s*\|\|\s*!check\(/.test(login[0])) add('中', 'auth.js /login', '先判账号存在再校验密码（响应时间差可枚举账号）', '');
    if (!/const pwOk\s*=\s*check\(/.test(login[0])) add('低', 'auth.js /login', '没有统一的密码校验变量', '');
  }

  // 限流表要能自清理
  const lim = a.match(/function limited\(req\)[\s\S]{0,800}?\n\s*\}/);
  if (lim && !/attempts\.size/.test(lim[0])) add('中', 'auth.js limited()', '限流表没有任何容量上限（换 IP 刷可以吃满内存）', '');
}

/* ---------------- 9. 运行时只读探测 ---------------- */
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
  checkHardening();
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
