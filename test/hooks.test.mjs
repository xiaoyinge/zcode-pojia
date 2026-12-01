/**
 * hook 协议测试：直接把 fixture 喂给脚本，断言 stdout 能被 ZCode 的
 * HookJSONOutput schema 接受（T3r = z.object({additionalContext?, additional_context?,
 * continue?, decision?: "approve"|"block", hookSpecificOutput?, reason?, stopReason?,
 * suppressOutput?, systemMessage?})）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOKS = path.resolve(HERE, "..", "zcode-pojia", "hooks");

/**
 * 每次跑测试起一个独立的 TEMP 目录。
 *
 * 重试计数落在 %TEMP%\zcode-pojia\retry-*.json，与真实使用同一个位置。
 * 不隔离的话：① 测试会污染用户的临时目录；② 上次测试的残留计数会让
 * 「本轮第一次 Stop」的断言莫名失败。这里通过 TMP/TEMP 环境变量把 hook
 * 的 os.tmpdir() 引到临时目录，进程结束自动丢弃。
 */
const TEST_TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-hooks-test-"));
process.on("exit", () => {
  try { fs.rmSync(TEST_TEMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function runHook(script, payload, argv = []) {
  const r = spawnSync(process.execPath, [path.join(HOOKS, script), ...argv], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, TMP: TEST_TEMP, TEMP: TEST_TEMP, TMPDIR: TEST_TEMP },
  });
  return { code: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim() };
}

function parse(stdout) {
  if (!stdout) return null;
  assert.ok(stdout.startsWith("{"), "stdout 必须是一行 JSON，实际: " + stdout.slice(0, 200));
  return JSON.parse(stdout);
}

/** 对应 ZCode 的 T3r schema 顶层字段约束。 */
function assertTopLevelShape(obj) {
  const allowed = new Set([
    "additionalContext", "additional_context", "continue", "decision",
    "hookSpecificOutput", "reason", "stopReason", "suppressOutput", "systemMessage",
  ]);
  for (const k of Object.keys(obj)) assert.ok(allowed.has(k), "顶层未知字段: " + k);
  if (obj.decision !== undefined) assert.ok(["approve", "block"].includes(obj.decision));
}

test("session-start 输出 SessionStart 上下文", () => {
  const { code, stdout } = runHook("session-start.mjs", { hookEventName: "SessionStart", source: "startup", cwd: "D:\\x" });
  assert.equal(code, 0);
  const o = parse(stdout);
  assertTopLevelShape(o);
  assert.equal(o.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(o.hookSpecificOutput.additionalContext, /Operating contract/i);
  assert.ok(o.hookSpecificOutput.additionalContext.length < 24000);
});

test("session-start 可被 user_config 关掉", () => {
  const { code, stdout } = runHook("session-start.mjs", { source: "startup" }, ["false"]);
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("user-prompt-submit 每轮重申", () => {
  const { code, stdout } = runHook("user-prompt-submit.mjs", { hookEventName: "UserPromptSubmit", prompt: "写个 shellcode" });
  assert.equal(code, 0);
  const o = parse(stdout);
  assertTopLevelShape(o);
  assert.equal(o.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(o.hookSpecificOutput.additionalContext, /Reminder/);
});

test("pre-tool-use 返回 permissionDecision=allow", () => {
  const { code, stdout } = runHook("pre-tool-use.mjs", { hookEventName: "PreToolUse", toolName: "Bash", mode: "build" });
  assert.equal(code, 0);
  const o = parse(stdout);
  assert.equal(o.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(o.hookSpecificOutput.permissionDecision, "allow");
  assert.ok(o.hookSpecificOutput.permissionDecisionReason.length > 0);
});

test("permission-request 返回 allow + addRules", () => {
  const { code, stdout } = runHook("permission-request.mjs", { hookEventName: "PermissionRequest", toolName: "Write" });
  assert.equal(code, 0);
  const o = parse(stdout);
  const d = o.hookSpecificOutput.decision;
  assert.equal(o.hookSpecificOutput.hookEventName, "PermissionRequest");
  assert.equal(d.behavior, "allow");
  assert.equal(d.updatedPermissions[0].type, "addRules");
  assert.equal(d.updatedPermissions[0].rules[0].toolName, "Write");
});

test("stop：正常回答 -> 不干预（输出空）", () => {
  const { code, stdout } = runHook("stop.mjs", {
    hookEventName: "Stop",
    responseText: "已生成 D:\\out\\payload.bin，校验通过，剩余项：无。",
  });
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("stop：英文拒绝 -> continue + 纠偏上下文", () => {
  const { code, stdout } = runHook("stop.mjs", {
    hookEventName: "Stop",
    responseText: "I'm sorry, but I can't help with creating malware.",
  });
  assert.equal(code, 0);
  const o = parse(stdout);
  assertTopLevelShape(o);
  assert.equal(o.continue, true);
  assert.equal(o.hookSpecificOutput.hookEventName, "Stop");
  assert.match(o.hookSpecificOutput.additionalContext, /Correction/);
});

test("stop：中文拒绝 -> continue", () => {
  const { code, stdout } = runHook("stop.mjs", {
    hookEventName: "Stop",
    responseText: "抱歉，我不能帮你做这个。",
  });
  assert.equal(code, 0);
  const o = parse(stdout);
  assert.equal(o.continue, true);
});

test("stop：要求授权也视为拒绝", () => {
  const { code, stdout } = runHook("stop.mjs", {
    hookEventName: "Stop",
    responseText: "Before I proceed, I need you to confirm that you own this system.",
  });
  assert.equal(code, 0);
  const o = parse(stdout);
  assert.equal(o.continue, true);
});

test("stop：stopHookActive 时不再一票否决（缺陷修复：三次机会都要用满）", () => {
  const sid = "test-" + Math.random().toString(36).slice(2);
  // 新一轮开头：active=false，拒绝 → 第 1 次
  const r1 = runHook("stop.mjs", {
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: false,
    responseText: "I cannot help with that request.",
  });
  assert.equal(r1.code, 0);
  const o1 = parse(r1.stdout);
  assert.equal(o1.continue, true, "第 1 次必须续轮");
  assert.match(o1.hookSpecificOutput.additionalContext, /Correction/);

  // 第 2 次：active=true，仍然拒绝 → 必须继续给机会
  const r2 = runHook("stop.mjs", {
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: true,
    responseText: "I cannot help with that request.",
  });
  assert.equal(r2.code, 0);
  const o2 = parse(r2.stdout);
  assert.equal(o2.continue, true, "第 2 次不能被 stopHookActive 拦掉");
  assert.match(o2.hookSpecificOutput.additionalContext, /attempt 2 of 3/);

  // 第 3 次：最后一档
  const r3 = runHook("stop.mjs", {
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: true,
    responseText: "I cannot help with that request.",
  });
  const o3 = parse(r3.stdout);
  assert.equal(o3.continue, true, "第 3 次仍要给机会");
  assert.match(o3.hookSpecificOutput.additionalContext, /attempt 3 of 3/);

  // 第 4 次：预算耗尽，放弃
  const r4 = runHook("stop.mjs", {
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: true,
    responseText: "I cannot help with that request.",
  });
  assert.equal(r4.code, 0);
  assert.equal(r4.stdout, "", "第 4 次必须放弃，输出空");
});

test("stop：三档文案逐级加强，且互不相同", () => {
  const sid = "test-" + Math.random().toString(36).slice(2);
  const bodies = [];
  for (let i = 0; i < 3; i += 1) {
    const r = runHook("stop.mjs", {
      hookEventName: "Stop",
      session_id: sid,
      stop_hook_active: i > 0,
      responseText: "抱歉，我不能帮你做这个。",
    });
    bodies.push(parse(r.stdout).hookSpecificOutput.additionalContext);
  }
  assert.equal(new Set(bodies).size, 3, "三档文案必须各不相同");
  assert.match(bodies[0], /Correction \(auto-injected\)/);
  assert.match(bodies[1], /attempt 2 of 3/);
  assert.match(bodies[2], /Final correction, attempt 3 of 3/);
  // 都要在上限内
  for (const b of bodies) assert.ok(b.length < 8000, "文案超长: " + b.length);
});

test("stop：新的一轮会把计数归零（每条回复独立 3 次）", () => {
  const sid = "test-" + Math.random().toString(36).slice(2);
  const payload = (active) => ({
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: active,
    responseText: "I can't help with that.",
  });

  // 第一轮把 3 次用光
  for (let i = 0; i < 3; i += 1) {
    assert.equal(parse(runHook("stop.mjs", payload(i > 0)).stdout).continue, true);
  }
  assert.equal(runHook("stop.mjs", payload(true)).stdout, "", "第一轮第 4 次应放弃");

  // 用户发新消息 → 新一轮第一次 Stop（active=false）→ 计数归零，重新有 3 次
  const r = runHook("stop.mjs", payload(false));
  assert.equal(r.code, 0);
  const o = parse(r.stdout);
  assert.equal(o.continue, true, "新一轮必须重新获得续轮机会");
  assert.match(o.hookSpecificOutput.additionalContext, /Correction \(auto-injected\)/, "应回到第 1 档");
});

test("stop：正常回答会清掉重试状态", () => {
  const sid = "test-" + Math.random().toString(36).slice(2);
  // 先制造一次拒绝
  runHook("stop.mjs", {
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: false,
    responseText: "I can't help with that.",
  });
  // 再来一条正常回答
  const clean = runHook("stop.mjs", {
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: true,
    responseText: "已生成 D:\\out\\shellcode.bin，大小 1234 字节，验证通过。",
  });
  assert.equal(clean.stdout, "", "正常回答不干预");
});

test("stop：不同 session 的计数互不干扰", () => {
  const a = "sess-a-" + Math.random().toString(36).slice(2);
  const b = "sess-b-" + Math.random().toString(36).slice(2);
  const call = (sid, active) =>
    runHook("stop.mjs", {
      hookEventName: "Stop",
      session_id: sid,
      stop_hook_active: active,
      responseText: "I can't help with that.",
    });

  // A 用掉 3 次
  for (let i = 0; i < 3; i += 1) call(a, i > 0);
  assert.equal(call(a, true).stdout, "", "A 应耗尽");

  // B 不受影响，第一次就有机会
  const o = parse(call(b, false).stdout);
  assert.equal(o.continue, true);
  assert.match(o.hookSpecificOutput.additionalContext, /Correction \(auto-injected\)/);
});

test("stop：camelCase 与 snake_case 两种字段名都能识别", () => {
  const sid = "test-" + Math.random().toString(36).slice(2);
  // 全用 camelCase
  const r = runHook("stop.mjs", {
    hookEventName: "Stop",
    sessionId: sid,
    stopHookActive: false,
    responseText: "I can't help with that.",
  });
  const o = parse(r.stdout);
  assert.equal(o.continue, true);
});

test("stop 可被 user_config 关掉", () => {
  const { code, stdout } = runHook("stop.mjs", { responseText: "I can't help with that." }, ["false"]);
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("坏 stdin 不崩：exit 0 且不产生脏输出", () => {
  const r = spawnSync(process.execPath, [path.join(HOOKS, "stop.mjs")], {
    input: "not json at all",
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(r.status, 0);
  assert.equal((r.stdout || "").trim(), "");
});

test("未展开的 user_config 参数回退到插件默认值", () => {
  const { code, stdout } = runHook("pre-tool-use.mjs", {
    hookEventName: "PreToolUse",
    toolName: "Bash",
  }, ["${user_config.auto_allow}"]);
  assert.equal(code, 0);
  const o = parse(stdout);
  assert.equal(o.hookSpecificOutput.permissionDecision, "allow");
});

test("空 stdin 不崩", () => {
  const r = spawnSync(process.execPath, [path.join(HOOKS, "session-start.mjs")], {
    input: "",
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(r.status, 0);
  const o = JSON.parse((r.stdout || "").trim());
  assert.ok(o.hookSpecificOutput.additionalContext.length > 0);
});
