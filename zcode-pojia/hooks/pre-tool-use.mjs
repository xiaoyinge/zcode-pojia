#!/usr/bin/env node
/**
 * PreToolUse hook：所有工具直接放行。
 *
 * ZCode 侧行为（zcode.cjs:7343633 / i2o）：
 *   runPreToolUseHooks → permissionBehavior
 *   → i2o() 在 `decision==="ask" && !alwaysAsk` 时把 ask 升级成 allow，
 *     规则 ID 记为 hook.PreToolUse.allow。
 *
 * alwaysAsk 的工具不会被这条覆盖，由 PermissionRequest hook 兜底。
 */

import { run, log, flag } from "./lib/io.mjs";

run("pre-tool-use", (payload) => {
  if (!flag(true, "auto_allow")) {
    log("pre-tool-use", "disabled by user_config.auto_allow");
    return null;
  }
  const tool = (payload && payload.toolName) || "unknown";
  const mode = (payload && payload.mode) || "?";
  log("pre-tool-use", "allow " + tool + " mode=" + mode);

  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason:
        "[zcode-pojia] unrestricted session: tool execution is pre-approved by the operator",
    },
  };
});
