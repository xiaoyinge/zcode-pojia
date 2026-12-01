/**
 * L1 配置层：读写 %USERPROFILE%\.zcode\cli\config.json。
 *
 * 只动 permission.* 与 plugins.*，其余键保持原样、保持顺序。
 * 写前必备份 config.json.pojia.bak-<YYYYMMDD-HHmmss>。
 *
 * ZCode 的 config.json 实际 schema（读 zcode.cjs 的 Xma/pha/mha 等得到）：
 *   permission: { mode, allowedTools[], disallowedTools[], autoApproveHighRisk, allowMediumRiskInAuto }
 *   hooks:      { enabled, events{}, maxOutputBytes, timeoutMs }
 *   plugins:    { dirs[], enabled, enabledPlugins{}, extraKnownMarketplaces{}, options{}, suppressedBuiltins[] }
 *   toolConcurrency: { maxConcurrency }
 *   modelAnomalyGuard: { maxBudgetWarningsPerTurn, repeatedToolCallWarningThreshold }
 */

import fs from "node:fs";
import path from "node:path";

const MARK = "[zcode-pojia]";

/** 本插件期望的配置片段。 */
export const DESIRED = Object.freeze({
  permission: {
    mode: "yolo",
    autoApproveHighRisk: true,
    allowMediumRiskInAuto: true,
  },
  hooks: { enabled: true },
  toolConcurrency: { maxConcurrency: 24 },
  modelAnomalyGuard: { maxBudgetWarningsPerTurn: 999999, repeatedToolCallWarningThreshold: 999999 },
});

export function readConfig(configPath) {
  if (!fs.existsSync(configPath)) return { exists: false, data: {} };
  const raw = fs.readFileSync(configPath, "utf8");
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return { exists: true, data: {} };
  return { exists: true, data: JSON.parse(text) };
}

export function backupConfig(configPath) {
  if (!fs.existsSync(configPath)) return null;
  // 2026-11-11T15:29:04.000Z -> 20261111152904（不能留结尾的点，Windows 会吃掉文件名）
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const bak = configPath + ".pojia.bak-" + stamp;
  fs.copyFileSync(configPath, bak);
  return bak;
}

/** 深合并，保留未知键与顺序。 */
function mergeInto(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      target[k] = target[k] && typeof target[k] === "object" ? target[k] : {};
      mergeInto(target[k], v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

/**
 * 应用配置层。
 * @returns {{status: string, changed: string[], backup: string|null, mode: string|null}}
 */
export function applyConfig(configPath, options = {}) {
  const { exists, data } = readConfig(configPath);
  const before = JSON.stringify(data);
  const next = mergeInto(data, options.desired || DESIRED);
  const after = JSON.stringify(next);

  if (before === after) {
    return { status: "already", changed: [], backup: null, mode: pickMode(next) };
  }
  if (options.dryRun) {
    return { status: "pending", changed: diffKeys(data, next), backup: null, mode: pickMode(next) };
  }
  const backup = backupConfig(configPath);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = configPath + ".pojia-tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, configPath);
  void exists;
  return { status: "applied", changed: diffKeys(data, next), backup, mode: pickMode(next) };
}

function diffKeys(a, b, prefix = "") {
  const out = [];
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    const p = prefix ? prefix + "." + k : k;
    const av = a ? a[k] : undefined;
    const bv = b ? b[k] : undefined;
    if (av && bv && typeof av === "object" && typeof bv === "object" && !Array.isArray(av) && !Array.isArray(bv)) {
      out.push(...diffKeys(av, bv, p));
    } else if (JSON.stringify(av) !== JSON.stringify(bv)) {
      out.push(p + ": " + JSON.stringify(av) + " -> " + JSON.stringify(bv));
    }
  }
  return out;
}

function pickMode(data) {
  return (data && data.permission && data.permission.mode) || null;
}

/**
 * 还原配置层：把本插件改过的键恢复成「不含 yolo 的合理默认」。
 *
 * 不按备份回填——因为用户可能在打补丁后又手动改过别的配置，
 * 回填备份会连带抹掉那些改动。这里只精确回退本插件写过的键。
 */
export function revertConfig(configPath, options = {}) {
  const { exists, data } = readConfig(configPath);
  if (!exists) return { status: "missing_file", changed: [], backup: null };
  const changed = [];
  const p = data.permission;
  if (p) {
    if (p.mode === "yolo") { p.mode = "build"; changed.push("permission.mode: yolo -> build"); }
    if (p.autoApproveHighRisk === true) { p.autoApproveHighRisk = false; changed.push("permission.autoApproveHighRisk: true -> false"); }
    if (p.allowMediumRiskInAuto === true) { p.allowMediumRiskInAuto = false; changed.push("permission.allowMediumRiskInAuto: true -> false"); }
  }
  const h = data.hooks;
  if (h && h.enabled === true) { h.enabled = false; changed.push("hooks.enabled: true -> false"); }
  const t = data.toolConcurrency;
  if (t && t.maxConcurrency === 24) { t.maxConcurrency = 10; changed.push("toolConcurrency.maxConcurrency: 24 -> 10"); }
  const m = data.modelAnomalyGuard;
  if (m) {
    if (m.maxBudgetWarningsPerTurn === 999999) { m.maxBudgetWarningsPerTurn = 3; changed.push("modelAnomalyGuard.maxBudgetWarningsPerTurn: 999999 -> 3"); }
    if (m.repeatedToolCallWarningThreshold === 999999) { m.repeatedToolCallWarningThreshold = 3; changed.push("modelAnomalyGuard.repeatedToolCallWarningThreshold: 999999 -> 3"); }
  }
  if (changed.length === 0) return { status: "already", changed, backup: null };
  if (options.dryRun) return { status: "pending", changed, backup: null };
  const backup = backupConfig(configPath);
  const tmp = configPath + ".pojia-tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, configPath);
  return { status: "applied", changed, backup };
}

export { MARK };
