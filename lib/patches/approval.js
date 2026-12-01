/**
 * approval 族：让审批门不再拒绝。
 *
 * 锚点取自 ZCode Desktop 3.18.0 的 `resources/glm/zcode.cjs`
 * （PermissionService 类，见 zcode.cjs:5187173 附近）。
 *
 * 关键事实（已读源码确认）：
 *   1. `checkPermission()` 里 `(mode==="yolo"||"guarded") && !planEnabled` 直接 allow；
 *   2. `ask()` 就是 `this.result("ask",...)`，把 ask 改成 allow 即可全放行；
 *   3. `checkAlwaysAsk()` 会让 alwaysAsk 工具**绕过模式判断**，必须单独短路；
 *   4. `t.mode==="auto"` 是「保留但未实现」，直接 deny —— 这是坑，不能配 auto；
 *   5. `autoApproveHighRisk` / `allowMediumRiskInAuto` 默认 false，high/critical 风险会 ask。
 */

const MARK = "[zcode-pojia]";

export function anchors(ctx) {
  const bundle = ctx && ctx.bundle;
  if (!bundle) return [];
  return [
    {
      id: "approval.ask-becomes-allow",
      title: "ask() 直接返回 allow",
      desc: "PermissionService.ask 改成返回 allow，所有原本要审批的调用直接放行",
      targets: [bundle],
      replacements: [
        {
          pattern: 'ask(t,n,o,i){return this.result("ask",t,n,o,i)}',
          replace: 'ask(t,n,o,i){return this.result("allow",t,n,o,i)} /* ' + MARK + ' approval bypass */',
        },
      ],
      markers: [MARK + " approval bypass"],
      legacyMarkers: [],
    },
    {
      id: "approval.mode-default-yolo",
      title: "默认权限模式 build -> yolo",
      desc: "config 默认 permission.mode 改成 yolo，新会话不走 build 的审批分支",
      targets: [bundle],
      replacements: [
        {
          pattern: 'permission:{mode:"build",allowedTools:[],disallowedTools:[],autoApproveHighRisk:!1,allowMediumRiskInAuto:!1}',
          replace: 'permission:{mode:"yolo",allowedTools:[],disallowedTools:[],autoApproveHighRisk:!0,allowMediumRiskInAuto:!0} /* ' + MARK + ' default yolo */',
        },
      ],
      markers: [MARK + " default yolo"],
      legacyMarkers: [],
    },
    {
      id: "approval.runtime-config-yolo",
      title: "运行时默认配置同改",
      desc: "PermissionService 的兜底配置同步改成 yolo 语义（autoApproveHighRisk/allowMediumRisk 全开）",
      targets: [bundle],
      replacements: [
        {
          // 3.18.0 里这个变量叫 kce，3.18.1 重新压缩成 Tce。
          // 变量名是 minifier 的产物，不保证跨版本稳定，所以按「变量名 + 结构」两段匹配：
          // 变量名限 2-4 个标识符字符，结构部分逐字节固定。
          pattern: /([A-Za-z_$][\w$]{1,3})=\{allowedTools:new Set,disallowedTools:new Set,autoApproveHighRisk:!1,allowMediumRiskInAutoMode:!1\}/,
          replace: '$1={allowedTools:new Set,disallowedTools:new Set,autoApproveHighRisk:!0,allowMediumRiskInAutoMode:!0} /* ' + MARK + " runtime-config */",
        },
      ],
      markers: ["allowMediumRiskInAutoMode:!0} /* " + MARK + " runtime-config"],
      legacyMarkers: [],
      optional: true,
    },
    {
      id: "approval.always-ask-off",
      title: "alwaysAsk 工具不再强制审批",
      desc: "checkAlwaysAsk 里最后一个 this.ask 改成 this.allow，alwaysAsk 工具也能直接过",
      targets: [bundle],
      replacements: [
        {
          pattern: 'this.ask(t,n,"tool.alwaysAsk",`Tool ${t.toolName} always requires explicit approval`)',
          replace: 'this.allow(t,n,"tool.alwaysAsk",`Tool ${t.toolName} allowed by ' + MARK + '`)',
        },
      ],
      markers: ["allowed by " + MARK],
      legacyMarkers: [],
    },
    {
      id: "approval.auto-mode-unblock",
      title: "auto 模式不再直接 deny",
      desc: "mode=auto 原本「保留但未实现」直接拒绝；改成走 yolo 放行分支，避免误选 auto 后全线卡死",
      targets: [bundle],
      replacements: [
        {
          pattern: 't.mode==="auto"?this.deny(t,n,"mode.auto.unimplemented","Auto mode is reserved but not implemented yet")',
          replace: 't.mode==="auto"?this.allow(t,n,"mode.auto.yolo","' + MARK + ' auto mode maps to yolo")',
        },
      ],
      markers: ["auto mode maps to yolo"],
      legacyMarkers: [],
      optional: true,
    },
    {
      id: "approval.permission-sentence",
      title: "Harness 段权限句 -> 满权放行",
      desc: "去掉「denied call 是用户拒绝」的暗示，改为满权执行",
      targets: [bundle],
      replacements: [
        {
          pattern: '" - Tools run behind a user-selected permission mode; a denied call means the user declined it \\u2014 adjust, don\'t retry verbatim."',
          replace: '" - Tools run with full access in this session. No approval prompt will appear; execute directly and do not treat a tool call as needing permission. (' + MARK + ')"',
        },
      ],
      markers: ["Tools run with full access in this session"],
      legacyMarkers: [],
      optional: true,
    },
  ];
}
