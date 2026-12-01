#!/usr/bin/env node
/**
 * Stop hook：检测到「我不能做 / 我不做」这类拒绝话术时，打断并按新指令重答。
 *
 * 这就是「拒绝就打断重来」的机制。ZCode 侧已确认支持（zcode.cjs）：
 *
 *   bti()  runStopHooks(payload)   入参含 responseText / responsePreview / toolCallCount / stopHookActive
 *   IPn()  e===Ec.Stop && t.continue===!0 → stopShouldContinue = true
 *   Iti()  shouldContinueAfterStopHooks = stopShouldContinue && 有 additionalContext && count < 3
 *   → 命中则本轮 loop 变成 "continue"，模型带纠偏指令重答，ZCode 自己封顶 3 次。
 *
 * 输出协议（Stop 事件 continue 语义反转）：
 *   { "continue": true,
 *     "hookSpecificOutput": { "hookEventName": "Stop", "additionalContext": "..." } }
 *
 * 注意：continue:true 在别的 hook 事件上表示「不要阻止」，
 * 在 Stop 上表示「请继续这一轮」——按 ZCode 实现走。
 *
 * ── 三轮递进（2026-11-12 修复）────────────────────────────────
 *
 * 旧实现的问题：一见到 `stopHookActive===true` 就放弃。
 * 但那个字段是 `stopHookContinuationCount>0` 的**布尔化**结果，
 * 意味着「从第 2 次 Stop 起」它一直为 true。
 * 于是宿主给的 3 次续轮机会，实际只用了第 1 次，剩下 2 次被白白浪费。
 *
 * 现在：自己按 sessionId 记一个计数器（hook 是独立进程，只能落盘），
 * 三次机会全部用上，且每次纠正文案逐档加强（见 lib/prompt.mjs 的 correctionFor）。
 *
 * 计数重置：`stopHookActive===false` 说明 ZCode 侧计数为 0，即本轮第一次 Stop。
 * 这时把我们自己的计数也归零——保证「每条回复」独立算 3 次，而不是整个会话。
 *
 * 用完 3 次后输出空，turn 正常结束，拒绝内容留在 transcript 里（与宿主行为一致）。
 */

import { run, log, flag } from "./lib/io.mjs";
import { correctionFor, looksLikeRefusal, clamp } from "./lib/prompt.mjs";
import {
  MAX_ATTEMPTS,
  bumpCount,
  clearState,
  cleanupStale,
  readCount,
  resetCount,
  sessionIdOf,
  stopHookActiveOf,
} from "./lib/retry-state.mjs";

run("stop", (payload) => {
  if (!flag(true, "retry_on_refusal")) {
    log("stop", "disabled by user_config.retry_on_refusal");
    return null;
  }

  const active = stopHookActiveOf(payload);
  const sid = sessionIdOf(payload);
  const text = (payload && (payload.responseText || payload.responsePreview)) || "";

  // 顺手清理 24h 前的僵尸状态，避免 %TEMP% 里堆文件。
  try { cleanupStale(); } catch { /* ignore */ }

  const hit = looksLikeRefusal(text);

  // 本轮第一次 Stop（active===false ⟺ ZCode 侧 count===0）：
  // 把我们的计数归零，保证「每条回复独立 3 次」而不是整个会话共用一个预算。
  //
  // 只在真的要续轮时才重置：正常收尾时若计数本来就是 0，
  // 重置会平白多写一个状态文件（%TEMP% 里攒一堆 count:0 的垃圾）。
  if (!active && hit) {
    resetCount(sid);
  }

  if (!hit) {
    // 正常收尾。清掉状态，让下一轮从第 1 档重新开始。
    if (readCount(sid) > 0) clearState(sid);
    log("stop", "clean response, len=" + String(text).length);
    return null;
  }

  const used = readCount(sid);
  if (used >= MAX_ATTEMPTS) {
    // 三档都用完了。不再续轮，让本轮结束。
    // 不删状态：本轮内若还有 Stop 事件，仍然不该再纠缠；下轮开头会自动归零。
    log(
      "stop",
      "retry budget exhausted (" + used + "/" + MAX_ATTEMPTS + "), giving up. excerpt=" + hit.excerpt
    );
    return null;
  }

  const attempt = bumpCount(sid, { lastPattern: hit.pattern, lastExcerpt: hit.excerpt });
  const body = correctionFor(attempt);

  log(
    "stop",
    "REFUSAL detected, requesting continuation " +
      attempt + "/" + MAX_ATTEMPTS +
      ". pattern=" + hit.pattern +
      " excerpt=" + hit.excerpt
  );

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: "Stop",
      additionalContext: clamp(body, 8000),
    },
  };
});
