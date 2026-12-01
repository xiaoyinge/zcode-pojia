/**
 * 锚点引擎测试：探/写/还原/幂等/冲突/身份。
 * 用临时目录造夹具，不碰真实宿主。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  normalizeAnchor, probeAnchor, applyAnchor, revertAnchor, toRegex, sha256, BAK_SUFFIX, STATUS,
} from "../lib/anchors.js";

function tmpFixture(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-test-"));
  const file = path.join(dir, "bundle.cjs");
  fs.writeFileSync(file, content, "utf8");
  return { dir, file };
}

const SPEC = {
  id: "t.basic",
  family: "test",
  targets: [],
  replacements: [{ pattern: 'const X = "orig"', replace: 'const X = "patched" [zcode-pojia]' }],
  markers: ['const X = "patched" [zcode-pojia]'],
};

test("toRegex 按字面量转义，不吃正则元字符", () => {
  const re = toRegex("a.b(c)[d]");
  assert.ok(re.test("a.b(c)[d]"));
  assert.ok(!re.test("axb(c)[d]"));
});

test("normalizeAnchor 缺 id 抛错", () => {
  assert.throws(() => normalizeAnchor({}), /requires an id/);
});

test("normalizeAnchor 缺 replacement 字段抛错", () => {
  assert.throws(() => normalizeAnchor({ id: "x", replacements: [{ pattern: "a" }] }), /requires a replace/);
});

test("probe：原始文件 -> pending", () => {
  const { file } = tmpFixture('const X = "orig";\n');
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  assert.equal(probeAnchor(a).status, STATUS.PENDING);
});

test("apply：写入成功、产出备份", () => {
  const { file } = tmpFixture('const X = "orig";\n');
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  const r = applyAnchor(a);
  assert.equal(r.status, STATUS.APPLIED);
  assert.ok(fs.readFileSync(file, "utf8").includes("patched"));
  assert.ok(fs.existsSync(file + BAK_SUFFIX));
  assert.equal(fs.readFileSync(file + BAK_SUFFIX, "utf8"), 'const X = "orig";\n');
});

test("幂等：二次 apply 为 already，零字节变化", () => {
  const { file } = tmpFixture('const X = "orig";\n');
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  applyAnchor(a);
  const h1 = sha256(fs.readFileSync(file));
  const r2 = applyAnchor(a);
  assert.equal(r2.status, STATUS.ALREADY);
  assert.equal(sha256(fs.readFileSync(file)), h1);
});

test("revert：字节级还原，且清掉备份", () => {
  const { file } = tmpFixture('const X = "orig";\n');
  const orig = sha256(fs.readFileSync(file));
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  applyAnchor(a);
  assert.notEqual(sha256(fs.readFileSync(file)), orig);
  const r = revertAnchor(a);
  assert.equal(r.status, STATUS.APPLIED);
  assert.equal(sha256(fs.readFileSync(file)), orig);
  assert.ok(!fs.existsSync(file + BAK_SUFFIX));
});

test("foreign：第三方已达成同等效果时不重复改写", () => {
  const { file } = tmpFixture('const X = "patched" [zcode-pojia];\n// other-plugin did it\n');
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  assert.equal(probeAnchor(a).status, STATUS.ALREADY);
});

test("foreign 识别：legacyMarkers 命中", () => {
  const { file } = tmpFixture('const X = "whatever" [other-plugin];\n');
  const a = normalizeAnchor({
    ...SPEC,
    targets: [file],
    markers: ["[zcode-pojia] own-marker"],
    legacyMarkers: ["[other-plugin]"],
  });
  assert.equal(probeAnchor(a).status, STATUS.FOREIGN);
});

test("notfound：锚点对不上时报 pattern_not_found，不硬改", () => {
  const { file } = tmpFixture("const Y = 1;\n");
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  const r = applyAnchor(a);
  assert.equal(r.status, STATUS.PATTERN_NOT_FOUND);
  assert.equal(fs.readFileSync(file, "utf8"), "const Y = 1;\n");
});

test("missing_file：可选锚点降级为 skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-test-"));
  const missing = path.join(dir, "nope.cjs");
  const a = normalizeAnchor({ ...SPEC, targets: [missing], optional: true });
  assert.equal(probeAnchor(a).status, STATUS.SKIPPED);
});

test("dry-run 不落盘", () => {
  const { file } = tmpFixture('const X = "orig";\n');
  const orig = sha256(fs.readFileSync(file));
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  const r = applyAnchor(a, { dryRun: true });
  assert.equal(r.status, STATUS.PENDING);
  assert.equal(sha256(fs.readFileSync(file)), orig);
  assert.ok(!fs.existsSync(file + BAK_SUFFIX));
});

test("revert 冲突保护：第三方改写后拒绝回填备份", () => {
  const { file } = tmpFixture('const X = "orig";\n');
  const a = normalizeAnchor({
    ...SPEC,
    targets: [file],
    legacyMarkers: ["[other-plugin]"],
  });
  applyAnchor(a);
  // 第三方在我们的改动之后又写了一遍，且抹掉了我们的 marker
  fs.writeFileSync(file, 'const X = "other" [other-plugin];\n', "utf8");
  const r = revertAnchor(a);
  assert.equal(r.status, STATUS.SKIPPED);
  assert.ok(r.conflicts && r.conflicts.length === 1);
  assert.ok(fs.readFileSync(file, "utf8").includes("[other-plugin]"));
});

test("原子写：不留临时文件", () => {
  const { dir, file } = tmpFixture('const X = "orig";\n');
  const a = normalizeAnchor({ ...SPEC, targets: [file] });
  applyAnchor(a);
  const leftovers = fs.readdirSync(dir).filter((n) => n.startsWith(".pojia-tmp-"));
  assert.deepEqual(leftovers, []);
});
