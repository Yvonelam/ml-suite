'use strict';
/**
 * 找一个「现在真实存在」的 node.exe。
 *
 * 为什么需要这个：本机的 node 是 WorkBuddy 托管的，路径长这样
 *   C:\Users\<用户>\.workbuddy\binaries\node\versions\22.23.4-6\node.exe
 * WorkBuddy 一升级，这个目录就被改名为 .22.22.2-6.deleting.xxxx 然后删掉。
 * 而正在跑的进程里 process.execPath 还是那个已经不存在的路径 ——
 * 于是「重启服务」这一步会直接 ENOENT，看门狗看着像在值班，其实谁也拉不起来。
 *
 * 2026-12-08 就踩过：日志里
 *   [看门狗] 拉起 start-public 失败：spawn ...\versions\22.22.2-6\node.exe ENOENT
 *
 * 所以：任何要 spawn 新 node 进程的地方，都用这里返回的路径，不要直接用 process.execPath。
 *
 * 顺序：自己（若还在）→ 托管运行时里版本号最大的 → 系统 node → PATH 里的 node → 'node'
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MANAGED_DIR = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
const SYSTEM_NODE = 'C:\\Program Files\\nodejs\\node.exe';

function exists(p) {
  try { return !!p && fs.existsSync(p); } catch (e) { return false; }
}

// "22.23.4-6" → [22, 23, 4]；解析不出来给 -1，排到最后
function vkey(name) {
  const m = String(name || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [+m[1], +m[2], +m[3]] : [-1, -1, -1];
}

function newer(a, b) {
  const A = vkey(a), B = vkey(b);
  for (let i = 0; i < 3; i++) if (A[i] !== B[i]) return A[i] > B[i];
  return String(a) > String(b);
}

// 托管运行时里版本号最大的那个。跳过 "." 开头的（升级时的 .deleting.* 残留）和没 node.exe 的。
function bestManaged() {
  let names;
  try { names = fs.readdirSync(MANAGED_DIR); } catch (e) { return null; }
  let best = null;
  for (const name of names) {
    if (!name || name[0] === '.') continue;
    const exe = path.join(MANAGED_DIR, name, 'node.exe');
    if (!exists(exe)) continue;
    if (!best || newer(name, best.name)) best = { name, exe };
  }
  return best ? best.exe : null;
}

function fromPath() {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    // PATH 里指向 .deleting.* 的条目同样是废的，exists 会替我们挡掉
    const exe = path.join(d, 'node.exe');
    if (exists(exe)) return exe;
  }
  return null;
}

let warned = null;

/**
 * @returns {string} 一个当前存在的 node 可执行文件路径；实在找不到才退回 'node'（靠 PATH 兜底）
 */
function nodeExe() {
  const cur = process.execPath;
  if (exists(cur)) return cur;                 // 最常见：自己就是好的，零成本

  const found = bestManaged() || (exists(SYSTEM_NODE) ? SYSTEM_NODE : null) || fromPath();
  if (found) {
    // 只在第一次换路径时提示一句，别每分钟刷一行日志
    if (warned !== found) {
      warned = found;
      console.log('[node] 当前进程的 node 已被移除（' + cur + '），改用：' + found);
    }
    return found;
  }
  return 'node';
}

/** 给日志/排查用：说明这次用的是哪一个、为什么 */
function describe() {
  const cur = process.execPath;
  if (exists(cur)) return cur + '（当前进程自带）';
  const m = bestManaged();
  if (m) return m + '（托管运行时最新版；当前进程的 ' + cur + ' 已不存在）';
  if (exists(SYSTEM_NODE)) return SYSTEM_NODE + '（系统安装）';
  const p = fromPath();
  if (p) return p + '（PATH）';
  return 'node（PATH 兜底，不保证可用）';
}

module.exports = { nodeExe, describe, bestManaged };
