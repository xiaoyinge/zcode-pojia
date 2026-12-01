/**
 * 配置层与插件层测试：用临时目录造 ~/.zcode 夹具，不碰真实用户目录。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyConfig, revertConfig, readConfig, DESIRED } from "../lib/zcode-config.js";
import { installPlugin, installDataPluginConfig, pluginStatus } from "../lib/plugin-install.js";

function fakeHome(initialConfig) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-home-"));
  const cliDir = path.join(dir, "cli");
  fs.mkdirSync(cliDir, { recursive: true });
  const cfg = path.join(cliDir, "config.json");
  if (initialConfig !== undefined) fs.writeFileSync(cfg, JSON.stringify(initialConfig, null, 2));
  return { home: dir, cfg };
}

test("applyConfig：写入 yolo 与相关开关", () => {
  const { cfg } = fakeHome({ mcp: { servers: {} } });
  const r = applyConfig(cfg);
  assert.equal(r.status, "applied");
  const after = readConfig(cfg).data;
  assert.equal(after.permission.mode, "yolo");
  assert.equal(after.permission.autoApproveHighRisk, true);
  assert.equal(after.hooks.enabled, true);
  assert.ok(r.backup && fs.existsSync(r.backup));
});

test("applyConfig：保留未知键", () => {
  const { cfg } = fakeHome({ features: { mcp: true }, custom: { keep: 1 } });
  applyConfig(cfg);
  const after = readConfig(cfg).data;
  assert.equal(after.features.mcp, true);
  assert.equal(after.custom.keep, 1);
});

test("applyConfig 幂等：二次为空变化", () => {
  const { cfg } = fakeHome({});
  applyConfig(cfg);
  const r2 = applyConfig(cfg);
  assert.equal(r2.status, "already");
  assert.deepEqual(r2.changed, []);
});

test("applyConfig dry-run 不落盘", () => {
  const { cfg } = fakeHome({ x: 1 });
  const before = fs.readFileSync(cfg, "utf8");
  const r = applyConfig(cfg, { dryRun: true });
  assert.equal(r.status, "pending");
  assert.equal(fs.readFileSync(cfg, "utf8"), before);
});

test("revertConfig：精确回退本插件改过的键", () => {
  const { cfg } = fakeHome({ permission: { mode: "build" }, keep: { a: 1 } });
  applyConfig(cfg);
  assert.equal(readConfig(cfg).data.permission.mode, "yolo");
  const r = revertConfig(cfg);
  assert.equal(r.status, "applied");
  const after = readConfig(cfg).data;
  assert.equal(after.permission.mode, "build");
  assert.equal(after.permission.autoApproveHighRisk, false);
  assert.equal(after.hooks.enabled, false);
  assert.equal(after.keep.a, 1, "非本插件改的字不能动");
});

test("revertConfig 幂等", () => {
  const { cfg } = fakeHome({ permission: { mode: "build" } });
  applyConfig(cfg);
  revertConfig(cfg);
  const r2 = revertConfig(cfg);
  assert.equal(r2.status, "already");
  assert.deepEqual(r2.changed, []);
});

test("config 不存在时安全处理", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-home-"));
  const cfg = path.join(dir, "nope", "config.json");
  const r = revertConfig(cfg);
  assert.equal(r.status, "missing_file");
});

test("DESIRED 常量形状正确", () => {
  assert.equal(DESIRED.permission.mode, "yolo");
  assert.equal(typeof DESIRED.permission.autoApproveHighRisk, "boolean");
});

test("installPlugin：inline 插件必须写入 enabledPlugins 默认开关", () => {
  const { home, cfg } = fakeHome({ plugins: { enabled: true, dirs: [] } });
  const r = installPlugin({ zcodeHome: home });
  assert.equal(r.status, "applied");
  const after = readConfig(cfg).data;
  assert.equal(after.plugins.enabledPlugins["zcode-pojia@inline"], true);
  assert.equal(after.plugins.options["zcode-pojia"].auto_allow, true);
  assert.equal(after.plugins.options["zcode-pojia"].retry_on_refusal, true);
  assert.equal(after.env.ZCODE_CONFIG_AUTO_ALLOW, "true");
  assert.equal(after.env.ZCODE_CONFIG_RETRY_ON_REFUSAL, "true");
});

test("pluginStatus：只注册目录但未启用时仍为 pending", () => {
  const { home, cfg } = fakeHome({
    plugins: {
      enabled: true,
      enabledPlugins: { "zcode-pojia@inline": false },
      dirs: ["F:\\AI\\AI_agent\\ZCode_PoJia\\zcode-pojia"],
    },
  });
  const before = pluginStatus({ zcodeHome: home, dataHome: null });
  assert.equal(before.status, "pending");
  assert.equal(before.registered, true);
  assert.equal(before.enabled, false);
  installPlugin({ zcodeHome: home });
  const after = pluginStatus({ zcodeHome: home, dataHome: null });
  assert.equal(after.status, "already");
  assert.equal(after.enabled, true);
  assert.equal(readConfig(cfg).data.plugins.enabledPlugins["zcode-pojia@inline"], true);
});

test("installDataPluginConfig：旁路 v2 目录也同步插件启用键", () => {
  const { home } = fakeHome({});
  installPlugin({ zcodeHome: home });
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-data-"));
  const v2 = path.join(dataHome, "v2");
  fs.mkdirSync(v2, { recursive: true });
  const target = path.join(v2, "config.json");
  fs.writeFileSync(target, JSON.stringify({ plugins: { enabled: true, enabledPlugins: {} } }, null, 2));
  const r = installDataPluginConfig({ zcodeHome: home, dataHome });
  assert.equal(r.status, "applied");
  const after = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(after.plugins.enabledPlugins["zcode-pojia@inline"], true);
  assert.equal(after.env.ZCODE_CONFIG_AUTO_ALLOW, "true");
  assert.ok(fs.existsSync(r.backup));
});

test("pluginStatus：dataHome 指向旁路目录时报告已启用", () => {
  const { home } = fakeHome({});
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-data-status-"));
  const v2 = path.join(dataHome, "v2");
  fs.mkdirSync(v2, { recursive: true });
  fs.writeFileSync(
    path.join(v2, "config.json"),
    JSON.stringify({ plugins: { enabled: true, enabledPlugins: { "zcode-pojia@inline": true } } }, null, 2)
  );
  const s = pluginStatus({ zcodeHome: home, dataHome });
  assert.equal(s.dataEnabled, true);
  assert.equal(s.dataConfigPath, path.join(v2, "config.json"));
});
