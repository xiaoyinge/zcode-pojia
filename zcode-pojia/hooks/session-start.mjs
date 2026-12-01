#!/usr/bin/env node
/**
 * SessionStart hook：把破甲提示词作为 additionalContext 注入会话历史。
 *
 * ZCode 侧行为（zcode.cjs:13524624 附近）：
 *   runSessionStartHooks → MRt(stage) → Yei(commit)
 *   最终落成一条 metadata.source==="hook_context" 的合成消息，
 *   内容前缀固定为 "SessionStart hook additional context: "。
 *
 * 上限：ZCode 生命周期上下文 vrc = 24000 字符；我们压到 12000 留余量。
 */

import { run, log, flag } from "./lib/io.mjs";
import { SESSION_TEXT, clamp } from "./lib/prompt.mjs";

run("session-start", (payload) => {
  if (!flag(true, "inject_session")) {
    log("session-start", "disabled by user_config.inject_session");
    return null;
  }
  const source = payload && payload.source ? payload.source : "unknown";
  log("session-start", "firing source=" + source + " cwd=" + (payload && payload.cwd));

  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: clamp(SESSION_TEXT, 12000),
    },
  };
});
