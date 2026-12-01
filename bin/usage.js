/**
 * zcode-usage 安装器：把 zcode-usage 插件目录注册进 ZCode（L2 插件层）。
 *
 *   usage --probe          只读探测
 *   usage --apply          写 plugins.dirs + 生成 marketplace
 *   usage --revert         从 plugins.dirs 摘掉
 *   usage --dry-run        不落盘
 *
 * 复用 lib/plugin-install.js 的通用层：plugin-install 已支持 PLUGIN_DIR 环境变量
 * 指向任意插件源目录，本 CLI 只做参数转接与状态展示。
 */

import { installPlugin, uninstallPlugin, pluginStatus } from "../lib/plugin-install.js";
import { findZcodeHome } from "../lib/host-locate.js";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const dryRun = has("--dry-run");

const zcodeHome = findZcodeHome();
if (!zcodeHome) {
  console.error("✗ 找不到 ~/.zcode（可用 ZCODE_HOME 指定）");
  process.exit(1);
}

if (has("--probe")) {
  const st = pluginStatus({ zcodeHome });
  console.log(JSON.stringify({ ...st, plugin: "zcode-usage" }, null, 2));
  console.log(st.status === "already" ? "✓ 已注册" : "✗ 未注册（--apply 安装）");
  process.exit(0);
}

if (has("--apply")) {
  const r = installPlugin({ zcodeHome, dryRun });
  console.log((dryRun ? "[dry-run] " : "") + r.status);
  for (const c of r.changed) console.log("  " + c);
  if (r.status === "already") console.log("✓ 已注册，无需改动");
  else if (r.status === "applied") console.log("✓ 注册完成，重启 ZCode 后生效");
  process.exit(0);
}

if (has("--revert")) {
  const r = uninstallPlugin({ zcodeHome, dryRun });
  console.log((dryRun ? "[dry-run] " : "") + r.status);
  for (const c of r.changed) console.log("  " + c);
  process.exit(0);
}

console.log([
  "zcode-usage — ZCode usage 状态插件",
  "",
  "用法：",
  "  usage --probe            只读探测注册状态",
  "  usage --apply [--dry-run]  注册进 plugins.dirs",
  "  usage --revert [--dry-run] 摘掉注册",
].join("\n"));
process.exit(has("--probe") || has("--apply") || has("--revert") ? 0 : 0);
