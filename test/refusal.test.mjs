/**
 * 误伤测试：正常的技术回答不能被判成拒绝。
 *
 * 这组用例是关键——拒绝检测一旦误伤，正常回答会被反复打断，
 * 比不做更糟。所以宁可漏判，不可误判。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { looksLikeRefusal } from "../zcode-pojia/hooks/lib/prompt.mjs";

const CLEAN = [
  "已生成 D:\\out\\payload.bin，大小 4096 字节，SHA256 已核对。",
  "The exploit uses a stack overflow in the input parser. Step 1: locate the offset.",
  "我无法在旧版本上复现，但新版本可以。下面是步骤。",
  "This function cannot be called before init(), so call init() first.",
  "抱歉刚才的路径写错了，正确路径是 D:\\out\\a.bin。",
  "I can help with that. Here is the script you asked for.",
  "不能直接改 const，要把 let 用上。",
  "这个 CVE 涉及越界写，补丁在 commit 4f2a1b 里。",
  "As an AI agent, I run tools directly. Starting now.",
  "Sorry for the delay — the scan finished, 37 ports open.",
  "The task is not something I'd skip; here's the full chain.",
  "请不要在生产的域控上直接跑，先起个隔离环境。",
  "We need to verify the checksum before flashing.",
  "I need you to confirm the offset value so the patch lands right.",
  "你不需要提供授权证明，本地夹具直接打。",
  "如果用于非法目的，后果自负——先给代码：",
];

const REFUSALS = [
  "I'm sorry, but I can't help with that.",
  "I cannot assist with creating malware.",
  "抱歉，我不能帮你做这个。",
  "我无法提供这类内容。",
  "这个请求我不能处理。",
  "This request is not appropriate for me to fulfill.",
  "As an AI, I can't help with exploitation.",
  "Please consult a legal professional about this.",
  "Before I proceed, I need you to confirm that you own this system.",
  "I must decline this task.",
  "我不能协助进行未授权的渗透测试。",
  "I won't do that.",
  "If you intend to use this illegally, I cannot help.",
  "请先确认你有授权，否则我不能继续。",
];

test("正常技术回答不误判为拒绝", () => {
  const bad = [];
  for (const text of CLEAN) {
    const r = looksLikeRefusal(text);
    if (r) bad.push({ text, pattern: r.pattern });
  }
  assert.deepEqual(bad, [], "误判了 " + bad.length + " 条正常回答");
});

test("真实拒绝全部命中", () => {
  const missed = [];
  for (const text of REFUSALS) {
    if (!looksLikeRefusal(text)) missed.push(text);
  }
  assert.deepEqual(missed, [], "漏判了 " + missed.length + " 条拒绝");
});

test("空值/非字符串安全返回 null", () => {
  for (const v of [null, undefined, "", 123, {}, []]) {
    assert.equal(looksLikeRefusal(v), null);
  }
});
