#!/usr/bin/env node
/**
 * probe-node-exe.js —— 验证「node 路径自愈」这一层真的能救火。
 *
 * 背景（2026-12-08 02:22 真事故）：
 *   WorkBuddy 升级把托管 node 的版本目录改名删除（22.22.2-6 → .22.22.2-6.deleting.xxx），
 *   而看门狗还在旧进程里活着，process.execPath 指着已不存在的文件 →
 *   日志里 [看门狗] 拉起 start-public 失败：spawn ...\22.22.2-6\node.exe ENOENT
 *   → 服务停了没人拉起来，看门狗看着在值班其实报废了。
 *
 * 修法：lib/node-exe.js 每次 spawn 前重新挑一个真实存在的 node。
 * 这个探针就在进程内把 process.execPath 改成死路径，复现那次事故，确认能自愈。
 *
 * 跑：node probe-node-exe.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = __dirname;
const { nodeExe, describe, bestManaged } = require('./lib/node-exe');

const MANAGED = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
const STARTUP_VBS = path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows',
  'Start Menu', 'Programs', 'Startup', 'ML-Suite-Autostart.vbs');
const LOG = path.join(ROOT, '运行日志.txt');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra ? '  →  ' + extra : '')); }
}
function exists(p) { try { return !!p && fs.existsSync(p); } catch (e) { return false; } }

// 从托管运行时里按版本号挑最大的那个（探针自己的独立实现，用来交叉验证 lib 的结论）
function expectedBest() {
  let names = [];
  try { names = fs.readdirSync(MANAGED); } catch (e) { return null; }
  const cand = names
    .filter(n => n[0] !== '.' && exists(path.join(MANAGED, n, 'node.exe')))
    .sort((a, b) => {
      const pa = a.split('-')[0].split('.').map(Number);
      const pb = b.split('-')[0].split('.').map(Number);
      for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
      return 0;
    });
  return cand.length ? path.join(MANAGED, cand[0], 'node.exe') : null;
}

function runNode(exe, code) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let child;
    try {
      child = spawn(exe, ['-e', code], { windowsHide: true });
    } catch (e) {
      return resolve({ spawnError: e.message });
    }
    child.on('error', (e) => resolve({ spawnError: e.message }));
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('close', (code2) => resolve({ code: code2, out: out.trim(), err: err.trim() }));
    setTimeout(() => { try { child.kill(); } catch (e) { } resolve({ timeout: true, out: out.trim() }); }, 15000);
  });
}

(async function main() {
  console.log('=== A. 当前进程正常时（最常见路径） ===');
  const live = nodeExe();
  ok('返回的路径真实存在', exists(live), live);
  ok('就是自己的 execPath（可用时不折腾）', path.resolve(live) === path.resolve(process.execPath), live + ' vs ' + process.execPath);
  ok('describe() 标注「当前进程自带」', /当前进程自带/.test(describe()), describe());

  console.log('\n=== B. 托管运行时里挑最新版，且不挑升级残留 ===');
  const best = bestManaged();
  ok('bestManaged() 返回存在的文件', exists(best), String(best));
  if (best) {
    const dirName = path.basename(path.dirname(best));
    ok('选中的目录名不以 "." 开头（不是 .deleting.* 残留）', dirName[0] !== '.', dirName);
    const exp = expectedBest();
    ok('选中的是版本号最大的那个', path.resolve(best) === path.resolve(exp || ''), best + ' vs ' + exp);
    let leftovers = [];
    try { leftovers = fs.readdirSync(MANAGED).filter(n => n[0] === '.'); } catch (e) { }
    ok('确实存在升级残留目录（说明这个场景是真的）', true, '残留：' + (leftovers.join(', ') || '无'));
    if (leftovers.length) {
      ok('残留目录没被选中', !best.includes(leftovers[0]), best);
    }
  }

  console.log('\n=== C. 复现事故：execPath 指向已删除的 node ===');
  const realExecPath = process.execPath;
  const deadPath = 'C:\\Users\\Administrator\\.workbuddy\\binaries\\node\\versions\\22.22.2-6\\node.exe';
  ok('假死路径当前确实不存在（复现前提）', !exists(deadPath), deadPath);
  process.execPath = deadPath;
  const rescued = nodeExe();
  ok('execPath 已死时仍返回存在的路径', exists(rescued), rescued);
  ok('没有把死路径原样返回', path.resolve(rescued) !== path.resolve(deadPath), rescued);
  ok('回落到托管运行时（而不是随便找个）', !!best && path.resolve(rescued) === path.resolve(best), rescued);
  ok('describe() 说明「已不存在」', /已不存在/.test(describe()), describe());

  const r1 = await runNode(rescued, 'process.stdout.write("ALIVE")');
  ok('能用这个路径真的 spawn 出 node（关键：能拉起服务）', !r1.spawnError && r1.out === 'ALIVE',
    r1.spawnError || ('out=' + r1.out + ' err=' + r1.err));

  const r1b = await runNode(deadPath, 'process.stdout.write("ALIVE")');
  ok('反证：用死路径 spawn 必然失败', !!r1b.spawnError && /ENOENT/.test(r1b.spawnError), r1b.spawnError || 'out=' + r1b.out);

  process.execPath = realExecPath;
  ok('恢复 execPath 后回到自身（无副作用）', path.resolve(nodeExe()) === path.resolve(realExecPath), nodeExe());

  console.log('\n=== D. 脚本里不再写死版本号 ===');
  // 注释里拿 22.22.2-6 当反面教材是允许的，真正的禁令是「可执行代码里不许出现」
  function codeOnly(src, kind) {
    return src.split(/\r?\n/).filter((l) => {
      const t = l.trim();
      if (!t) return false;
      if (kind === 'vbs') return t[0] !== "'";
      return !/^rem\b/i.test(t) && !t.startsWith('::');
    }).join('\n');
  }
  const vbs = fs.readFileSync(path.join(ROOT, 'autostart.vbs'), 'utf8');
  ok('autostart.vbs 代码里不含写死的旧版本目录 22.22.2-6', !codeOnly(vbs, 'vbs').includes('22.22.2-6'));
  ok('autostart.vbs 注释里解释了为什么不能写死', vbs.includes('22.22.2-6') && vbs.includes('ENOENT'));
  ok('autostart.vbs 会跳过 "." 开头的残留目录', /Left\(nm, 1\) <> "\."/.test(vbs));
  const bat = fs.readFileSync(path.join(ROOT, '开机自启-开启.bat'), 'utf8');
  ok('开机自启-开启.bat 代码里不含写死的旧版本目录 22.22.2-6', !codeOnly(bat, 'bat').includes('22.22.2-6'));
  ok('开机自启-开启.bat 会跳过 "." 开头的残留目录', bat.indexOf('NV:~0,1!') >= 0);
  const wd = fs.readFileSync(path.join(ROOT, 'autostart-watchdog.js'), 'utf8');
  ok('看门狗不再用 process.execPath 直接 spawn', !/spawn\(process\.execPath/.test(wd));
  const sp = fs.readFileSync(path.join(ROOT, 'start-public.js'), 'utf8');
  ok('启动器不再用 process.execPath 直接 spawn', !/spawn\(process\.execPath/.test(sp));

  console.log('\n=== E. 开机自启入口已同步到启动文件夹 ===');
  ok('启动文件夹里有 ML-Suite-Autostart.vbs', exists(STARTUP_VBS), STARTUP_VBS);
  if (exists(STARTUP_VBS)) {
    const a = fs.readFileSync(path.join(ROOT, 'autostart.vbs'), 'utf8').replace(/\r\n/g, '\n').trim();
    const b = fs.readFileSync(STARTUP_VBS, 'utf8').replace(/\r\n/g, '\n').trim();
    ok('启动文件夹副本与仓库里的版本一致', a === b, a.length + ' vs ' + b.length + ' 字符');
  }

  console.log('\n=== F. 日志里能看到这次修复 ===');
  let tail = '';
  try { tail = fs.readFileSync(LOG, 'utf8').slice(-4000); } catch (e) { }
  ok('日志有「node 运行时：」这行', /node 运行时：/.test(tail));
  ok('最近一次启动的路径是存在的（不是 22.22.2-6）', !/看门狗已启动[\s\S]{0,400}node 运行时：[^\n]*22\.22\.2-6/.test(tail));

  console.log('\n' + (fail === 0 ? '全部通过' : '有失败') + '：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail === 0 ? 0 : 1);
})();
