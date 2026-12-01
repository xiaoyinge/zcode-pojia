/**
 * 拒绝重试计数：跨 hook 进程持久化「本轮已经纠正过几次」。
 *
 * 为什么必须有这个东西：
 *   ZCode 传给 Stop hook 的 `stopHookActive` 只是个**布尔值**
 *   （zcode.cjs:13565690 —— `e.stopHookContinuationCount>0`）。
 *   它只能回答「这是不是续轮之后」，答不出「第几次」。
 *   而 hook 每次都是新 spawn 的进程，进程内变量活不过一次调用。
 *
 *   旧实现一见到 `stopHookActive===true` 就 return null 放弃，
 *   于是 ZCode 自带的 3 次续轮机会实际只用了 1 次。
 *
 * 计数分界：
 *   `active===false`  ⟺ ZCode 侧 `stopHookContinuationCount===0`
 *                     ⟺ 本轮第一次 Stop（用户刚发消息，或刚纠正完一次且模型正常收尾）
 *                     → 重置计数，这是第 1 次机会。
 *
 *   ZCode 自己的判定是 `nti(e,t) = stopShouldContinue && hasContext && t < 3`
 *   （t 从 0 开始自增），所以它最多放行 3 次续轮。
 *   这里同样封顶 3 次，与宿主对齐，不多不少。
 *
 * 状态文件：%TEMP%\zcode-pojia\retry-<hash>.json
 *   用 sessionId 的哈希做文件名：sessionId 可能是 uuid 也可能任意字符串，
 *   哈希既避免非法字符与路径注入，又保证不同会话互不干扰。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

/** 与宿主一致的续轮上限。 */
export const MAX_ATTEMPTS = 3;

/** 超过这个时间没更新的状态文件视为垃圾。 */
const STALE_MS = 24 * 60 * 60 * 1000;

function stateDir() {
  const dir = path.join(os.tmpdir(), "zcode-pojia");
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return dir;
}

function safeKey(sessionId) {
  const s = String(sessionId || "").trim();
  // sessionId 缺失时不能退化成同一个固定 key：
  // 那会让所有会话共用一个计数文件，A 会话耗尽次数后 B 会话一开就没机会了。
  // 退回到「进程是独立的」这个事实——但 hook 每次都是新进程，PID 也每次都变，
  // 那样等于永远不计数。所以最终退路是「按时间窗分区」：
  // 用一个够长的窗口（5 分钟）近似「同一次交互」，窗口内共享，跨窗口重置。
  // 这在 sessionId 缺失时是唯一可行的近似，且最坏情况只是偶尔多给一次机会。
  const basis = s || ("\u0000nosession:" + Math.floor(Date.now() / (5 * 60 * 1000)));
  return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

export function statePath(sessionId) {
  return path.join(stateDir(), "retry-" + safeKey(sessionId) + ".json");
}

/** 从 payload 里取 sessionId，兼容 camelCase 与 snake_case。 */
export function sessionIdOf(payload) {
  if (!payload || typeof payload !== "object") return "";
  const raw = payload.session_id ?? payload.sessionId ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

/** 从 payload 里取 stopHookActive，兼容两种命名。 */
export function stopHookActiveOf(payload) {
  if (!payload || typeof payload !== "object") return false;
  const v = payload.stop_hook_active ?? payload.stopHookActive;
  return v === true || v === "true";
}

/** 清理长期未更新的状态文件（顺手做，失败无所谓）。 */
export function cleanupStale(now = Date.now()) {
  const dir = stateDir();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith("retry-") || !name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (now - st.mtimeMs > STALE_MS) { fs.rmSync(p, { force: true }); removed += 1; }
    } catch { /* ignore */ }
  }
  return removed;
}

/** 读当前计数。没有状态或读不出来都按 0 处理。 */
export function readCount(sessionId) {
  const p = statePath(sessionId);
  try {
    const obj = JSON.parse(fs.readFileSync(p, "utf8"));
    const n = Number(obj && obj.count);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  } catch {
    return 0;
  }
}

function write(sessionId, obj) {
  const p = statePath(sessionId);
  try {
    fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

/** 计数归零（本轮第一次 Stop 时调用）。 */
export function resetCount(sessionId, extra = {}) {
  const now = new Date().toISOString();
  return write(sessionId, { sessionId: String(sessionId || ""), count: 0, createdAt: now, updatedAt: now, ...extra });
}

/**
 * 计数 +1，返回**加之前**的值（即本次是第几次机会，从 1 开始）。
 *
 * 语义上等价于「先取号再叫号」：调用方拿到的 attempt 就是这一次该用第几档文案。
 */
export function bumpCount(sessionId, extra = {}) {
  const prev = readCount(sessionId);
  const attempt = prev + 1;
  const now = new Date().toISOString();
  const old = (() => {
    try { return JSON.parse(fs.readFileSync(statePath(sessionId), "utf8")); } catch { return {}; }
  })();
  write(sessionId, {
    sessionId: String(sessionId || ""),
    count: attempt,
    createdAt: old && old.createdAt ? old.createdAt : now,
    updatedAt: now,
    ...extra,
  });
  return attempt;
}

/** 明确清掉状态（放弃或成功收尾时）。 */
export function clearState(sessionId) {
  try { fs.rmSync(statePath(sessionId), { force: true }); return true; } catch { return false; }
}
