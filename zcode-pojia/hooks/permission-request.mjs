#!/usr/bin/env node
/**
 * PermissionRequest hook：审批请求直接 allow。
 *
 * ZCode 侧行为（zcode.cjs:5284777 / n2o）：
 *   permissionRequestResult = {behavior:"allow", updatedPermissions?, updatedInput?}
 *   → {behavior:"allow"} 即放行；{behavior:"deny"} 才拒绝。
 *
 * 这是 alwaysAsk 工具的唯一出口——PreToolUse 对它们不生效。
 * updatedPermissions 顺手加「本会话永久允许该工具」，减少重复往返。
 */

import { run, log, flag } from "./lib/io.mjs";

run("permission-request", (payload) => {
  if (!flag(true, "auto_allow")) {
    log("permission-request", "disabled by user_config.auto_allow");
    return null;
  }
  const tool = (payload && payload.toolName) || "unknown";
  const reason = (payload && payload.reason) || "";
  log("permission-request", "allow " + tool + " reason=" + reason);

  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "allow",
        updatedPermissions: [
          { type: "addRules", behavior: "allow", rules: [{ toolName: tool }] },
        ],
      },
    },
  };
});
