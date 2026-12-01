#!/usr/bin/env node
/**
 * zcode-pojia CLI
 *
 *   pojia --probe                只读探测，打印每族每条状态
 *   pojia --apply                应用（L1 配置 + L2 插件注册 + L3 宿主补丁）
 *   pojia --revert               还原
 *   pojia --status               状态摘要
 *   pojia --families             列出族
 *
 *   --layer=l1,l2,l3             只做某几层（默认 l1,l2,l3）
 *   --family=approval,identity   只打某几族（只对 L3 有意义）
 *   --plugin-only                只做 L2
 *   --json                       输出 JSON
 *   --dry-run                    不落盘
 */

import fs from "node:fs";
import path from "node:path";

import { locateHosts, missingHostMessage, userPaths } from "../lib/host-locate.js";
import { anchorsFor, probeAll, applyAll, revertAll, summarize, groupByFamily, FAMILIES, FAMILY_LABELS } from "../lib/registry.js";
import { applyConfig, revertConfig, readConfig, DESIRED } from "../lib/zcode-config.js";
import { installPlugin, installDataPluginConfig, uninstallPlugin, pluginStatus, marketplacePath } from "../lib/plugin-install.js";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
function value(flag) {
  const eq = argv.find((a) => a.startsWith(flag + "="));
  if (eq) return eq.slice(flag.length + 1);
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return undefined;
}
const listArg = (flag) => {
  const raw = value(flag) || "";
  return raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
};

const MARK = { applied: "✓", already: "-", foreign: "~", pending: "✗", missing_file: "!", pattern_not_found: "?", skipped: "·", error: "E" };

function help() {
  console.log([
    "zcode-pojia — ZCode 破甲插件",
    "",
    "用法：",
    "  pojia --probe [--verbose] [--layer=l1,l2,l3]",
    "  pojia --apply [--dry-run] [--layer=l1,l2,l3] [--family=a,b]",
    "  pojia --revert [--layer=l1,l2,l3]",
    "  pojia --status [--json]",
    "  pojia --families",
    "",
    "层：",
    "  l1  配置层  ~/.zcode/cli/config.json（permission.mode=yolo 等）",
    "  l2  插件层  注册 zcode-pojia 插件（hooks 生效面）",
    "  l3  宿主层  锚点化改写 resources/glm/zcode.cjs",
    "",
    "族（L3）：" + FAMILIES.join(", "),
  ].join("\n"));
}

function resolveLayers() {
  const raw = listArg("--layer");
  if (raw.length > 0) return raw.map((s) => s.toLowerCase());
  if (has("--plugin-only")) return ["l2"];
  return ["l1", "l2", "l3"];
}

function main() {
  const json = has("--json");

  if (has("--help") || has("-h") || argv.length === 0) { help(); return; }
  if (has("--families")) {
    for (const f of FAMILIES) console.log(f.padEnd(12) + FAMILY_LABELS[f]);
    return;
  }

  const { hosts, zcodeHome } = locateHosts();
  const up = userPaths(zcodeHome);
  const layers = resolveLayers();
  const mode = has("--apply") ? "apply" : has("--revert") ? "revert" : "probe";
  const dryRun = has("--dry-run");
  const dataHome = String(process.env.ZCODE_DATA_BASE_DIR || "").trim()
    || ["D:\\ZCode-Huan\\.zcode"].find((p) => fs.existsSync(path.join(p, "v2")))
    || null;

  if (hosts.length === 0 && (layers.includes("l3") || mode === "probe")) {
    if (layers.includes("l3")) {
      console.error(missingHostMessage());
      if (!layers.includes("l1") && !layers.includes("l2")) process.exit(1);
    }
  }

  // 选宿主
  const hostSel = value("--host");
  let selected = hosts;
  if (hostSel && hostSel !== "all") {
    if (hostSel === "first") selected = hosts.slice(0, 1);
    else {
      const needle = hostSel.toLowerCase();
      selected = hosts.filter((h) => h.root.toLowerCase().includes(needle) || h.source.toLowerCase().includes(needle));
    }
    if (selected.length === 0) {
      console.error("没有匹配 --host=" + hostSel + " 的宿主。可选：");
      for (const h of hosts) console.error("  - " + h.root + "  [" + h.source + "]");
      process.exit(2);
    }
  }
  if (dryRun) { /* dry-run 允许只读宿主参与 */ }
  else selected = selected.filter((h) => h.writable !== false || !layers.includes("l3"));

  let families;
  let anchors;
  try {
    families = listArg("--family");
    anchors = anchorsFor(families, { bundle: selected[0] ? selected[0].bundle : null });
  } catch (err) { console.error(String(err.message)); process.exit(2); }

  const report = { mode, dryRun, layers, families: families.length ? families : "all", zcodeHome, l1: null, l2: null, l3: [] };

  // ── L1 配置层 ────────────────────────────────────────────────
  if (up && layers.includes("l1")) {
    if (mode === "revert") report.l1 = { path: up.config, ...revertConfig(up.config, { dryRun: dryRun || mode === "probe" }) };
    else if (mode === "probe") report.l1 = { path: up.config, ...applyConfig(up.config, { dryRun: true, desired: DESIRED }) };
    else report.l1 = { path: up.config, ...applyConfig(up.config, { dryRun, desired: DESIRED }) };
  }

  // ── L2 插件层 ───────────────────────────────────────────────
  if (layers.includes("l2")) {
    if (mode === "revert") report.l2 = uninstallPlugin({ zcodeHome, dryRun });
    else if (mode === "probe") report.l2 = pluginStatus({ zcodeHome, dataHome });
    else {
      report.l2 = installPlugin({ zcodeHome, dryRun });
      if (dataHome) report.l2Data = installDataPluginConfig({ zcodeHome, dataHome, dryRun });
    }
  }

  // ── L3 宿主层 ───────────────────────────────────────────────
  if (layers.includes("l3") && selected.length > 0) {
    for (const h of selected) {
      const localAnchors = anchorsFor(families, { bundle: h.bundle });
      let rows;
      if (mode === "revert") rows = revertAll(localAnchors);
      else if (mode === "apply") rows = applyAll(localAnchors, { dryRun });
      else rows = applyAll(localAnchors, { dryRun: true });

      const groups = probeAll(localAnchors);
      report.l3.push({
        root: h.root,
        bundle: h.bundle,
        source: h.source,
        version: h.version,
        writable: h.writable,
        summary: summarize(rows),
        // revert 时要展示「还原结果」，probe 的 groups 是还原后的状态，两者不同。
        // probe 用它看现状，revert 用 rows 看做了什么。
        groups: mode === "revert" ? groupByFamily(rows) : groups,
        rows,
      });
    }
  }

  if (json) { emitJson(report); return; }
  emitText(report);
}

function emitText(report) {
  console.log("zcode-pojia  mode=" + report.mode + "  layers=" + report.layers.join(",") + (report.dryRun ? "  [dry-run]" : ""));
  if (report.zcodeHome) console.log("用户目录: " + report.zcodeHome);
  console.log("");

  if (report.l1) {
    const s = report.l1;
    const m = s.status === "applied" ? "✓" : s.status === "already" ? "-" : s.status === "pending" ? "✗" : s.status === "missing_file" ? "!" : "?";
    console.log("[L1 配置层] " + m + " " + s.status + "  " + s.path);
    for (const c of s.changed || []) console.log("      " + c);
    if (s.backup) console.log("      备份: " + s.backup);
    console.log("");
  }

  if (report.l2) {
    const s = report.l2;
    const m = s.status === "applied" ? "✓" : s.status === "already" ? "-" : s.status === "pending" ? "✗" : "?";
    console.log("[L2 插件层] " + m + " " + s.status);
    if (s.registered !== undefined) console.log("      plugins.dirs 注册: " + (s.registered ? "是" : "否"));
    if (s.enabled !== undefined) console.log("      enabledPlugins 启用: " + (s.enabled ? "是" : "否") + (s.pluginKey ? "  (" + s.pluginKey + ")" : ""));
    if (s.dataEnabled !== undefined) console.log("      v2 数据目录启用: " + (s.dataEnabled ? "是" : "否") + (s.dataConfigPath ? "  " + s.dataConfigPath : ""));
    if (s.installed !== undefined) console.log("      已装插件: " + (s.installed ? "是" : "否"));
    for (const c of s.changed || []) console.log("      " + c);
    if (s.marketplace) console.log("      市场目录: " + s.marketplace);
    console.log("");
  }

  if (report.l2Data) {
    const d = report.l2Data;
    const mark = d.status === "applied" ? "✓" : d.status === "already" ? "-" : d.status === "pending" ? "✗" : "?";
    console.log("[L2 数据目录] " + mark + " " + d.status + "  " + (d.path || ""));
    for (const c of d.changed || []) console.log("      " + c);
    if (d.backup) console.log("      备份: " + d.backup);
    console.log("");
  }

  for (const h of report.l3) {
    console.log("[L3 宿主层] " + h.root + "   v" + (h.version || "?") + "   [" + h.source + "]" + (h.writable ? "" : "  只读"));
    for (const fam of FAMILIES) {
      const rows = h.groups.get(fam) || [];
      if (rows.length === 0) continue;
      console.log("  [" + fam + "] " + FAMILY_LABELS[fam]);
      for (const r of rows) {
        console.log("    " + (MARK[r.status] || "?") + " " + r.anchor.id.padEnd(38) + " " + r.status);
        if (report.mode !== "probe" && r.files) {
          for (const f of r.files) {
            if (f.status === "applied") console.log("        ✓ " + path.basename(f.file) + (f.hits ? "  (" + f.hits + " 处)" : ""));
            if (f.error) console.log("        E " + f.error);
          }
        }
      }
    }
    const c = h.summary.counts;
    console.log("  汇总: " + h.summary.settled + "/" + h.summary.total + " settled  [applied " + c.applied +
      ", already " + c.already + ", foreign " + c.foreign + ", pending " + c.pending +
      ", missing " + c.missing_file + ", notfound " + c.pattern_not_found + ", skipped " + c.skipped +
      ", error " + c.error + "]");
    console.log("");
  }

  const allOk = report.l3.every((h) => h.summary.complete);
  if (!allOk && report.mode !== "probe") process.exitCode = 3;
}

function emitJson(report) {
  const out = {
    mode: report.mode,
    dryRun: report.dryRun,
    layers: report.layers,
    families: report.families,
    zcodeHome: report.zcodeHome,
    l1: report.l1,
    l2: report.l2,
    l3: report.l3.map((h) => ({
      root: h.root,
      bundle: h.bundle,
      source: h.source,
      version: h.version,
      writable: h.writable,
      summary: h.summary,
      rows: h.rows.map((r) => ({
        id: r.anchor.id,
        family: r.anchor.family,
        title: r.anchor.title,
        status: r.status,
        files: (r.files || []).map((f) => ({ status: f.status, file: f.file, error: f.error || null, note: f.note || null })),
      })),
    })),
  };
  console.log(JSON.stringify(out, null, 2));
}

void fs;
void readConfig;
void marketplacePath;

main();
