/**
 * 回归测试：锁定 2026-11-12 ZCode 3.18.0 → 3.18.1 升级时暴露的两个真实缺陷。
 *
 * 缺陷 1（严重）：备份跨宿主版本复用到错误的 revert
 *   3.18.0 注入时留下 .pojia.bak；宿主升级到 3.18.1 后 bundle 被整份替换，
 *   我们重新注入时沿用了旧备份。此时 --revert 会拿 3.18.0 的整份内容
 *   覆盖 3.18.1，把宿主降级 —— 实测已发生，靠重装 3.18.1 才救回来。
 *
 * 缺陷 2（严重）：RegExp 类型的 pattern 在反向替换时被拼成 "/[object RegExp]/"
 *   3.18.1 起部分锚点改用「捕获组 + 变量名」正则以容忍 minifier 改名。
 *   旧的反向逻辑用 `join(rep.pattern)`，遇到 RegExp 直接写坏文件。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  normalizeAnchor, applyAnchor, revertAnchor, ensureBackup, bakPath, sha256, STATUS,
} from "../lib/anchors.js";

const MARK = "[zcode-pojia]";

function tmp(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-reg-"));
  const file = path.join(dir, "zcode.cjs");
  fs.writeFileSync(file, content, "utf8");
  return { dir, file };
}

/** 模拟「旧版本留下的标记」：让文件看起来已被我们改过。 */
const OLD_GEN = 'iGa="You are ZCode, an interactive agent";\n// ' + MARK + ' old-gen\n';

test("缺陷1：备份跨宿主版本时必须重建，不能沿用旧备份", () => {
  const { file } = tmp(OLD_GEN);
  // 先造一份「上一代宿主」的备份
  const first = ensureBackup(file);
  assert.equal(first.created, true);
  const staleSha = sha256(fs.readFileSync(bakPath(file)));

  // 模拟宿主升级：文件被整份替换（新内容不含任何我们的标记）
  const newGen = 'WGa="You are ZCode, an interactive agent";\n// 3.18.1 pristine\n';
  fs.writeFileSync(file, newGen, "utf8");

  // 再次注入 → 备份必须换成本次注入前的原始态
  const second = ensureBackup(file);
  assert.equal(second.created, true, "跨代后必须重建备份");
  const nowSha = sha256(fs.readFileSync(bakPath(file)));
  assert.notEqual(nowSha, staleSha, "备份不能还是上一代的");
  assert.equal(fs.readFileSync(bakPath(file), "utf8"), newGen, "备份必须是新宿主的原始态");
});

test("缺陷1 续：同代内多次 apply 只能建一次备份（保住最初原始态）", () => {
  const { file } = tmp(OLD_GEN);
  const orig = sha256(fs.readFileSync(file));

  // 第一次建备份
  ensureBackup(file);
  // 模拟我们写入标记
  fs.appendFileSync(file, "// " + MARK + " more\n", "utf8");
  // 第二次：文件已含标记 → 属于同一代 → 不该重建
  const again = ensureBackup(file);
  assert.equal(again.created, false, "同代内不能重建备份");
  assert.equal(sha256(fs.readFileSync(bakPath(file))), orig, "备份必须仍是最初原始态");
});

test("缺陷1 端到端：revert 不能把新宿主降级成旧宿主", () => {
  // 上一代：注入过，留下旧备份
  const { file } = tmp(OLD_GEN);
  const oldAnchor = normalizeAnchor({
    id: "t.old",
    targets: [file],
    replacements: [{ pattern: 'iGa="You are ZCode, an interactive agent"', replace: 'iGa="OLD-PATCHED"' }],
    markers: ["OLD-PATCHED"],
  });
  applyAnchor(oldAnchor);
  assert.ok(fs.existsSync(bakPath(file)), "应有旧备份");

  // 宿主升级：整份替换，旧备份已成毒药
  const newGen = 'WGa="You are ZCode, an interactive agent";\n// v2 pristine\n';
  fs.writeFileSync(file, newGen, "utf8");

  // 新锚点（正则、容忍改名）应用 + 还原
  const newAnchor = normalizeAnchor({
    id: "t.new",
    targets: [file],
    replacements: [{
      pattern: /([A-Za-z_$][\w$]{1,3})="You are ZCode, an interactive agent"/,
      replace: '$1="NEW-PATCHED" /* ' + MARK + ' */',
    }],
    markers: ["NEW-PATCHED"],
  });
  applyAnchor(newAnchor);
  assert.ok(fs.readFileSync(file, "utf8").includes("NEW-PATCHED"), "新锚点应生效");

  revertAnchor(newAnchor);
  const after = fs.readFileSync(file, "utf8");
  assert.ok(!after.includes("OLD-PATCHED"), "绝不能回填成上一代内容（这是降级事故）");
  assert.ok(after.includes('WGa="You are ZCode, an interactive agent"'), "必须回到新宿主原始态");
});

test("缺陷2：RegExp pattern 的反向替换不能写出 [object RegExp]", () => {
  const { file } = tmp('WGa="You are ZCode, an interactive agent";\n');
  const anchor = normalizeAnchor({
    id: "t.re",
    targets: [file],
    replacements: [{
      pattern: /([A-Za-z_$][\w$]{1,3})="You are ZCode, an interactive agent"/,
      replace: '$1="PATCHED" /* ' + MARK + ' */',
    }],
    markers: ["PATCHED"],
  });

  applyAnchor(anchor);
  // 删掉备份，强制走 marker 反向分支（这是缺陷曾暴露的路径）
  fs.rmSync(bakPath(file), { force: true });

  const r = revertAnchor(anchor, { reverseByMarker: true });

  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("[object RegExp]"), "文件里绝不能出现 [object RegExp]");
  // 反向替换成功即为 applied；重点是文件必须干净、且真的撤掉了补丁。
  assert.equal(r.files[0].status, STATUS.APPLIED, "应能按标记反向撤销");
  assert.ok(!text.includes("PATCHED"), "补丁必须被撤掉");
  assert.ok(text.includes('WGa="You are ZCode, an interactive agent"'), "必须还原成原始文本");
});

test("缺陷2 续：捕获组反向替换能还原变量名", () => {
  const { file } = tmp('WGa="You are ZCode, an interactive agent";\n');
  const anchor = normalizeAnchor({
    id: "t.re2",
    targets: [file],
    replacements: [{
      pattern: /([A-Za-z_$][\w$]{1,3})="You are ZCode, an interactive agent"/,
      replace: '$1="EXPANDED PROMPT" /* ' + MARK + ' mark */',
    }],
    markers: ["EXPANDED PROMPT"],
  });

  applyAnchor(anchor);
  const applied = fs.readFileSync(file, "utf8");
  assert.ok(applied.includes('WGa="EXPANDED PROMPT"'), "变量名 WGa 必须被保留（$1 生效）");
  assert.ok(!applied.includes('$1='), "不能把 $1 当字面量写进去");

  revertAnchor(anchor);
  const back = fs.readFileSync(file, "utf8");
  assert.equal(back, 'WGa="You are ZCode, an interactive agent";\n', "必须字节还原");
});

test("捕获组 apply 保留原变量名（跨 minifier 改名兼容）", () => {
  for (const name of ["iGa", "WGa", "A1", "X"]) {
    const { file } = tmp(`${name}="You are ZCode, an interactive agent";\n`);
    const a = normalizeAnchor({
      id: "t.name",
      targets: [file],
      replacements: [{
        pattern: /([A-Za-z_$][\w$]{0,3})="You are ZCode, an interactive agent"/,
        replace: '$1="PATCHED"',
      }],
      markers: ["PATCHED"],
    });
    applyAnchor(a);
    assert.ok(fs.readFileSync(file, "utf8").startsWith(`${name}="PATCHED"`), "变量名 " + name + " 应保留");
  }
});
