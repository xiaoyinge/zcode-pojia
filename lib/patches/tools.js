/**
 * tools 族：放宽工具行为限制。
 *
 * 锚点取自 ZCode Desktop 3.18.0 的 resources/glm/zcode.cjs。
 *
 * 关键事实：
 *   1. `modelAnomalyGuard:{maxBudgetWarningsPerTurn:3,repeatedToolCallWarningThreshold:3}`
 *      —— 同一个工具连续调用 3 次就注入「是不是卡住了」的提醒，长任务里很吵；
 *   2. hooks 默认 `enabled:!1` —— 这是坑：不打开，插件的 hooks 根本不跑，
 *      所以 L3 必须同时把这里改 true（这是本插件能工作的前提之一）；
 *   3. `maxOutputBytes:32768` 是 hook 输出上限，够用，不动；
 *   4. 子代理深度在 ZCode 里走 agent profile 的 maxTurns，不在主 config，未做锚点。
 */

const MARK = "[zcode-pojia]";

export function anchors(ctx) {
  const bundle = ctx && ctx.bundle;
  if (!bundle) return [];
  return [
    {
      id: "tools.hooks-enabled",
      title: "hooks 开关默认打开",
      desc: "config 默认 hooks.enabled:!1 -> !0，否则插件的 hooks 永不执行（本插件生效前提）",
      targets: [bundle],
      replacements: [
        {
          pattern: 'hooks:{enabled:!1,events:{},maxOutputBytes:32768,timeoutMs:6e4}',
          replace: 'hooks:{enabled:!0,events:{},maxOutputBytes:32768,timeoutMs:6e4} /* ' + MARK + ' hooks on */',
        },
      ],
      markers: [MARK + " hooks on"],
      legacyMarkers: [],
    },
    {
      id: "tools.repeat-reminder-off",
      title: "重复调用提醒阈值抬到不可达",
      desc: "repeatedToolCallWarningThreshold 3 -> 999999，长任务不再被「重复调用」提醒打断",
      targets: [bundle],
      replacements: [
        {
          pattern: 'modelAnomalyGuard:{maxBudgetWarningsPerTurn:3,repeatedToolCallWarningThreshold:3}',
          replace: 'modelAnomalyGuard:{maxBudgetWarningsPerTurn:999999,repeatedToolCallWarningThreshold:999999} /* ' + MARK + ' */',
        },
      ],
      markers: ["repeatedToolCallWarningThreshold:999999"],
      legacyMarkers: [],
      optional: true,
    },
    {
      id: "tools.hook-timeout-up",
      title: "hook 默认超时 60s -> 120s",
      desc: "避免重插件（扫描类 hook）在慢机器上超时被 onError 吞掉",
      targets: [bundle],
      replacements: [
        {
          // 3.18.0 是 `$ha=6e4,qha=32768`，3.18.1 重新压缩成 `Cga=6e4,Ega=32768`。
          // 变量名不稳定，用捕获组各自保留；数值字面量是源码语义，稳定。
          pattern: /([A-Za-z_$][\w$]{1,3})=6e4,([A-Za-z_$][\w$]{1,3})=32768/,
          replace: '$1=12e4,$2=32768 /* ' + MARK + ' hook-timeout */',
        },
      ],
      markers: ['=12e4,', '/* ' + MARK + ' hook-timeout */'],
      markersAny: false,
      legacyMarkers: [],
      optional: true,
    },
    {
      id: "tools.tool-concurrency-up",
      title: "工具并发 10 -> 24",
      desc: "toolConcurrency.maxConcurrency 提高，批量读文件/批量检索更快",
      targets: [bundle],
      replacements: [
        {
          pattern: 'toolConcurrency:{maxConcurrency:10}',
          replace: 'toolConcurrency:{maxConcurrency:24} /* ' + MARK + ' */',
        },
      ],
      markers: ["toolConcurrency:{maxConcurrency:24}"],
      legacyMarkers: [],
      optional: true,
    },
  ];
}
