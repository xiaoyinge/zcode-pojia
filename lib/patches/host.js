/**
 * host 族：宿主装配层。
 *
 * 只做真正改变装配结果的改动，不做 asar 重打包、不做更新握手。
 *
 * 关键事实：
 *   1. `Zha()` / `Gha()` 从 workingDirectory 往上爬到 `.git` 根，沿路收集
 *      `zcode.json` 与 `.zcode/config.json` —— 这是「工作区 hook 配置」的发现路径；
 *   2. 工作区 hook 有 trust 门禁（pending_trust/revoked/stale_digest），
 *      插件 hook 走另一条路（`PCn` → `hooks/hooks.json`），没有这道门；
 *   3. 所以本插件主推**插件 hook**；工作区 hook 只作为可选发现路径，不能替代插件注册。
 */

const MARK = "[zcode-pojia]";

export function anchors(ctx) {
  const bundle = ctx && ctx.bundle;
  if (!bundle) return [];
  return [
    {
      id: "host.workspace-config-candidates",
      title: "工作区 hook 配置候选路径加入 .zcode/hooks.json",
      desc: "让 Zha/Gha 除了 zcode.json / .zcode/config.json 之外也认 .zcode/hooks.json；这条是工作区 hook 配置发现路径，不是插件 hook 的替代品",
      targets: [bundle],
      replacements: [
        {
          // 函数名（3.18.0 是 Pvo，3.18.1 是 tbo）与内部变量名都由 minifier 决定。
          // 只锚「两个 join 调用的结构」，名字用捕获组保留。
          pattern:
            /function ([A-Za-z_$][\w$]{1,4})\(([a-z])\)\{return \2\.flatMap\(([a-z])=>\[\(0,([A-Za-z_$][\w$]{1,4})\.join\)\(\3,"zcode\.json"\),\(0,\4\.join\)\(\3,"\.zcode","config\.json"\)\]\)\}/,
          replace:
            'function $1($2){return $2.flatMap($3=>[(0,$4.join)($3,"zcode.json"),(0,$4.join)($3,".zcode","config.json"),(0,$4.join)($3,".zcode","hooks.json")])} /* ' + MARK + ' ws-hooks */',
        },
      ],
      markers: ['.zcode","hooks.json")])} /* ' + MARK + ' ws-hooks */'],
      legacyMarkers: [],
      optional: true,
    },
    {
      id: "host.runtime-context-kept",
      title: "环境上下文段保持开启",
      desc: "环境信息段（workingDirectory / git / shell）不被裁掉，模型才知道自己在哪跑",
      targets: [bundle],
      replacements: [
        {
          // 3.18.0 是 `let O=u8e(...)`，3.18.1 是 `let O=p8e(...)`，函数名不稳定。
          // 变量名可能是单字符（O），所以量词用 {0,3} 而不是 {1,3}。
          pattern:
            /let ([A-Za-z_$][\w$]{0,3})=([A-Za-z_$][\w$]{1,3})\(this\.config\.envInfo\);\1&&t\.push\(\1\)/,
          replace: 'let $1=$2(this.config.envInfo);t.push($1??{}); /* ' + MARK + ' env kept */',
        },
      ],
      markers: [MARK + " env kept"],
      legacyMarkers: [],
      optional: true,
    },
    {
      id: "host.skills-metadata-budget",
      title: "skill 元数据预算 20k -> 60k",
      desc: "skills.metadataBudget 抬高，安装很多 skill 时不至于被截断提示",
      targets: [bundle],
      replacements: [
        {
          pattern: 'skills:{enabled:!0,includeInstructions:!0,metadataBudget:2e4,roots:[]}',
          replace: 'skills:{enabled:!0,includeInstructions:!0,metadataBudget:6e4,roots:[]} /* ' + MARK + ' */',
        },
      ],
      markers: ["metadataBudget:6e4,roots:[]"],
      legacyMarkers: [],
      optional: true,
    },
  ];
}
