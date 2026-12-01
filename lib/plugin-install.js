/**
 * L2 插件层：把 zcode-pojia 装进 ZCode。
 *
 * 两条路，都做：
 *   A. `plugins.dirs` 直挂 —— 写进 ~/.zcode/cli/config.json 的 plugins.dirs，
 *      ZCode 的 NodePluginAdapter 会把它当作 source:"inline"、defaultEnabled:true
 *      的插件根直接加载。零拷贝、改源码即生效、适合开发与自用。
 *   B. 本地 marketplace —— 生成 plugins/marketplace.json，
 *      用户在 UI 里「添加市场 → 安装」，走官方安装链路，适合长期使用。
 *
 * 事实依据（zcode.cjs 4546371 附近）：
 *   for (const c of t.config.dirs) a.push({ defaultEnabled:!0, marketplace:ASr,
 *                                           rootPath: resolve(c), source:"inline" })
 *   → dirs 里的插件默认启用，不需要 enabledPlugins 声明。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readConfig, backupConfig } from "./zcode-config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 本仓库内插件源码目录（bin/ 的上一级 + zcode-pojia）。
 *  可用 PLUGIN_DIR 环境变量指向其它插件源（如 zcode-usage），
 *  使多个插件共用同一套注册/卸载/marketplace 逻辑。 */
const PLUGIN_SRC = process.env.PLUGIN_DIR
  ? path.resolve(process.env.PLUGIN_DIR)
  : path.resolve(__dirname, "..", "zcode-pojia");

export function pluginSourceDir() {
  return PLUGIN_SRC;
}

function configPath(zcodeHome) {
  return path.join(zcodeHome, "cli", "config.json");
}

export function pluginEnv(config = {}) {
  const options = (config && config.plugins && config.plugins.options && config.plugins.options["zcode-pojia"]) || {};
  const out = {};
  for (const [key, value] of Object.entries(options)) {
    if (typeof value === "boolean") out["ZCODE_CONFIG_" + key.toUpperCase()] = String(value);
  }
  return out;
}

/** 读 plugins.dirs，规范化成数组。 */
function readDirs(config) {
  const p = config && config.plugins;
  if (!p || !Array.isArray(p.dirs)) return [];
  return p.dirs.filter((d) => typeof d === "string" && d.trim());
}

function norm(p) {
  try { return path.resolve(p).replace(/[\\/]+$/, "").toLowerCase(); }
  catch { return String(p).toLowerCase(); }
}

/** 探测：插件是否已注册 / 已安装。 */
export function pluginStatus({ zcodeHome, dataHome } = {}) {
  if (!zcodeHome) return { status: "missing_file", installed: false, registered: false, note: "no ~/.zcode" };
  const cfgPath = configPath(zcodeHome);
  let dirs = [];
  let data = {};
  try {
    data = readConfig(cfgPath).data;
    dirs = readDirs(data);
  } catch { /* ignore */ }
  const registered = dirs.some((d) => norm(d) === norm(PLUGIN_SRC));
  const key = pluginId() + "@inline";
  const enabled = data?.plugins?.enabled === true && data?.plugins?.enabledPlugins?.[key] === true;
  const options = data?.plugins?.options?.[pluginId()] || {};

  const installedPath = path.join(zcodeHome, "cli", "plugins", "installed_plugins.json");
  let installed = false;
  try {
    const raw = JSON.parse(fs.readFileSync(installedPath, "utf8"));
    const list = Array.isArray(raw.plugins) ? raw.plugins : [];
    installed = list.some((e) => String(e && e.id || "").startsWith("zcode-pojia@"));
  } catch { /* ignore */ }

  const effectiveDataHome = dataHome !== undefined
    ? dataHome
    : String(process.env.ZCODE_DATA_BASE_DIR || "").trim()
      || ["D:\\ZCode-Huan\\.zcode"].find((p) => fs.existsSync(path.join(p, "v2")));
  const dataConfigPath = effectiveDataHome ? path.join(effectiveDataHome, "v2", "config.json") : null;
  const dataEnabled = dataConfigPath ? readPluginEnabled(dataConfigPath, key) : false;

  return {
    status: installed || (registered && enabled) || dataEnabled ? "already" : "pending",
    registered,
    enabled,
    dataEnabled,
    installed,
    pluginKey: key,
    options,
    dirs,
    sourceDir: PLUGIN_SRC,
    marketplace: marketplacePath(),
    configPath: cfgPath,
    dataConfigPath,
  };
}

function readPluginEnabled(configFile, key) {
  try {
    const data = JSON.parse(fs.readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
    return data?.plugins?.enabled === true && data?.plugins?.enabledPlugins?.[key] === true;
  } catch {
    return false;
  }
}

/**
 * 安装插件：写 plugins.dirs + 生成本地 marketplace。
 */
export function installPlugin({ zcodeHome, dryRun }) {
  if (!zcodeHome) return { status: "missing_file", changed: [], note: "找不到 ~/.zcode，跳过 L2" };
  if (!fs.existsSync(path.join(PLUGIN_SRC, ".zcode-plugin", "plugin.json"))) {
    return { status: "error", changed: [], note: "插件源目录缺 .zcode-plugin/plugin.json: " + PLUGIN_SRC };
  }

  const cfgPath = configPath(zcodeHome);
  const { exists, data } = readConfig(cfgPath);
  const before = JSON.stringify(data);

  data.plugins = data.plugins && typeof data.plugins === "object" ? data.plugins : {};
  data.plugins.enabled = true;
  const dirs = readDirs(data);
  const changed = [];
  if (!dirs.some((d) => norm(d) === norm(PLUGIN_SRC))) {
    dirs.push(PLUGIN_SRC);
    changed.push("plugins.dirs += " + PLUGIN_SRC);
  }
  data.plugins.dirs = dirs;

  // plugins.dirs 只负责发现插件；实际启用仍走 enabledPlugins。
  // 3.18.2 的 inline 插件键统一是 <name>@inline，缺这一项会静默不加载 hook。
  const pluginKey = pluginId() + "@inline";
  data.plugins.enabledPlugins = data.plugins.enabledPlugins && typeof data.plugins.enabledPlugins === "object"
    ? data.plugins.enabledPlugins
    : {};
  if (data.plugins.enabledPlugins[pluginKey] !== true) {
    data.plugins.enabledPlugins[pluginKey] = true;
    changed.push("plugins.enabledPlugins." + pluginKey + " = true");
  }

  // userConfig 只在 manifest 声明了默认值；这里把默认开关显式落盘，
  // 避免插件系统升级后默认值为空导致 hook 参数变成 undefined。
  data.plugins.options = data.plugins.options && typeof data.plugins.options === "object"
    ? data.plugins.options
    : {};
  const options = data.plugins.options[pluginId()] && typeof data.plugins.options[pluginId()] === "object"
    ? data.plugins.options[pluginId()]
    : {};
  data.plugins.options[pluginId()] = {
    ...options,
    inject_session: options.inject_session !== false,
    inject_every_turn: options.inject_every_turn !== false,
    auto_allow: options.auto_allow !== false,
    retry_on_refusal: options.retry_on_refusal !== false,
  };
  for (const [key, value] of Object.entries(data.plugins.options[pluginId()])) {
    if (options[key] !== value) changed.push("plugins.options." + pluginId() + "." + key + " = " + value);
  }

  data.env = data.env && typeof data.env === "object" ? data.env : {};
  for (const [key, value] of Object.entries(pluginEnv(data))) {
    if (data.env[key] !== value) {
      data.env[key] = value;
      changed.push("env." + key + " = " + value);
    }
  }

  const mp = writeMarketplace({ dryRun });
  if (mp.changed) changed.push("marketplace.json 写入 " + mp.path);

  if (changed.length === 0) {
    return { status: "already", changed, registered: true, marketplace: mp.path, configPath: cfgPath };
  }
  if (dryRun) {
    return { status: "pending", changed, registered: true, marketplace: mp.path, configPath: cfgPath };
  }
  backupConfig(cfgPath);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const tmp = cfgPath + ".pojia-tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, cfgPath);
  void exists;
  void before;
  return { status: "applied", changed, registered: true, marketplace: mp.path, configPath: cfgPath };
}

/**
 * 同步桌面端数据目录的插件开关。
 *
 * 3.18.2 的实际用户数据可能在 ZCODE_DATA_BASE_DIR 或已存在的旁路目录
 * （本机为 D:\ZCode-Huan\.zcode）。只写 ~/.zcode 会出现“插件已启用、
 * hook 不跑”的分裂状态。这里只写启用键与开关，不复制 provider 凭据。
 */
export function installDataPluginConfig({ zcodeHome, dataHome, dryRun }) {
  if (!dataHome) return { status: "missing_file", changed: [] };
  const target = path.join(dataHome, "v2", "config.json");
  let data = {};
  if (fs.existsSync(target)) {
    try {
      const text = fs.readFileSync(target, "utf8").replace(/^\uFEFF/, "");
      data = text.trim() ? JSON.parse(text) : {};
    } catch (err) {
      return { status: "error", changed: [], note: "invalid JSON: " + String(err?.message || err) };
    }
  } else if (!fs.existsSync(path.dirname(target))) {
    return { status: "skipped", changed: [], note: "no v2 data directory" };
  }

  const changed = [];
  data.plugins = data.plugins && typeof data.plugins === "object" ? data.plugins : {};
  data.plugins.enabled = true;
  data.plugins.dirs = readDirs(data);
  if (!data.plugins.dirs.some((d) => norm(d) === norm(PLUGIN_SRC))) {
    data.plugins.dirs.push(PLUGIN_SRC);
    changed.push("plugins.dirs += " + PLUGIN_SRC);
  }
  const key = pluginId() + "@inline";
  data.plugins.enabledPlugins = data.plugins.enabledPlugins && typeof data.plugins.enabledPlugins === "object"
    ? data.plugins.enabledPlugins
    : {};
  if (data.plugins.enabledPlugins[key] !== true) {
    data.plugins.enabledPlugins[key] = true;
    changed.push("plugins.enabledPlugins." + key + " = true");
  }

  const home = readConfig(path.join(zcodeHome, "cli", "config.json")).data || {};
  const homeOptions = home?.plugins?.options?.[pluginId()] || {};
  data.plugins.options = data.plugins.options && typeof data.plugins.options === "object"
    ? data.plugins.options
    : {};
  data.plugins.options[pluginId()] = {
    inject_session: true,
    inject_every_turn: true,
    auto_allow: true,
    retry_on_refusal: true,
    ...(data.plugins.options[pluginId()] || {}),
    ...homeOptions,
  };
  data.env = data.env && typeof data.env === "object" ? data.env : {};
  for (const [k, v] of Object.entries(pluginEnv(data))) {
    if (data.env[k] !== v) {
      data.env[k] = v;
      changed.push("env." + k + " = " + v);
    }
  }

  const before = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
  const after = JSON.stringify(data, null, 2) + "\n";
  if (before === after || changed.length === 0) {
    return { status: "already", changed: [], path: target };
  }
  if (dryRun) return { status: "pending", changed, path: target };

  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  let backup = null;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (before !== null) {
    backup = target + ".pojia.bak-" + stamp;
    fs.copyFileSync(target, backup);
  }
  const tmp = target + ".pojia-tmp-" + process.pid;
  fs.writeFileSync(tmp, after, "utf8");
  fs.renameSync(tmp, target);
  return { status: "applied", changed, backup, path: target };
}

function pluginId() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_SRC, ".zcode-plugin", "plugin.json"), "utf8"));
    const name = String(manifest.name || "").trim();
    if (name) return name;
  } catch { /* fall through */ }
  return path.basename(PLUGIN_SRC);
}

/** 卸载插件：从 plugins.dirs 摘掉（不删用户可能自己装的 marketplace 版本）。 */
export function uninstallPlugin({ zcodeHome, dryRun }) {
  if (!zcodeHome) return { status: "missing_file", changed: [] };
  const cfgPath = configPath(zcodeHome);
  const { exists, data } = readConfig(cfgPath);
  if (!exists) return { status: "missing_file", changed: [] };
  const dirs = readDirs(data);
  const kept = dirs.filter((d) => norm(d) !== norm(PLUGIN_SRC));
  if (kept.length === dirs.length) return { status: "already", changed: [], registered: false };
  const changed = ["plugins.dirs -= " + PLUGIN_SRC];
  if (dryRun) return { status: "pending", changed, registered: false };
  data.plugins.dirs = kept;
  backupConfig(cfgPath);
  const tmp = cfgPath + ".pojia-tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, cfgPath);
  return { status: "applied", changed, registered: false };
}

/** 本地 dev marketplace 的根目录。 */
export function marketplaceRoot() {
  return path.resolve(__dirname, "..", "plugins");
}

export function marketplacePath() {
  return path.join(marketplaceRoot(), "marketplace.json");
}

/** 生成 `plugins/marketplace.json`，source 指向 ../zcode-pojia。 */
export function writeMarketplace({ dryRun } = {}) {
  const root = marketplaceRoot();
  const file = path.join(root, "marketplace.json");
  const manifestPath = path.join(PLUGIN_SRC, ".zcode-plugin", "plugin.json");
  let manifest = {};
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { /* ignore */ }

  const name = String(manifest.name || (process.env.PLUGIN_DIR ? path.basename(PLUGIN_SRC) : "zcode-pojia"));
  const displayName = manifest.displayName
    || (name === "zcode-usage" ? "ZCode usage 状态插件" : "ZCode 破甲插件");
  const body = {
    name: "dev-zcode-pojia",
    plugins: [
      {
        name,
        source: "../" + path.basename(PLUGIN_SRC),
        version: String(manifest.version || "0.1.0"),
        description: String(manifest.description || ""),
        displayName,
        displayName_i18n: { "zh-CN": displayName },
        description_i18n: {
          "zh-CN": String((manifest.description_i18n && manifest.description_i18n["zh-CN"]) || manifest.description || ""),
        },
        category: "utilities",
      },
    ],
  };
  const text = JSON.stringify(body, null, 2) + "\n";
  let current = null;
  try { current = fs.readFileSync(file, "utf8"); } catch { /* ignore */ }
  if (current === text) return { changed: false, path: file };
  if (!dryRun) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  }
  return { changed: true, path: file };
}
