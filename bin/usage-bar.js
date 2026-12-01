/**
 * zcode-usage 覆盖条管理：启停 python 覆盖条进程。
 *
 *   usage --bar start    后台启动覆盖条（已跑则跳过）
 *   usage --bar stop     停掉覆盖条
 *   usage --bar status   查状态
 *
 * 实现：按命令行匹配 python + usage-bar.py 的进程，用 tasklist 只读查询。
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BAR_SCRIPT = path.resolve(__dirname, "..", "zcode-usage", "bar", "usage-bar.py");

function barPids() {
  // tasklist 只读；匹配命令行含 usage-bar.py 的 python 进程
  let out = "";
  try {
    out = execFileSync("powershell", ["-NoProfile", "-Command",
      `Get-CimInstance Win32_Process -Filter "Name like 'python%'" | ` +
      `Where-Object { $_.CommandLine -like '*usage-bar.py*' } | ` +
      `Select-Object -ExpandProperty ProcessId`], { encoding: "utf8", timeout: 10_000 });
  } catch {
    return [];
  }
  return out.split(/\r?\n/).map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0);
}

const argv = process.argv.slice(2);
const cmd = argv.includes("--bar") ? (argv[argv.indexOf("--bar") + 1] || "status") : null;

if (cmd === "start") {
  const pids = barPids();
  if (pids.length > 0) {
    console.log("✓ 覆盖条已在运行 (pid " + pids.join(",") + ")");
  } else {
    const { spawn } = await import("node:child_process");
    const child = spawn("python", [BAR_SCRIPT], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    console.log("✓ 覆盖条已启动 (pid " + child.pid + ")");
  }
  process.exit(0);
}

if (cmd === "stop") {
  const pids = barPids();
  for (const p of pids) {
    try { process.kill(p); console.log("✓ 已停止 pid " + p); } catch { console.log("✗ 停止失败 pid " + p); }
  }
  if (pids.length === 0) console.log("- 覆盖条未在运行");
  process.exit(0);
}

if (cmd === "status") {
  const pids = barPids();
  console.log(pids.length > 0 ? "running pid=" + pids.join(",") : "stopped");
  console.log("script: " + BAR_SCRIPT);
  process.exit(0);
}

console.log([
  "用法：node bin/usage.js --bar start|stop|status",
].join("\n"));
