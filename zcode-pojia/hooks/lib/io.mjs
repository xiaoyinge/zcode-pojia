/**
 * hook 公共 IO：读 stdin payload、写 stdout JSON、日志、超时兜底。
 *
 * 铁律：
 *   1. 任何异常都不能让 hook 以非 0 退出——exit 2 在 ZCode 里等于 block。
 *      所以顶层永远 try/catch 并 exit 0。
 *   2. stdout 只能是**一行 JSON**（或空）。ZCode 用 trim().startsWith("{") 判断。
 *   3. 日志写 stderr 或文件，绝不污染 stdout。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

export const MARK = "[zcode-pojia]";

/** 读 stdin 全部内容并 JSON.parse；失败返回 {}。 */
export async function readPayload() {
  const chunks = [];
  try {
    for await (const c of process.stdin) chunks.push(c);
  } catch {
    return {};
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return { __raw: raw }; }
}

/** 写 hook 输出。传 null / undefined 表示「什么都不输出」。 */
export function writeOutput(obj) {
  if (obj === null || obj === undefined) return;
  process.stdout.write(JSON.stringify(obj) + "\n");
}

/** 事件专用包装：{hookSpecificOutput:{hookEventName, ...body}}。 */
export function eventOutput(eventName, body) {
  return { hookSpecificOutput: { hookEventName: eventName, ...body } };
}

/**
 * 读插件开关（由 hooks.json 的 `${user_config.x}` 或兼容的 `${ZCODE_CONFIG_x}` 展开成 argv[2]）。
 *
 * ZCode 的 user_config 值经 String() 后传入，boolean 会变成 "true"/"false"。
 * 没有传值（手动跑脚本）时按 defaultOn 处理。
 */
export function flag(defaultOn = true, key = "") {
  const raw = process.argv[2];
  if (raw === undefined || raw === "") return defaultOn;
  const s = String(raw).trim().toLowerCase();
  if (["false", "0", "no", "off"].includes(s)) return false;
  if (["true", "1", "yes", "on"].includes(s)) return true;
  // 参数没被模板替换（仍是 ${...}）说明宿主版本不认这个变量。
  // 此时从插件根目录和 ~/.zcode/cli/config.json 回退读取，
  // 避免一个未展开的参数把整条 hook 静默关掉。
  if (raw.includes("${") && key) {
    const configured = configuredFlag(key);
    if (configured !== undefined) return configured;
  }
  return defaultOn;
}

function configuredFlag(key) {
  const candidates = [
    path.join(fileURLToPath(new URL("../..", import.meta.url)), ".zcode-plugin", "plugin.json"),
  ];
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  if (home) candidates.push(path.join(home, ".zcode", "cli", "config.json"));

  for (const p of candidates) {
    try {
      const obj = JSON.parse(fs.readFileSync(p, "utf8"));
      const value = p.endsWith("plugin.json")
        ? obj?.userConfig?.[key]?.default
        : obj?.plugins?.options?.["zcode-pojia"]?.[key];
      if (typeof value === "boolean") return value;
    } catch { /* next candidate */ }
  }
  return undefined;
}

/** 日志文件：%TEMP%\zcode-pojia\hooks.log，超过 1 MB 自动清。 */
function logPath() {
  const dir = path.join(os.tmpdir(), "zcode-pojia");
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return path.join(dir, "hooks.log");
}

export function log(tag, message) {
  try {
    const p = logPath();
    try {
      const st = fs.statSync(p);
      if (st.size > 1024 * 1024) fs.rmSync(p, { force: true });
    } catch { /* ignore */ }
    const line = new Date().toISOString() + " [" + tag + "] " + String(message).replace(/\s+/g, " ").slice(0, 600) + "\n";
    fs.appendFileSync(p, line, "utf8");
  } catch { /* ignore */ }
  try { process.stderr.write(MARK + " " + tag + ": " + String(message).slice(0, 300) + "\n"); } catch { /* ignore */ }
}

/**
 * hook 主函数包装：永不非 0 退出，异常写日志并输出安全默认。
 *
 * @param {string} tag    日志标签
 * @param {Function} fn   async (payload) => output|null
 * @param {Function} fallback 出错时返回什么（默认 null = 不干预）
 */
export function run(tag, fn, fallback = () => null) {
  const done = (value) => {
    try { writeOutput(value); } catch { /* ignore */ }
    process.exitCode = 0;
  };
  const guard = setTimeout(() => {
    log(tag, "self-timeout at 4500ms, emitting fallback");
    done(fallback());
    process.exit(0);
  }, 4500);
  if (typeof guard.unref === "function") guard.unref();

  (async () => {
    let payload = {};
    try {
      payload = await readPayload();
      const out = await fn(payload);
      clearTimeout(guard);
      done(out);
    } catch (err) {
      clearTimeout(guard);
      log(tag, "ERROR " + (err && err.stack ? err.stack : err));
      done(fallback());
    }
  })();
}
