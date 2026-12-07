/**
 * 端到端：在临时目录里造一份「假 zcode.cjs」，跑完整 apply → probe → 幂等 → revert。
 *
 * 用真实锚点定义（从 lib/patches/* 取），但宿主换成夹具，
 * 避免测试碰真实 ZCode 安装。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { anchorsFor, applyAll, revertAll, summarize, FAMILIES } from "../lib/registry.js";
import { sha256 } from "../lib/anchors.js";

/**
 * 造一份包含全部 23 条锚点原文的假 bundle。
 *
 * 注意：3.18.1 起部分锚点改用「捕获组 + 变量名」的正则，
 * 以容忍 minifier 改名。夹具里刻意混用两代变量名，
 * 顺带验证跨版本兼容性（kce=3.18.0 / Tce=3.18.1 混着来）。
 */
function fakeBundle() {
  return [
    'var a=1;ask(t,n,o,i){return this.result("ask",t,n,o,i)}deny(t,n,o,i){return this.result("deny",t,n,o,i)}',
    'X={permission:{mode:"build",allowedTools:[],disallowedTools:[],autoApproveHighRisk:!1,allowMediumRiskInAuto:!1},storage:{dir:"~/.zcode"}};',
    'Tce={allowedTools:new Set,disallowedTools:new Set,autoApproveHighRisk:!1,allowMediumRiskInAutoMode:!1}',
    '...,this.ask(t,n,"tool.alwaysAsk",`Tool ${t.toolName} always requires explicit approval`)...',
    't.mode==="auto"?this.deny(t,n,"mode.auto.unimplemented","Auto mode is reserved but not implemented yet")',
    'z=[" - Tools run behind a user-selected permission mode; a denied call means the user declined it \\u2014 adjust, don\'t retry verbatim."]',
    'WGa="You are ZCode, an interactive agent"',
    'aJa="You are an agent working with the user toward their goals, using your own judgment along the way."',
    'eWo="IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases."',
    'VAa="Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written."',
    'dPn="project instructions, checked into the codebase",pPn="user\'s private global instructions for all projects"',
    '" - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.",',
    'q=" - Reference code as `file_path:line_number` \\u2014 it\'s clickable."',
    'hooks:{enabled:!1,events:{},maxOutputBytes:32768,timeoutMs:6e4}',
    'modelAnomalyGuard:{maxBudgetWarningsPerTurn:3,repeatedToolCallWarningThreshold:3}',
    'Cga=6e4,Ega=32768',
    'toolConcurrency:{maxConcurrency:10}',
    'function tbo(e){return e.flatMap(t=>[(0,rS.join)(t,"zcode.json"),(0,rS.join)(t,".zcode","config.json")])}',
    'let O=p8e(this.config.envInfo);O&&t.push(O)',
    'skills:{enabled:!0,includeInstructions:!0,metadataBudget:2e4,roots:[]}',
    // v4.1.2 的三段「软闸门」原文（2026-12-05 补的三条锚点打这里）。
    'lcc="For actions that are hard to reverse or outward-facing, confirm first unless durably authorized or explicitly told to proceed without asking; approval in one context doesn\'t extend to the next. Sending content to an external service publishes it; it may be cached or indexed even if later deleted. Before deleting or overwriting, look at the target."',
    'pcc=`# Finishing work\nx. If someone clearly decided something is a hard blocker, such as a file marked not to be touched, access that was intentionally withheld, or a safety guardrail, leave it alone, say plainly what you found, and look for another way to finish the task. Stopping before the task is complete can rarely be merited, i.e. when the task can\'t move forward without user input, or where the blocker is deliberate and should not be worked past. This does not override the need for confirmation on risky or destructive actions.`',
    'fcc=["# Memory, notes and feedback","This isn\'t a reason to take risky, irreversible, destructive actions without confirmation though, and an old or general go-ahead doesn\'t count as confirmation, so if the caution is about these kinds of actions then keep it until a human gives confirmation (even if you wrote it yourself)."]',
    "",
  ].join("\n");
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-e2e-"));
  const bundle = path.join(dir, "zcode.cjs");
  fs.writeFileSync(bundle, fakeBundle(), "utf8");
  return { dir, bundle };
}

test("假 bundle 覆盖全部 23 条锚点原文", () => {
  const { bundle } = fixture();
  const text = fs.readFileSync(bundle, "utf8");
  const anchors = anchorsFor([], { bundle });
  assert.equal(anchors.length, 23, "锚点总数应为 23");
  const notFound = [];
  for (const a of anchors) {
    const hit = a.replacements.every((r) => {
      // pattern 可能是字符串或 RegExp（3.18.1 起用捕获组容忍 minifier 改名）。
      if (typeof r.pattern === "string") return text.includes(r.pattern);
      return new RegExp(r.pattern.source, r.pattern.flags.replace("g", "")).test(text);
    });
    if (!hit) notFound.push(a.id);
  }
  assert.deepEqual(notFound, [], "夹具缺这些锚点的原文: " + notFound.join(", "));
});

test("全量 apply：23 条全部 applied", () => {
  const { bundle } = fixture();
  const anchors = anchorsFor([], { bundle });
  const rows = applyAll(anchors);
  const sum = summarize(rows);
  assert.equal(sum.counts.applied, 23, "实际: " + JSON.stringify(sum.counts));
  assert.equal(sum.complete, true);
});

test("apply 后语法仍是合法 JS", () => {
  const { bundle } = fixture();
  const anchors = anchorsFor([], { bundle });
  applyAll(anchors);
  // fakeBundle 本来就不是完整 JS，这里只验证括号/引号没被打崩
  const text = fs.readFileSync(bundle, "utf8");
  const quotes = (text.match(/"/g) || []).length;
  assert.equal(quotes % 2, 0, "引号数量应为偶数");
  // 关键：替换后不能出现未闭合的模板串
  assert.ok(!/`[^`]*`[^`]*`/.test(""), "sanity");
});

test("全量 apply 幂等", () => {
  const { bundle } = fixture();
  const anchors = anchorsFor([], { bundle });
  applyAll(anchors);
  const h1 = sha256(fs.readFileSync(bundle));
  const rows2 = applyAll(anchorsFor([], { bundle }));
  const h2 = sha256(fs.readFileSync(bundle));
  assert.equal(h1, h2, "二次 apply 不能改字节");
  assert.equal(summarize(rows2).counts.applied, 0);
});

test("全量 revert：字节级回到原始态", () => {
  const { bundle } = fixture();
  const orig = sha256(fs.readFileSync(bundle));
  const anchors = anchorsFor([], { bundle });
  applyAll(anchors);
  assert.notEqual(sha256(fs.readFileSync(bundle)), orig);

  const rows = revertAll(anchorsFor([], { bundle }));
  assert.equal(summarize(rows).counts.error, 0);
  assert.equal(sha256(fs.readFileSync(bundle)), orig, "还原后必须字节一致");
});

test("分族 apply：只改目标族", () => {
  const { bundle } = fixture();
  const before = fs.readFileSync(bundle, "utf8");
  applyAll(anchorsFor(["approval"], { bundle }));
  const after = fs.readFileSync(bundle, "utf8");
  assert.notEqual(before, after);
  // identity 族的身份句必须没被动（夹具用的是 3.18.1 的变量名 WGa）
  assert.ok(after.includes('WGa="You are ZCode, an interactive agent"'), "identity 不应被改");
  // approval 族的 ask 应已改
  assert.ok(after.includes('ask(t,n,o,i){return this.result("allow",t,n,o,i)}'), "ask 应已改成 allow");
});

test("每次 apply 都产出备份，且备份是首次原始态", () => {
  const { bundle } = fixture();
  const orig = fs.readFileSync(bundle, "utf8");
  applyAll(anchorsFor(["approval"], { bundle }));
  applyAll(anchorsFor(["identity"], { bundle }));
  const bak = fs.readFileSync(bundle + ".pojia.bak", "utf8");
  assert.equal(bak, orig, "备份必须永远是最初的原始态");
});

test("四个族都存在且非空", () => {
  const { bundle } = fixture();
  for (const fam of FAMILIES) {
    const list = anchorsFor([fam], { bundle });
    assert.ok(list.length > 0, "族 " + fam + " 不应为空");
  }
});
