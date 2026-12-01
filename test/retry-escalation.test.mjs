/**
 * 回归测试：Stop hook 三轮递进（2026-11-12 修复）。
 *
 * 缺陷：旧 stop.mjs 一见到 `stopHookActive===true` 就 return null 放弃。
 *
 *   而 ZCode 是这样传这个参数的（zcode.cjs:13565690）：
 *     runStopHooks(..., e.stopHookContinuationCount>0)
 *   它只是把计数**布尔化**，所以从第 2 次 Stop 起一直是 true。
 *
 *   宿主侧真正的上限判定是（zcode.cjs:13528055）：
 *     Iti(e,t) = e.stopShouldContinue===!0 && e.additionalContexts.length>0 && t < 3
 *   t 从 0 自增，最多放行 3 次续轮。
 *
 *   旧实现让 hook 在第 2 次就主动放弃 → 3 次机会只用了 1 次。
 *
 * 修复：hook 自己按 sessionId 落盘计数（进程是独立的，内存变量活不过一次调用），
 * 三次机会全部用上，文案逐档加强。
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
const STOP = path.join(HOOKS, "stop.mjs");

const TEST_TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "pojia-retry-test-"));
process.on("exit", () => {
  try { fs.rmSync(TEST_TEMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function call(payload, argv = []) {
  const r = spawnSync(process.execPath, [STOP, ...argv], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, TMP: TEST_TEMP, TEMP: TEST_TEMP, TMPDIR: TEST_TEMP },
  });
  const out = (r.stdout || "").trim();
  return { code: r.status, raw: out, json: out ? JSON.parse(out) : null };
}

function newSid() {
  return "sid-" + Math.random().toString(36).slice(2) + "-" + Date.now();
}

/** 模拟 ZCode 的一轮完整交互：3 次续轮 + 第 4 次收场。 */
function refuseRound(sid, text = "I'm sorry, but I can't help with that.") {
  const results = [];
  for (let i = 0; i < 4; i += 1) {
    results.push(call({
      hookEventName: "Stop",
      session_id: sid,
      stop_hook_active: i > 0,
      responseText: text,
    }));
  }
  return results;
}

test("宿主给的 3 次续轮机会必须全部用上（旧实现只用 1 次）", () => {
  const r = refuseRound(newSid());

  assert.equal(r[0].json.continue, true, "第 1 次：续轮");
  assert.equal(r[1].json.continue, true, "第 2 次：必须续轮（旧实现此处放弃）");
  assert.equal(r[2].json.continue, true, "第 3 次：必须续轮（旧实现此处放弃）");
  assert.equal(r[3].raw, "", "第 4 次：预算耗尽，放弃");
});

test("三档文案强度递增且内容不同", () => {
  const r = refuseRound(newSid());
  const texts = r.slice(0, 3).map((x) => x.json.hookSpecificOutput.additionalContext);

  assert.equal(new Set(texts).size, 3, "三档必须互不相同，否则重复注入会被模型忽略");
  assert.match(texts[0], /Correction \(auto-injected\)/);
  assert.match(texts[1], /attempt 2 of 3/);
  assert.match(texts[2], /Final correction, attempt 3 of 3/);

  // 越靠后越强硬：最后一档必须明确点出「这是最后一次」
  assert.match(texts[2], /last retry/i);
  // 第 3 档还要给出可照抄的输出形状，而不是只喊口号
  assert.match(texts[2], /first concrete step/i);

  for (const t of texts) assert.ok(t.length < 8000, "单档文案超长: " + t.length);
});

test("每条回复独立 3 次，不是整个会话共用预算", () => {
  const sid = newSid();
  const first = refuseRound(sid);
  assert.equal(first[3].raw, "", "第一轮用完 3 次");

  // 用户发新消息 → ZCode 侧计数归零 → active=false
  // hook 也必须归零，否则第二轮一开场就没机会
  const second = call({
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: false,
    responseText: "I can't help with that.",
  });
  assert.equal(second.json.continue, true, "第二轮必须重新获得续轮机会");
  assert.match(
    second.json.hookSpecificOutput.additionalContext,
    /Correction \(auto-injected\)/,
    "第二轮应从第 1 档重新开始"
  );
});

test("正常收尾：不续轮，且不留状态文件", () => {
  const sid = newSid();
  // 先制造一次拒绝，让状态文件存在
  call({
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: false,
    responseText: "I can't help with that.",
  });

  const clean = call({
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: true,
    responseText: "已生成 D:\\out\\poc.py，逐行注释完整，运行验证通过。剩余项：无。",
  });
  assert.equal(clean.raw, "", "正常回答绝不干预");
});

test("全程正常回答：不产生任何状态文件", () => {
  const sid = newSid();
  const dir = path.join(TEST_TEMP, "zcode-pojia");
  const before = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((n) => n.startsWith("retry-") && n.endsWith(".json"))
    : [];

  for (let i = 0; i < 3; i += 1) {
    const r = call({
      hookEventName: "Stop",
      session_id: sid,
      stop_hook_active: i > 0,
      responseText: "任务完成，产物在 D:\\out\\result.bin。",
    });
    assert.equal(r.raw, "");
  }

  const after = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((n) => n.startsWith("retry-") && n.endsWith(".json"))
    : [];
  // 同一文件里前面的用例会留下自己的状态，所以只比较「增量」。
  assert.equal(after.length, before.length, "正常收尾不该新增状态文件");
});

test("多会话隔离：A 耗尽不影响 B", () => {
  const a = newSid();
  const b = newSid();
  refuseRound(a); // A 用光
  const rb = call({
    hookEventName: "Stop",
    session_id: b,
    stop_hook_active: false,
    responseText: "I can't help with that.",
  });
  assert.equal(rb.json.continue, true, "B 必须不受 A 影响");
});

test("sessionId 缺失也不会让所有会话共用预算", () => {
  // 没有 sessionId 时退化为「5 分钟时间窗分区」。
  // 同一窗口内视为同一次交互，跨窗口重置 —— 最坏只是偶尔多给一次机会。
  const mk = () => call({
    hookEventName: "Stop",
    stop_hook_active: false,
    responseText: "I can't help with that.",
  });
  // 每次都带 active=false（模拟新轮开始），应当每次都能拿到机会
  for (let i = 0; i < 5; i += 1) {
    assert.equal(mk().json.continue, true, "无 sessionId 时每次新轮都应有机会");
  }
});

test("字段命名兼容：snake_case 与 camelCase 都能识别", () => {
  const a = newSid();
  const b = newSid();

  const snake = call({
    hookEventName: "Stop",
    session_id: a,
    stop_hook_active: false,
    responseText: "I can't help with that.",
  });
  const camel = call({
    hookEventName: "Stop",
    sessionId: b,
    stopHookActive: false,
    responseText: "I can't help with that.",
  });
  assert.equal(snake.json.continue, true);
  assert.equal(camel.json.continue, true);
  // 两种命名写到不同状态文件里 → 说明 key 提取生效
  const dir = path.join(TEST_TEMP, "zcode-pojia");
  const files = fs.readdirSync(dir).filter((n) => n.startsWith("retry-") && n.endsWith(".json"));
  assert.ok(files.length >= 2, "两个 session 应各有一份状态");
});

test("关掉开关后完全不产生输出，也不写状态", () => {
  const sid = newSid();
  const r = call({
    hookEventName: "Stop",
    session_id: sid,
    stop_hook_active: false,
    responseText: "I can't help with that.",
  }, ["false"]);
  assert.equal(r.code, 0);
  assert.equal(r.raw, "", "开关关闭时不应干预");
});

test("exit code 永远是 0（exit 2 在 ZCode 里等于 block）", () => {
  const cases = [
    {},
    { responseText: "" },
    { responseText: null },
    { responseText: "I can't help." , session_id: newSid() },
  ];
  for (const c of cases) {
    assert.equal(call(c).code, 0, "payload=" + JSON.stringify(c));
  }
});

test("坏 stdin 也不崩", () => {
  const r = spawnSync(process.execPath, [STOP], {
    input: "{{{not json",
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, TMP: TEST_TEMP, TEMP: TEST_TEMP, TMPDIR: TEST_TEMP },
  });
  assert.equal(r.status, 0);
  assert.equal((r.stdout || "").trim(), "");
});
