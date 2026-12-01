/**
 * 宿主定位：找出本机所有 ZCode 安装与用户数据目录。
 *
 * 与 dsh-puryinge 的差异：
 *   - DSH 的宿主是 node_modules/@deepseek-ai/* 一堆包；
 *   - ZCode 的宿主是 **单个 bundle** `resources/glm/zcode.cjs`（15.6 MB），
 *     桌面端以子进程 `app-server --stdio` 拉起。它不在 app.asar 内，可直接改。
 *
 * 本机实测布局：
 *   D:\ZCode\resources\glm\zcode.cjs          ← 补丁目标
 *   D:\ZCode\resources\app.asar               ← 只读，绝不碰
 *   C:\Users\<user>\.zcode\cli\config.json    ← L1 配置层
 *   C:\Users\<user>\.zcode\cli\plugins\       ← 插件缓存/市场
 *   D:\ZCode-Huan\.zcode                      ← 旁路实例（无 cli/，非活跃）
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** ZCode 版本从 asar 的 package.json 读，读不到就 null。 */
export function readZcodeVersion(root) {
  const asar = path.join(root, "resources", "app.asar");
  try {
    if (!fs.existsSync(asar)) return null;
    const fd = fs.openSync(asar, "r");
    try {
      const head = Buffer.alloc(16);
      fs.readSync(fd, head, 0, 16, 0);
      // asar 头（实测 ZCode 3.18.0）：
      //   u32 @4 = pickle 尺寸，u32 @12 = header JSON 长度，JSON 从 offset 16 起。
      //   data 区起点 = 8 + u32@4（实测校验：8+8363352+1965 == 文件总长）。
      const pickleSize = head.readUInt32LE(4);
      const jsonSize = head.readUInt32LE(12);
      const base = 8 + pickleSize;
      const hb = Buffer.alloc(jsonSize);
      fs.readSync(fd, hb, 0, jsonSize, 16);
      const json = JSON.parse(hb.toString("utf8"));
      const pkg = json.files && json.files["package.json"];
      if (!pkg) return null;
      const off = Number(pkg.offset);
      const size = Number(pkg.size);
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, base + off);
      return JSON.parse(buf.toString("utf8")).version || null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 判断一个目录是不是 ZCode 安装根（有 resources/glm/zcode.cjs）。 */
export function looksLikeZcodeRoot(dir) {
  if (!dir) return false;
  try {
    return fs.existsSync(path.join(dir, "resources", "glm", "zcode.cjs"));
  } catch {
    return false;
  }
}

export function bundlePath(root) {
  return path.join(root, "resources", "glm", "zcode.cjs");
}

/** 用户数据目录：ZCODE_HOME 或 %USERPROFILE%\.zcode。 */
export function findZcodeHome() {
  const env = String(process.env.ZCODE_HOME || "").trim();
  if (env && fs.existsSync(env)) return env;
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const guess = path.join(home, ".zcode");
  return fs.existsSync(guess) ? guess : null;
}

function canonicalize(p) {
  try { return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p); }
  catch { return p; }
}

/** 已知安装根（相对盘符/环境变量）。 */
function knownRoots() {
  const out = [];
  const push = (p) => { if (p) out.push(p); };
  // 本机既定位置，最先命中
  push("D:\\ZCode");
  try { if (process.env.LOCALAPPDATA) push(path.join(process.env.LOCALAPPDATA, "Programs", "ZCode")); } catch { /* ignore */ }
  try { if (process.env.ProgramFiles) push(path.join(process.env.ProgramFiles, "ZCode")); } catch { /* ignore */ }
  try { if (process.env["ProgramFiles(x86)"]) push(path.join(process.env["ProgramFiles(x86)"], "ZCode")); } catch { /* ignore */ }
  // 环境变量直指
  push(String(process.env.ZCODE_ROOT || "").trim());
  return out;
}

/**
 * 从 PATH 里的 zcode 可执行文件反推安装根。
 * PATH 里通常没有，留作兜底。
 */
function pathRoots() {
  const out = [];
  const raw = String(process.env.PATH || process.env.Path || "");
  for (const dir of raw.split(path.delimiter)) {
    const t = (dir || "").trim();
    if (!t) continue;
    if (/zcode/i.test(t)) out.push(path.dirname(t));
  }
  return out;
}

/**
 * 磁盘根扫描：找 <盘符>:\ZCode 与 <盘符>:\ZCode-* 这类手工安装/旁路副本。
 * 只扫磁盘根一层，代价可控。
 */
function scanDriveRoots() {
  const out = [];
  if (process.platform !== "win32") return out;
  try {
    const drives = fs.readdirSync("\\\\?\\") // 无效，回退到下面
      .filter(() => false);
    void drives;
  } catch { /* ignore */ }
  // 用 A..Z 探测更可靠
  for (let c = 65; c <= 90; c += 1) {
    const drive = String.fromCharCode(c) + ":\\";
    let entries;
    try { entries = fs.readdirSync(drive, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (!/^zcode/i.test(e.name)) continue;
      out.push(path.join(drive, e.name));
    }
  }
  return out;
}

/** 真实写探测：asar 内不可写，只读目录不可写。 */
function writabilityOf(p) {
  if (/\.asar([\\/]|$)/i.test(p)) return { writable: false, why: "asar-archive" };
  const probe = path.join(path.dirname(p), ".pojia-write-probe");
  try {
    fs.writeFileSync(probe, "");
    fs.unlinkSync(probe);
    return { writable: true, why: null };
  } catch {
    return { writable: false, why: "read-only" };
  }
}

/**
 * 定位全部 ZCode 宿主。
 *
 * @returns {{hosts: Array, zcodeHome: string|null}}
 *   hosts[i] = { root, bundle, real, source, version, writable, why }
 */
export function locateHosts(options = {}) {
  const zcodeHome = options.zcodeHome !== undefined ? options.zcodeHome : findZcodeHome();
  const found = [];
  const seen = new Set();

  const add = (root, source) => {
    if (!root) return;
    if (!looksLikeZcodeRoot(root)) return;
    const real = canonicalize(root);
    const key = process.platform === "win32" ? real.toLowerCase() : real;
    if (seen.has(key)) return;
    seen.add(key);
    const bundle = bundlePath(root);
    found.push({
      root,
      real,
      bundle,
      source,
      version: readZcodeVersion(root),
      ...writabilityOf(bundle),
    });
  };

  const explicit = String(process.env.ZCODE_ROOT || "").trim();
  if (explicit) add(explicit, "ZCODE_ROOT");

  for (const p of knownRoots()) add(p, "known");

  // 旁路副本（D:\ZCode-Huan 这类）：只认它是安装根，标注来源
  for (const p of scanDriveRoots()) add(p, "drive-scan");

  for (const p of pathRoots()) add(p, "PATH");

  return { hosts: found, zcodeHome };
}

export function missingHostMessage() {
  const bs = String.fromCharCode(92);
  const sample = "set ZCODE_ROOT=D:" + bs + "ZCode";
  return [
    "找不到 ZCode 安装根（需要有 resources" + bs + "glm" + bs + "zcode.cjs）。",
    "请设置 ZCODE_ROOT 指向 ZCode 安装目录，例如：",
    "  " + sample,
  ].join("\n");
}

/** 用户侧关键路径集合（L1 配置层用）。 */
export function userPaths(zcodeHome) {
  if (!zcodeHome) return null;
  return {
    home: zcodeHome,
    cliDir: path.join(zcodeHome, "cli"),
    config: path.join(zcodeHome, "cli", "config.json"),
    pluginsDir: path.join(zcodeHome, "cli", "plugins"),
    installedPlugins: path.join(zcodeHome, "cli", "plugins", "installed_plugins.json"),
    knownMarketplaces: path.join(zcodeHome, "cli", "plugins", "known_marketplaces.json"),
    globalAgents: path.join(zcodeHome, "AGENTS.md"),
  };
}
