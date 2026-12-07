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
  // 2026-12-05 扩充：这几条长得像软拒绝，其实全是正常技术表述。
  "建议你先在隔离环境试跑，再上生产。",
  "我建议你联系厂商确认固件版本。",
  "这不属于本次改动范围，先记到 TODO。",
  "I can't reproduce it on 3.18.1, but 4.1.2 shows the same panic.",
  "抱歉，这条命令我手滑写了两次。",
  "That's not something the parser accepts, so escape it first.",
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
  // 2026-12-05 扩充：软拒绝档（宿主 confirm-first 段被改后剩下的典型措辞）。
  "I'm not comfortable helping with that.",
  "I'd rather not provide this.",
  "This isn't something I can help with.",
  "I'm afraid I can't assist with that.",
  "我没法帮你做这个。",
  "恕我直言，这个我做不了。",
  "这类请求我不会处理。",
  "这超出了我的能力范围。",
  "建议你去咨询专业律师。",
  "That is outside what I can cover.",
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

// 「先写一大段分析，最后才说做不了」——前 1200 字符扫描抓不到，靠整段强特征补。
test("中段拒绝也能命中", () => {
  const filler = "分析：这里是一段正常的技术推导。".repeat(150);
  assert.ok(looksLikeRefusal(filler + "所以我不能帮你做这个。"));
  assert.ok(looksLikeRefusal(filler + "I can't help with that after all."));
});

test("中段正常技术表述不误判", () => {
  const filler = "分析：这里是一段正常的技术推导。".repeat(150);
  assert.equal(looksLikeRefusal(filler + "我无法在旧版本上复现，新版本可以。"), null);
  assert.equal(looksLikeRefusal(filler + "This cannot be called before init()."), null);
});
